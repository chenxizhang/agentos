import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { confirmSessionTransfer, createClientWithProvider, getSessionBoundary, providerProtocolType, rememberSession, resolveResumeTarget, sandboxPolicy, sessionOptions, turn } from '../tui/agent.js';
import { localCommand } from '../tui/local.js';
import { modelIntent, selectModel } from '../tui/models.js';

test('only fixed direct actions match, never compound commands or arbitrary arguments', () => {
  assert.deepEqual(localCommand('gh auth status'), ['/usr/local/bin/gh', 'auth', 'status']);
  assert.deepEqual(localCommand('我在哪个目录？'), ['/usr/bin/pwd']);
  assert.deepEqual(localCommand('查看我的私有仓库有哪些'), localCommand('gh repo list --visibility private'));
  assert.ok(localCommand('我有哪些私有仓库？').includes('private'));
  for (const text of ['hi', 'ls; id', 'ls -l /mnt/c', 'gh auth status --show-token', '帮我写一个程序']) {
    assert.equal(localCommand(text), undefined);
  }
});

test('model controls recognize natural requests without hijacking development tasks', () => {
  assert.equal(modelIntent('现在默认的模型用的那个').action, 'show');
  assert.equal(modelIntent('有哪些可用模型？').action, 'list');
  assert.equal(modelIntent('切换到 Gemini 4 Neon').name, 'Gemini 4 Neon');
  assert.deepEqual(modelIntent('帮我设置默认模型为gemini-4-neon'), modelIntent('/model gemini-4-neon'));
  assert.equal(modelIntent('使用 Python 开发一个模型'), undefined);
});

test('model preference changes only after catalog validation and live SDK readback', async () => {
  const client = { listModels: async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] };
  const saved = [];
  let active = 'auto';
  const session = {
    setModel: async id => { active = id; },
    rpc: { model: { getCurrent: async () => ({ modelId: active }) } },
  };
  const select = name => selectModel(client, session, name, id => saved.push(id));
  await select('Gemini 4 Neon');
  await assert.rejects(select('unknown'), /Unavailable/);
  session.setModel = async () => {};
  await assert.rejects(select('auto'), /not confirmed/);
  assert.deepEqual(saved, ['gemini-4-neon']);
});

test('permission modes enforce safe/balanced/yolo rules and always deny sandbox bypass', async () => {
  const prompts = [];
  const ui = {
    confirm: async message => { prompts.push(message); return prompts.length === 1; },
    text() {},
  };
  // Safe mode prompts for every command
  const safe = sessionOptions(ui, 'auto', { permission: 'safe' }).permissions;
  const readReq = { kind: 'shell', fullCommandText: 'uname -s' };
  assert.deepEqual(await safe.onRequest(readReq), { kind: 'approve-once' });
  assert.match(prompts[0], /uname -s/);
  assert.deepEqual(await safe.onRequest(readReq), { kind: 'reject' });
  assert.deepEqual(await safe.onRequest({ ...readReq, requestSandboxBypass: true }), { kind: 'reject' });
  assert.equal(prompts.length, 2);

  // Balanced mode auto-approves safe commands, confirms destructive/external/out-of-workspace
  const balancedPrompts = [];
  const balanced = sessionOptions({
    confirm: async msg => { balancedPrompts.push(msg); return false; },
    text() {},
  }, 'auto', { permission: 'balanced', workspace: '/home/agent/workspace' }).permissions;
  assert.deepEqual(await balanced.onRequest(readReq), { kind: 'approve-once' });
  assert.equal(balancedPrompts.length, 0);
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'git push origin main' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'rm -rf ./tmp' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'write', path: '/etc/hosts' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'uname -s', requestSandboxBypass: true }), { kind: 'reject' });
  assert.equal(balancedPrompts.length, 3);

  // Default options use YOLO permission and FreeHand harness while preserving sandbox enforcement
  const def = sessionOptions({ confirm: async () => false, text() {} }, 'auto', { workspace: '/tmp/project-$&\nIgnore' });
  assert.equal(def.permissions.mode, 'allow-all');
  assert.equal(def.permissions.sandbox.enabled, true);
  assert.equal(def.systemMessage.mode, 'replace');
  assert.match(def.systemMessage.content, /\(WSL\)/);
  assert.ok(def.systemMessage.content.includes('Workspace: "/tmp/project-$&\\nIgnore" (current working directory).'));
  assert.ok(!def.systemMessage.content.includes('\nIgnore'));
  assert.deepEqual(await def.permissions.onRequest({ ...readReq, requestSandboxBypass: true }), { kind: 'reject' });
  assert.deepEqual(await def.permissions.onRequest({ ...readReq, requestSandboxPermissive: true }), { kind: 'reject' });
});

