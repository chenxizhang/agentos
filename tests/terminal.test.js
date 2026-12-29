import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters as plain } from 'node:util';
import { applySandboxState, catalog, invoke, isSandboxEnabled, parseHelp, parseSlash, refreshStatus } from '../tui/commands.js';
import { formatCwd, frame, layoutInput, markdown } from '../tui/render.js';
import { Terminal } from '../tui/terminal.js';

test('command palette merges CLI help, session aliases and skill visibility without duplicates', () => {
  const commands = parseHelp('  Help:\n    /mode  switch mode\n    /client-only   host action\n');
  const actions = catalog({ commands }, [
    { name: 'mode', aliases: ['go'], kind: 'builtin', description: 'Mode' },
    { name: 'local-test', kind: 'skill', description: 'Test' },
  ], [
    { name: 'local-test', enabled: true, userInvocable: true },
    { name: 'disabled', enabled: false },
    { name: 'private', enabled: true, userInvocable: false },
  ]);
  const find = text => parseSlash(text, actions);
  assert.equal(find('/go now').name, 'mode');
  assert.equal(find('/client-only').action.type, 'CLI only');
  assert.equal(find('/private').action.type, 'Agent skill');
  assert.equal(find('/disabled').action, undefined);
  assert.equal(actions.filter(a => a.name === 'local-test').length, 1);
  assert.equal(find('/local-test first\nsecond').input, 'first\nsecond');
  assert.equal(find('/home/agent/workspace'), undefined);
  assert.ok(catalog(undefined).length > 0);
});

test('runtime text is displayed locally; only SDK agent prompts become turns', async () => {
  const session = { rpc: { commands: { invoke: async ({ name, input }) =>
    name === 'usage' ? { kind: 'text', text: 'usage report' } :
      { kind: 'agent-prompt', prompt: 'resolved skill', displayPrompt: input } } } };
  const seen = [];
  const display = { add: (...args) => seen.push(args) };
  assert.equal(await invoke(session, { name: 'usage' }, display), undefined);
  assert.deepEqual(seen, [['local', 'usage report']]);
  assert.deepEqual(await invoke(session, { name: 'test', input: 'task' }, display),
    { prompt: 'resolved skill', displayPrompt: 'task' });
  await assert.rejects(invoke(session, { name: 'voice', action: { type: 'CLI only' } }, display), /native CLI/);
});

test('wide characters wrap at cell boundaries and pasted lines do not submit', () => {
  assert.deepEqual(layoutInput('ab你好', 3, 5), { rows: ['ab你', '好'], cursorX: 0, cursorY: 1 });
  const screen = new Terminal();
  screen.draw = () => {};
  screen.key(undefined, { name: 'paste-start' });
  screen.key('text', { sequence: '你好\r\nworld' });
  screen.key(undefined, { name: 'paste-end' });
  assert.equal(screen.draft, '你好\nworld');
  assert.deepEqual(screen.history, []);
  screen.setDraft('hello👩‍💻');
  screen.key(undefined, { name: 'backspace' });
  assert.equal(screen.draft, 'hello');
});

test('rendering strips terminal escapes and formats Markdown, keeping input on screen', () => {
  const lines = markdown('## **Title**\n```js\nconst x = 1;\n```\n\x1b[2J', 40);
  assert.ok(!lines.join('').includes('\x1b[2J'));
  assert.equal(plain(lines[0]), 'Title');
  assert.ok(plain(lines[2]).includes('const x = 1'));
  const screen = new Terminal();
  screen.model = 'auto';
  screen.actions = catalog({});
  screen.setDraft('/mo');
  const view = frame(screen, 45, 14);
  assert.equal(view.lines.length, 14);
  assert.ok(view.lines.some(line => line.includes('/model')));
  assert.match(plain(view.lines[view.row - 1]), /❯ \/mo/);

  // Provider API key drafts render masked and never enter input history.
  screen.draw = () => {};
  screen.setDraft('/provider key sk-live-secret');
  const secretView = frame(screen, 60, 14);
  const rendered = secretView.lines.map(plain).join('\n');
  assert.ok(!rendered.includes('sk-live-secret'));
  assert.match(rendered, /\/provider key \*{14}/);
  let submitted;
  screen.receive = value => { submitted = value; };
  screen.submit();
  assert.equal(submitted, '/provider key sk-live-secret');
  assert.deepEqual(screen.history, []);
  screen.setDraft('/provider key clear');
  screen.receive = value => { submitted = value; };
  screen.submit();
  assert.equal(submitted, '/provider key clear');
  assert.deepEqual(screen.history, ['/provider key clear']);
});