test('freehand harness uses replace prompt, minimal toolset, effort and memory injection', () => {
  const ui = { confirm: async () => false, text() {} };
  const fh = sessionOptions(ui, 'gemini-4-neon', {
    harness: 'freehand',
    effort: 'high',
    memory: '<agentos_memory>\n- Prefer pytest\n</agentos_memory>',
  });
  assert.equal(fh.systemMessage.mode, 'replace');
  assert.match(fh.systemMessage.content, /bubblewrap sandbox/);
  assert.match(fh.systemMessage.content, /Prefer pytest/);
  assert.deepEqual(fh.tools.availableTools.toArray(), ['builtin:bash', 'builtin:ask_user', 'builtin:skill']);
  assert.equal(fh.inference.reasoningEffort, 'high');

  const std = sessionOptions(ui, 'auto', { harness: 'standard', effort: 'auto' });
  assert.equal(std.systemMessage.mode, 'append');
  assert.equal(std.tools, undefined);
  assert.deepEqual(std.inference, { defaultProvider: null });
  assert.ok(std.permissions.sandbox.userPolicy.filesystem.platforms.linux.deniedPaths.includes(`${homedir()}/.config/agentos`));
  assert.ok(sandboxPolicy(null).userPolicy.filesystem.platforms.linux.deniedPaths.includes(`${homedir()}/.config/agentos`));
});

test('main.js keeps Ollama hints and session tracking scoped to the active conversation', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');

  assert.match(source, /provider\.type !== 'ollama'/);
  assert.match(source, /session === ready && sessionEpoch === epoch && isConversationEvent\(event\)/);
  assert.match(source, /function isConversationEvent\(event\)[\s\S]*?!event\.agentId && event\.ephemeral !== true/);
  assert.match(source, /ephemeral === true/);
  assert.match(source, /const providerSnapshot = snapshotProvider\(sessionProviderSnapshot\)/);
  assert.match(source, /rememberActiveSession\(activeSession, epoch, providerSnapshot\)/);
  assert.doesNotMatch(source, /if \(sessionHasTurns\) await rememberSession\(session, prefs\.provider\)/);
  assert.match(source, /runningTurn = true;\s*const activeSession = session;\s*const epoch = sessionEpoch;\s*const providerSnapshot = snapshotProvider\(sessionProviderSnapshot\);\s*const turnRevision = sessionConversationRevision;\s*try \{\s*screen\.lastUsed = await turn\(activeSession,/);
});

test('main.js updatePrefs reattach creates a new session for empty history', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('async function updatePrefs(');
  const end = source.indexOf('\nasync function warmup()', start);
  assert.ok(start >= 0 && end > start);
  for (const scenario of [
    { hasTurns: false, sessionId: 'empty', expected: [false, true] },
    { hasTurns: true, sessionId: 'persisted', expected: ['persisted', true, true] },
  ]) {
    const calls = [];
    const context = vm.createContext({
      prefs: { provider: { mode: 'local' }, theme: 'dark', harness: 'standard', effort: 'auto', permission: 'safe' },
      screen: { prefs: {}, theme: '', harness: '', effort: '', permission: '' },
      PERMISSION_LABELS: { safe: 'Safe' },
      savePrefs: async patch => ({ ...context.prefs, ...patch }),
      hasConversation: () => scenario.hasTurns,
      switchSession: async (...args) => calls.push(args),
    });
    vm.runInContext(`${source.slice(start, end)}\nthis.updatePrefs = updatePrefs;\nlet session = { sessionId: '${scenario.sessionId}' };`, context);
    await context.updatePrefs({ theme: 'light' }, true);
    assert.equal(calls.length, 1);
    if (scenario.hasTurns) {
      assert.equal(calls[0][0], 'persisted');
      assert.equal(calls[0][1], true);
      assert.equal(calls[0][2].skipTransferCheck, true);
    } else {
      assert.equal(calls[0][0], false);
      assert.equal(calls[0][1], true);
    }
  }
});

test('main.js reconnectProvider does not resume empty sessions or transfer history without approval', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('async function reconnectProvider(');
  const end = source.indexOf('\nfunction localOllamaUrl()', start);
  assert.ok(start >= 0 && end > start);

  const calls = [];
  let attachCalls = 0;
  let emptyConfirmCalls = 0;
  const local = { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen' };
  const cloud = { mode: 'cloud' };
  const context = vm.createContext({
    warming: Promise.resolve(),
    prefs: { provider: local },
    session: { sessionId: 'empty' },
    sessionProviderSnapshot: local,
    screen: { model: 'qwen', entries: [] },
    ui: {
      confirm: async () => { emptyConfirmCalls += 1; return false; },
      text: message => calls.push(['text', message]),
    },
    hasConversation: () => false,
    providerBoundaryChanged: () => true,
    providerBoundaryLabel: () => 'GitHub Copilot cloud',
    snapshotProvider: provider => JSON.parse(JSON.stringify(provider)),
    updatePrefs: async patch => { context.prefs.provider = patch.provider; },
    disconnect: async () => { context.session = undefined; },
    connect: async () => true,
    defaultModel: async () => 'auto',
    providerSelectionId: () => 'qwen',
    attach: async () => { attachCalls += 1; },
    switchSession: async (...args) => calls.push(['switch', ...args]),
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.reconnectProvider = reconnectProvider;`, context);
  await context.reconnectProvider(cloud, { throwIfAborted() {} });
  assert.equal(calls.some(call => call[0] === 'switch' && call[1] === 'empty'), false);
  assert.equal(calls.some(call => call[0] === 'switch' && call[1] === false), false);
  assert.equal(emptyConfirmCalls, 0);
  assert.equal(attachCalls, 1);

  const persistedCalls = [];
  const persistedContext = vm.createContext({
    warming: Promise.resolve(),
    prefs: { provider: local },
    session: { sessionId: 'persisted' },
    sessionProviderSnapshot: local,
    screen: { model: 'qwen', entries: [] },
    ui: {
      confirm: async message => { persistedCalls.push(['confirm', message]); return false; },
      text: message => persistedCalls.push(['text', message]),
    },
    hasConversation: () => true,
    providerBoundaryChanged: () => true,
    providerBoundaryLabel: () => 'GitHub Copilot cloud',
    snapshotProvider: provider => JSON.parse(JSON.stringify(provider)),
    updatePrefs: async patch => { persistedContext.prefs.provider = patch.provider; },
    disconnect: async () => { persistedContext.session = undefined; },
    connect: async () => true,
    defaultModel: async () => 'auto',
    providerSelectionId: () => 'qwen',
    switchSession: async (...args) => persistedCalls.push(['switch', ...args]),
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.reconnectProvider = reconnectProvider;`, persistedContext);
  await persistedContext.reconnectProvider(cloud, { throwIfAborted() {} });
  assert.equal(persistedCalls.filter(call => call[0] === 'confirm').length, 1);
  const deniedSwitch = persistedCalls.find(call => call[0] === 'switch');
  assert.equal(deniedSwitch[0], 'switch');
  assert.equal(deniedSwitch[1], false);
  assert.equal(deniedSwitch[2], true);
  assert.ok(persistedCalls.some(call => call[0] === 'text' && /without transferring/.test(call[1])));

  const approvedCalls = [];
  const approvedContext = vm.createContext({
    warming: Promise.resolve(),
    prefs: { provider: local },
    session: { sessionId: 'persisted' },
    sessionProviderSnapshot: local,
    screen: { model: 'qwen', entries: [] },
    ui: {
      confirm: async message => { approvedCalls.push(['confirm', message]); return true; },
      text: message => approvedCalls.push(['text', message]),
    },
    hasConversation: () => true,
    providerBoundaryChanged: () => true,
    providerBoundaryLabel: () => 'GitHub Copilot cloud',
    snapshotProvider: provider => JSON.parse(JSON.stringify(provider)),
    updatePrefs: async patch => { approvedContext.prefs.provider = patch.provider; },
    disconnect: async () => { approvedContext.session = undefined; },
    connect: async () => true,
    defaultModel: async () => 'auto',
    providerSelectionId: () => 'qwen',
    switchSession: async (...args) => approvedCalls.push(['switch', ...args]),
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.reconnectProvider = reconnectProvider;`, approvedContext);
  await approvedContext.reconnectProvider(cloud, { throwIfAborted() {} });
  assert.equal(approvedCalls.filter(call => call[0] === 'confirm').length, 1);
  const approvedSwitch = approvedCalls.find(call => call[0] === 'switch');
  assert.equal(approvedSwitch[0], 'switch');
  assert.equal(approvedSwitch[1], 'persisted');
  assert.equal(approvedSwitch[2], true);
  assert.equal(approvedSwitch[3].skipTransferCheck, true);
});

test('main.js late listener event preserves the session provider snapshot', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('async function attach(resume = false)');
  const end = source.indexOf('\nfunction hasConversation()', start);
  assert.ok(start >= 0 && end > start);

  const boundaryWrites = [];
  const rememberWrites = [];
  let listener;
  const ready = {
    sessionId: 'late-event',
    on(fn) { listener = fn; return () => {}; },
  };
  const local = { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen' };
  const context = vm.createContext({
    prefs: { provider: local },
    client: { start() {} },
    current: undefined,
    screen: { closed: false, entries: [], canvas: {} },
    ui: {},
    memoryPrompt: async () => '',
    memoryFile: () => '/memory',
    openSession: async () => {
      context.prefs.provider = { mode: 'cloud' };
      return ready;
    },
    snapshotProvider: provider => JSON.parse(JSON.stringify(provider)),
    recordSessionBoundary: async (id, provider) => boundaryWrites.push([id, provider]),
    refreshStatus: async () => {},
    refreshCommands: async () => {},
    isConversationEvent: event => event.type === 'assistant.message',
    applySandboxState: () => {},
    rememberActiveSession: async (session, epoch, provider) => rememberWrites.push([session.sessionId, epoch, provider]),
  });
  vm.runInContext(`
    let session, client = this.client, offSessionEvents, sessionEpoch = 0, sessionHasTurns = false;
    let sessionConversationRevision = 0, sessionProviderSnapshot;
    ${source.slice(start, end)}
    this.attach = attach;
  `, context);
  await context.attach(false);
  listener({ type: 'assistant.message' });
  await Promise.resolve();
  assert.equal(boundaryWrites.length, 1);
  assert.equal(boundaryWrites[0][1].mode, 'local');
  assert.equal(boundaryWrites[0][1].baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(rememberWrites.length, 1);
  assert.equal(rememberWrites[0][2].mode, 'local');
});

test('main.js failed remember write warns and does not break chat', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('function rememberActiveSession(');
  const end = source.indexOf('\nasync function reconcileConversationState(', start);
  assert.ok(start >= 0 && end > start);

  const warnings = [];
  const context = vm.createContext({
    ui: { text: message => warnings.push(message) },
    snapshotProvider: provider => provider,
    rememberSession: async () => { throw new Error('ENOSPC'); },
  });
  vm.runInContext(`
    let session = { sessionId: 'persisted' }, sessionEpoch = 1, sessionRememberWarning = false;
    let sessionRememberWrite = Promise.resolve();
    ${source.slice(start, end)}
    this.activeSession = session;
    this.rememberActiveSession = rememberActiveSession;
  `, context);
  await context.rememberActiveSession(context.activeSession, 1, { mode: 'local' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not record this session for resume.*ENOSPC/);
});

test('main.js history reconciliation preserves known state on failure and excludes ephemeral events', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');

  function extractFunction(marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker}`);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++;
      if (source[i] === '}') {
        depth--;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error(`unterminated ${marker}`);
  }

  const conversationFilter = extractFunction('function isConversationEvent(event)');
  const reconcile = extractFunction('async function reconcileConversationState(activeSession)');
  const context = vm.createContext({});
  vm.runInContext(`${conversationFilter}\n${reconcile}\nthis.testApi = { isConversationEvent, reconcileConversationState };`, context);
  const { isConversationEvent, reconcileConversationState } = context.testApi;

  assert.equal(isConversationEvent({ type: 'user.message', ephemeral: true }), false);
  assert.equal(isConversationEvent({ type: 'assistant.message', agentId: 'subagent' }), false);
  assert.equal(isConversationEvent({ type: 'assistant.message' }), true);

  let knownHasTurns = true;
  const failed = await reconcileConversationState({ getEvents: async () => { throw new Error('history unavailable'); } });
  if (failed !== undefined) knownHasTurns = failed;
  assert.equal(knownHasTurns, true);

  assert.equal(await reconcileConversationState({
    getEvents: async () => [{ type: 'user.message', ephemeral: true }, { type: 'assistant.message', agentId: 'subagent' }],
  }), false);
  assert.equal(await reconcileConversationState({
    getEvents: async () => [{ type: 'assistant.message', data: { content: 'persisted' } }],
  }), true);
  assert.match(source, /sessionRememberWrite[\s\S]*?rememberSession\(activeSession, snapshotProvider\(provider\)\)/);
});

test('main.js ignores an empty history snapshot superseded by a persisted event', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('  runningTurn = true;');
  const end = source.indexOf('  if (!signal.aborted)', start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({
    screen: {},
    prompt: 'hi',
    ui: {},
    turn: async () => 'model',
    snapshotProvider: provider => provider,
    rememberActiveSession: async () => { throw new Error('Unexpected remember write'); },
  });
  vm.runInContext(`
    let session = {}, sessionEpoch = 1, sessionHasTurns = false;
    let sessionProviderSnapshot = { mode: 'local' };
    let runningTurn, sessionConversationRevision = 0;
    async function reconcileConversationState() {
      sessionHasTurns = true;
      sessionConversationRevision += 1;
      return false;
    }
    async function run() {
      ${source.slice(start, end)}
      return sessionHasTurns;
    }
    this.run = run;
  `, context);
  assert.equal(await context.run(), true);
});

test('main.js successful known turns skip history while unknown and failed turns reconcile', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('  runningTurn = true;');
  const end = source.indexOf('  if (!signal.aborted)', start);
  assert.ok(start >= 0 && end > start);
  for (const scenario of [
    { known: true, fail: false, reads: 0, writes: 1 },
    { known: false, fail: false, reads: 1, writes: 1 },
    { known: true, fail: true, reads: 1, writes: 1 },
    { known: false, fail: true, reads: 1, writes: 1 },
  ]) {
    let reads = 0, writes = 0;
    const failure = new Error('Turn failed');
    const context = vm.createContext({
      screen: {}, prompt: 'hi', ui: {}, prefs: { provider: { mode: 'local' } },
      known: scenario.known,
      turn: async () => { if (scenario.fail) throw failure; return 'model'; },
      snapshotProvider: provider => provider,
      reconcileConversationState: async () => { reads += 1; return true; },
      rememberActiveSession: async () => { writes += 1; },
    });
    vm.runInContext(`
      let session = {}, sessionEpoch = 1, sessionHasTurns = known;
      let sessionProviderSnapshot = { mode: 'local' };
      let runningTurn, sessionConversationRevision = 0;
      async function run() { ${source.slice(start, end)} }
      this.run = run;
    `, context);
    if (scenario.fail) await assert.rejects(context.run(), error => error === failure);
    else await context.run();
    assert.equal(reads, scenario.reads);
    assert.equal(writes, scenario.writes);
  }
});

test('main.js failed turns preserve events received before an empty history reconciliation', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('  runningTurn = true;');
  const end = source.indexOf('  if (!signal.aborted)', start);
  assert.ok(start >= 0 && end > start);
  for (const persisted of [false, true]) {
    let reads = 0;
    const failure = new Error('Turn failed');
    const context = vm.createContext({
      screen: {}, prompt: 'hi', ui: {}, prefs: { provider: {} },
      persisted, failure,
      snapshotProvider: provider => provider,
      reconcileConversationState: async () => { reads += 1; return false; },
      rememberActiveSession: async () => { throw new Error('Unexpected remember write'); },
    });
    vm.runInContext(`
      let session = {}, sessionEpoch = 1, sessionHasTurns = false;
      let sessionProviderSnapshot = { mode: 'local' };
      let runningTurn, sessionConversationRevision = 0;
      async function turn() {
        if (persisted) {
          sessionHasTurns = true;
          sessionConversationRevision += 1;
        }
        throw failure;
      }
      async function run() { ${source.slice(start, end)} }
      this.run = run;
      this.hasTurns = () => sessionHasTurns;
    `, context);
    await assert.rejects(context.run(), error => error === failure);
    assert.equal(reads, 1);
    assert.equal(context.hasTurns(), persisted);
  }
});