test('header displays version, live working directory, and Sandbox (disabled) when disabled', async () => {
  assert.equal(formatCwd('/home/agent/projects/demo', '/home/agent'), '~/projects/demo');
  assert.equal(formatCwd('/home/agent', '/home/agent'), '~');
  assert.equal(formatCwd('/tmp/outside', '/home/agent'), '/tmp/outside');

  const screen = new Terminal();
  screen.schedule = () => {};
  screen.model = 'auto';
  screen.version = 'v1.0.0-preview.12';
  screen.cwd = '/tmp/agentos-custom-dir';
  const normal = plain(frame(screen, 110, 14).lines[0]);
  assert.match(normal, /AgentOS v1\.0\.0-preview\.12/);
  assert.match(normal, /\/tmp\/agentos-custom-dir/);
  assert.match(normal, /FreeHand/);
  assert.match(normal, /Sandbox\s+YOLO/);

  assert.equal(isSandboxEnabled({ config: { enabled: true }, disabledForSession: false, sessionOverride: null, configSource: 'session_flag' }), true);
  assert.equal(isSandboxEnabled({ config: { enabled: true }, disabledForSession: true }), false);
  assert.equal(isSandboxEnabled({ config: { enabled: true }, sessionOverride: false }), false);
  assert.equal(isSandboxEnabled({ config: { enabled: true }, configSource: 'unsupported_host' }), false);
  assert.equal(isSandboxEnabled({ config: { enabled: false } }), false);

  const mockSession = {
    rpc: {
      mode: { get: async () => 'interactive' },
      permissions: { getMode: async () => ({ mode: 'allow-all' }) },
      sandbox: { getState: async () => ({ config: { enabled: true }, disabledForSession: true, sessionOverride: false, configSource: 'session_disabled', incarnation: 1, revision: 0 }) },
    },
  };
  await refreshStatus(mockSession, screen);
  assert.equal(screen.sandboxEnabled, false);
  assert.equal(screen.sandbox, 'Sandbox (disabled)');
  const disabledHeader = frame(screen, 120, 14).lines[0];
  assert.match(plain(disabledHeader), /Sandbox \(disabled\)/);
  assert.match(disabledHeader, /\x1b\[38;5;210mSandbox \(disabled\)/);

  applySandboxState(screen, { config: { enabled: true }, disabledForSession: false, sessionOverride: null, configSource: 'session_flag', incarnation: 2, revision: 5 });
  assert.equal(screen.sandboxEnabled, true);
  assert.equal(screen.sandbox, 'Sandbox');

  // Stale in-flight refreshStatus must not overwrite a newer sandbox disable event
  let resolveMode;
  const staleSession = {
    rpc: {
      mode: { get: () => new Promise(r => { resolveMode = r; }) },
      permissions: { getMode: async () => ({ mode: 'allow-all' }) },
      sandbox: { getState: async () => ({ config: { enabled: true }, disabledForSession: false, incarnation: 2, revision: 5 }) },
    },
  };
  const pendingRefresh = refreshStatus(staleSession, screen);
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: true, incarnation: 2, revision: 6 });
  resolveMode('interactive');
  await pendingRefresh;
  assert.equal(screen.sandboxEnabled, false);
  assert.equal(screen.sandbox, 'Sandbox (disabled)');

  // Newer revision snapshot must still apply even if an older event arrived mid-refresh
  let resolveMode2;
  const newerSession = {
    rpc: {
      mode: { get: () => new Promise(r => { resolveMode2 = r; }) },
      permissions: { getMode: async () => ({ mode: 'allow-all' }) },
      sandbox: { getState: async () => ({ config: { enabled: true }, disabledForSession: true, incarnation: 2, revision: 8 }) },
    },
  };
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: false, incarnation: 2, revision: 7 });
  const pendingNewer = refreshStatus(newerSession, screen);
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: false, incarnation: 2, revision: 7 });
  resolveMode2('interactive');
  await pendingNewer;
  assert.equal(screen.sandboxEnabled, false);
  assert.equal(screen.sandbox, 'Sandbox (disabled)');

  // Revisions are ordered only within one runtime incarnation.
  let resolveMode3;
  const replacementSession = {
    rpc: {
      mode: { get: () => new Promise(r => { resolveMode3 = r; }) },
      permissions: { getMode: async () => ({ mode: 'allow-all' }) },
      sandbox: { getState: async () => ({ config: { enabled: true }, disabledForSession: false, incarnation: 3, revision: 1 }) },
    },
  };
  const pendingReplacement = refreshStatus(replacementSession, screen);
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: true, incarnation: 3, revision: 0 });
  resolveMode3('interactive');
  await pendingReplacement;
  assert.equal(screen.sandboxEnabled, true);

  // Attachment clears ordering metadata so a newly attached runtime's state is accepted.
  screen.sandboxIncarnation = undefined;
  screen.sandboxRevision = undefined;
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: true, incarnation: 1, revision: 0 });
  assert.equal(screen.sandboxEnabled, false);

  // An in-flight status request from the previous attachment cannot overwrite its replacement.
  let resolveOldMode;
  const oldSession = {
    rpc: {
      mode: { get: () => new Promise(r => { resolveOldMode = r; }) },
      permissions: { getMode: async () => ({ mode: 'allow-all' }) },
      sandbox: { getState: async () => ({ config: { enabled: true }, disabledForSession: false, incarnation: 2, revision: 200 }) },
    },
  };
  screen.sandboxAttachment = 4;
  const oldRefresh = refreshStatus(oldSession, screen);
  screen.sandboxAttachment = 5;
  screen.sandboxIncarnation = undefined;
  screen.sandboxRevision = undefined;
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: true, incarnation: 1, revision: 0 });
  resolveOldMode('interactive');
  await oldRefresh;
  assert.equal(screen.sandboxEnabled, false);

  // Accepting an unversioned state clears old protocol metadata.
  applySandboxState(screen, { config: { enabled: true }, disabledForSession: true });
  assert.equal(screen.sandboxIncarnation, undefined);
  assert.equal(screen.sandboxRevision, undefined);

  // Sanitize control chars/newlines in cwd and keep Sandbox (disabled) + permission visible on narrow headers
  screen.cwd = '/tmp/bad\x1b[31m\ndir';
  const sanitized = frame(screen, 120, 14).lines[0];
  assert.ok(!sanitized.includes('\x1b[31m') && !sanitized.includes('\n'));
  assert.match(plain(sanitized), /\/tmp\/bad dir/);
  for (const cols of [27, 28, 45]) {
    const narrow = plain(frame(screen, cols, 14).lines[0]);
    assert.match(narrow, /Sandbox \(disabled\)/);
    assert.match(narrow, /YOLO/);
  }
});