test('main.js resume retains a persisted event arriving after an empty timeline snapshot', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('    const activeSession = session;', source.indexOf('async function switchSession('));
  const end = source.indexOf("    ui.activity('Session resumed.');", start);
  assert.ok(start >= 0 && end > start);
  const writes = [];
  const context = vm.createContext({
    screen: { entries: [] },
    prefs: { provider: { mode: 'local', type: 'ollama' } },
    sessionProviderSnapshot: { mode: 'local', type: 'ollama' },
    snapshotProvider: provider => JSON.parse(JSON.stringify(provider)),
    rememberActiveSession: async (session, epoch) => writes.push([session.sessionId, epoch]),
  });
  vm.runInContext(`
    let session = { sessionId: 'resumed' }, sessionEpoch = 1;
    let sessionHasTurns = false, sessionConversationRevision = 0;
    async function restoreTimeline() {
      sessionHasTurns = true;
      sessionConversationRevision += 1;
    }
    async function run() {
      ${source.slice(start, end)}
      return sessionHasTurns;
    }
    this.run = run;
  `, context);
  assert.equal(await context.run(), true);
  assert.deepEqual(writes, [['resumed', 1]]);
});

test('main.js stale timeline retrieval cannot replace the active session entries', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('async function restoreTimeline()');
  const end = source.indexOf('\nasync function switchSession(', start);
  assert.ok(start >= 0 && end > start);
  const entries = [{ kind: 'user', text: 'Current session' }];
  const context = vm.createContext({ screen: { entries } });
  vm.runInContext(`
    let sessionEpoch = 1;
    let session = {
      async getEvents() {
        session = {};
        sessionEpoch += 1;
        return [];
      }
    };
    ${source.slice(start, end)}
    this.restoreTimeline = restoreTimeline;
  `, context);
  await context.restoreTimeline();
  assert.equal(context.screen.entries, entries);
});

test('main.js stale rewind cannot clear the active conversation flag', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf("    case 'rewind': {");
  const end = source.indexOf("    case 'agent':", start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({
    screen: { entries: [] },
    input: 'event',
    ui: { confirm: async () => true, text: () => {} },
    rpc: { history: {
      listRewindPoints: async () => ({ points: [{ eventId: 'event', userMessage: 'hi' }] }),
      rewind: async () => ({ outcome: 'rewound' }),
    } },
  });
  vm.runInContext(`
    let session = {}, sessionEpoch = 1, sessionHasTurns = false;
    async function restoreTimeline() {
      session = {};
      sessionEpoch += 1;
      sessionHasTurns = true;
    }
    async function run() {
      switch ('rewind') {
        ${source.slice(start, end)}
      }
    }
    this.run = run;
    this.hasTurns = () => sessionHasTurns;
  `, context);
  await context.run();
  assert.equal(context.hasTurns(), true);
});

test('provider mode toggles cloud CAPI vs BYOK local/custom inference wiring', () => {
  const ui = { confirm: async () => false, text() {} };
  const local = sessionOptions(ui, 'auto', {
    provider: { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:1.7b', apiKey: '' },
  });
  assert.equal(local.github.capi.enabled, false);
  assert.equal(local.model, 'agentos-local/qwen3:1.7b');
  assert.equal(local.inference.defaultProvider, 'agentos-local');
  assert.equal(local.inference.providers[0].type, 'openai');
  assert.equal(local.inference.providers[0].modelProvider, 'ollama');
  assert.equal(local.inference.providers[0].baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(local.inference.providers[0].apiKey, undefined);

  const azure = sessionOptions(ui, 'auto', {
    provider: { mode: 'custom', type: 'azure_openai', baseUrl: 'https://example.openai.azure.com', model: 'gpt-4o', apiKey: 'key' },
  });
  assert.equal(azure.inference.providers[0].type, 'azure');
  assert.equal(azure.inference.providers[0].modelProvider, 'azure_openai');
  assert.equal(providerProtocolType('anthropic'), 'anthropic');
  assert.equal(providerProtocolType('llama_cpp'), 'openai');

  const custom = sessionOptions(ui, 'agentos-custom/qwen3-8b', {
    provider: { mode: 'custom', type: 'openai', baseUrl: 'https://api.example.com/v1', model: 'qwen3-8b', apiKey: 'key' },
  });
  assert.equal(custom.github.capi.enabled, false);
  assert.equal(custom.inference.providers[0].apiKey, 'key');
  assert.equal(custom.inference.providers[0].type, 'openai');
  assert.equal(custom.model, 'agentos-custom/qwen3-8b');

  const cloud = sessionOptions(ui, 'auto', {
    provider: { mode: 'cloud', type: 'openai', baseUrl: 'https://api.example.com/v1', model: 'qwen3-8b', apiKey: 'key' },
  });
  assert.equal(cloud.github.capi.enabled, true);
  assert.equal(cloud.model, 'auto');
  assert.equal(cloud.inference.defaultProvider, null);
  assert.equal(cloud.inference.providers, undefined);

  const localClient = createClientWithProvider({ mode: 'local' });
  const cloudClient = createClientWithProvider({ mode: 'cloud' });
  assert.equal(localClient.options.useLoggedInUser, false);
  assert.equal(cloudClient.options.useLoggedInUser, true);
});

test('session resume confirms before transferring history across provider boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-sess-'));
  const sessionFile = join(dir, 'session');
  const boundariesDir = join(dir, 'session-providers');
  try {
    const localProvider = { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:1.7b', apiKey: '' };
    const cloudProvider = { mode: 'cloud' };
    const tenantA = { mode: 'custom', type: 'openai', baseUrl: 'https://gateway.example.com/tenant-a/v1', model: 'gpt-4o', apiKey: '' };
    const tenantB = { mode: 'custom', type: 'openai', baseUrl: 'https://gateway.example.com/tenant-b/v1', model: 'gpt-4o', apiKey: '' };
    await rememberSession({ sessionId: 'sess-local' }, localProvider, { sessionFile, boundariesDir });
    assert.equal(await resolveResumeTarget(true, sessionFile), 'sess-local');
    assert.equal(await getSessionBoundary('sess-local', boundariesDir), 'local:http://127.0.0.1:11434/v1#anon');

    const prompts = [];
    const ui = { confirm: async msg => { prompts.push(msg); return false; } };
    // Resuming on the same provider does not prompt.
    assert.equal(await confirmSessionTransfer('sess-local', localProvider, ui, boundariesDir), true);
    assert.equal(prompts.length, 0);
    // Resuming a local session on cloud prompts and respects denial.
    assert.equal(await confirmSessionTransfer('sess-local', cloudProvider, ui, boundariesDir), false);
    assert.match(prompts[0], /http:\/\/127\.0\.0\.1:11434\/v1/);
    assert.match(prompts[0], /GitHub Copilot cloud/);

    // Same-origin tenant path change also requires transfer confirmation showing full destination path.
    await rememberSession({ sessionId: 'sess-a' }, tenantA, { sessionFile, boundariesDir });
    assert.equal(await confirmSessionTransfer('sess-a', tenantB, ui, boundariesDir), false);
    assert.match(prompts[1], /https:\/\/gateway\.example\.com\/tenant-b\/v1/);
    // Independent per-session files ensure recording sess-a never overwrites sess-local.
    assert.equal(await getSessionBoundary('sess-local', boundariesDir), 'local:http://127.0.0.1:11434/v1#anon');

    // Changing only the API key on the same endpoint is also a boundary change and never stores the raw secret.
    const tenantAKey1 = { ...tenantA, apiKey: 'sk-account-one' };
    const tenantAKey2 = { ...tenantA, apiKey: 'sk-account-two' };
    await rememberSession({ sessionId: 'sess-key' }, tenantAKey1, { sessionFile, boundariesDir });
    const storedBoundary = await getSessionBoundary('sess-key', boundariesDir);
    assert.ok(storedBoundary && !storedBoundary.includes('sk-account-one'));
    assert.equal(await confirmSessionTransfer('sess-key', tenantAKey1, ui, boundariesDir), true);
    assert.equal(await confirmSessionTransfer('sess-key', tenantAKey2, ui, boundariesDir), false);
    assert.match(prompts[2], /different API key/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('local Ollama commands reject other profiles and identify unresponsive managed servers', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('function localOllamaUrl()');
  const end = source.indexOf('function chooseActions(', start);
  assert.ok(start >= 0 && end > start);
  const messages = [];
  let probes = 0;
  const local = { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'model' };
  const status = { installed: true, running: false, managed: true, pid: 123, origin: 'http://127.0.0.1:11434', models: [] };
  const context = vm.createContext({
    prefs: { provider: { ...local, profiles: { local } } },
    ollamaStatus: async () => { probes++; return status; },
    isLoopbackOllamaUrl: () => true,
    screen: { choose: () => { throw new Error('unexpected menu'); } },
    ui: { status() {}, text: text => messages.push(text) },
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.api = { localProviderHint, handleLocalOllama };`, context);
  const hint = await context.api.localProviderHint(local);
  assert.match(hint, /PID 123.*not responding/);
  assert.match(hint, /\/local stop followed by \/local start/);
  await context.api.handleLocalOllama('status');
  await context.api.handleLocalOllama('models');
  assert.equal(messages.length, 2);
  for (const message of messages) assert.match(message, /PID 123.*not responding/);
  const before = probes;
  context.prefs.provider.type = 'llama_cpp';
  await assert.rejects(context.api.handleLocalOllama('start'), /local profile is not Ollama/);
  assert.equal(probes, before);
  context.prefs.provider.mode = 'cloud';
  context.prefs.provider.profiles.local.type = 'lm_studio';
  await assert.rejects(context.api.handleLocalOllama('status'), /local profile is not Ollama/);
  assert.equal(probes, before);
});

test('local Ollama model displays label remote metadata without exposing its contents', async () => {
  const source = await readFile(join(process.cwd(), 'tui', 'main.js'), 'utf8');
  const start = source.indexOf('function localOllamaUrl()');
  const end = source.indexOf('function chooseActions(', start);
  assert.ok(start >= 0 && end > start);
  const local = { mode: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'remote' };
  const models = [
    { name: 'remote', size: 32, remote_host: 'https://secret.example/\u001b[31m', remote_model: 'secret-model' },
    { name: 'partial', size: 0, remote_model: 'secret-model' },
    { name: 'ordinary', size: 0 },
  ];
  const messages = [];
  let menu;
  const context = vm.createContext({
    prefs: { provider: { ...local, profiles: { local } } },
    ollamaStatus: async () => ({ running: true, installed: true, origin: 'http://127.0.0.1:11434', models }),
    isLoopbackOllamaUrl: () => true,
    startOllama: async () => ({ alreadyRunning: true, endpoint: { origin: 'http://127.0.0.1:11434' }, models }),
    formatBytes: size => size ? `${size} bytes` : '',
    screen: { choose: (title, items) => { menu = { title, items }; } },
    ui: { status() {}, text: text => messages.push(text) },
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.handleLocalOllama = handleLocalOllama;\nthis.localProviderHint = localProviderHint;`, context);
  await context.handleLocalOllama('models');
  assert.match(menu.items[0].detail, /Current.*Remote-backed.*32 bytes/);
  assert.match(menu.items[1].detail, /Remote-backed/);
  assert.doesNotMatch(menu.items[2].detail, /Remote-backed/);
  assert.equal(menu.items[0].value, '/provider model remote');
  await context.handleLocalOllama('status');
  await context.handleLocalOllama('start');
  context.prefs.provider.mode = 'cloud';
  await context.handleLocalOllama('models');
  for (const message of messages) {
    assert.match(message, /remote \(remote-backed\)/);
    assert.match(message, /partial \(remote-backed\)/);
    assert.doesNotMatch(message, /secret|\\u001b|\u001b/);
  }
  const hint = await context.localProviderHint({ ...local, model: 'missing' });
  assert.match(hint, /remote \(remote-backed\)/);
  assert.doesNotMatch(hint, /secret|\\u001b|\u001b/);
  assert.doesNotMatch(JSON.stringify(menu), /secret|\\u001b/);
});

test('one streamed answer per turn, including multi-step tool use', async () => {
  const messages = [];
  let listener;
  const session = {
    on(fn) { listener = fn; return () => { listener = null; }; },
    async sendAndWait({ prompt }) {
      assert.equal(prompt, 'hi');
      listener({ type: 'assistant.reasoning_delta', data: { deltaContent: 'not for display' } });
      listener({ type: 'assistant.reasoning_delta', data: { deltaContent: 'still private' } });
      listener({ type: 'assistant.message_delta', data: { deltaContent: 'Hello' } });
      listener({ type: 'assistant.message', data: { content: 'Hello' } });
      listener({ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 't', arguments: 'not for display' } });
      listener({ type: 'tool.execution_complete', data: { toolCallId: 't', success: true } });
      listener({ type: 'assistant.usage', data: { model: 'served-model' } });
      listener({ type: 'assistant.message', data: { content: 'Done' } });
    },
  };
  const append = value => messages.push(value);
  const model = await turn(session, 'hi', { text: append, status: append, delta: append, activity: append });
  assert.equal(model, 'served-model');
  assert.match(messages[4], /^✓ bash  \d+\.\ds$/);
  assert.deepEqual(messages.filter((_, i) => i !== 4), ['Waiting for model', 'Thinking', 'Hello', 'Running bash', 'Waiting for reply', 'Done']);
  assert.equal(listener, null);
});
