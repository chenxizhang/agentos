import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  confirmSessionTransfer,
  createClientWithProvider,
  openSession,
  providerSessionConfig,
  recordSessionBoundary,
  rememberSession,
  resolveResumeTarget,
  sandboxPolicy,
  turn,
} from './agent.js';
import { CheckpointStore } from './checkpoint.js';
import { applySandboxState, catalog, installedCatalog, invoke, parseSlash, refreshCommands, refreshStatus } from './commands.js';
import { connectGitHub, execute, localCommand, login } from './local.js';
import { addMemory, clearMemory, forgetMemory, loadEntries, memoryFile, memoryPrompt, searchMemory } from './memory.js';
import { defaultModel, modelIntent, selectModel } from './models.js';
import {
  formatBytes,
  installOllama,
  isLoopbackOllamaUrl,
  ollamaStatus,
  parseOllamaCommand,
  pullOllamaModel,
  removeOllamaModel,
  startOllama,
  stopOllama,
} from './ollama.js';
import {
  EFFORTS,
  HARNESSES,
  PERMISSIONS,
  PROVIDER_MODES,
  PROVIDER_TYPES,
  loadPrefs,
  maskApiKey,
  parseProviderBaseUrl,
  parseProviderModel,
  providerBoundaryChanged,
  providerBoundaryLabel,
  providerSelectionId,
  redactProviderInput,
  savePrefs,
  switchProviderMode,
  updateProviderProfile,
} from './prefs.js';
import { listAllTasks, runUserTimerNow, stopUserTimer } from './tasks.js';
import { Terminal } from './terminal.js';
import { clean } from './render.js';
import { applyUpdate, bundledVersion, checkRelease, checkSdkVersion, loadedVersion, rollbackOverlay, selectedVersion, TUI_ASSET } from './update.js';

const exec = promisify(execFile);
const PERMISSION_LABELS = { safe: 'Safe', balanced: 'Balanced', yolo: 'YOLO' };
const screen = new Terminal();
const checkpoints = new CheckpointStore(process.cwd());
let prefs = await loadPrefs();
screen.prefs = prefs;
screen.version = await loadedVersion();
screen.cwd = process.cwd();
screen.theme = prefs.theme;
screen.harness = prefs.harness;
screen.effort = prefs.effort;
screen.permission = PERMISSION_LABELS[prefs.permission];
screen.model = prefs.provider.mode === 'cloud' ? await defaultModel() : providerSelectionId(prefs.provider);
screen.actions = catalog({});
let client, session, controller, firstReply, stream, runningTurn, offSessionEvents;
let sessionHasTurns = false;
let sessionEpoch = 0;
let sessionConversationRevision = 0;
let sessionRememberWrite = Promise.resolve();
let sessionProviderSnapshot = undefined;
let sessionRememberWarning = false;
let pending = Promise.resolve();
const elapsed = () => ((performance.now() - screen.started) / 1000).toFixed(1);
const ui = {
  file(path) { screen.canvas.changed(path); },
  text(message) { screen.add('local', message); },
  activity(message, detail) { screen.add(detail ? 'tool' : 'meta', message, detail); },
  context(used, limit) {
    screen.context = `${Math.round(100 * used / limit)}% context`;
  },
  status(activity) {
    stream = undefined;
    screen.status = clean(activity).replaceAll('\n', ' ');
    screen.draw();
  },
  delta(fragment) {
    firstReply ??= elapsed();
    screen.status = 'Writing';
    if (!stream || screen.entries.at(-1) !== stream) {
      screen.add('agent', '');
      stream = screen.entries.at(-1);
    }
    stream.text += fragment;
    screen.schedule();
  },
  ask(label) {
    if (!controller) return Promise.reject(new Error('No active request.'));
    const { signal } = controller;
    const next = pending.then(() => screen.ask(label, signal));
    pending = next.then(() => {}, () => {});
    return next;
  },
  async confirm(detail) {
    const answer = await ui.ask(`${detail}\nAllow once?  Yes / No  [No]`);
    const ok = /^(yes|y|是|允许|同意|可以)$/i.test(answer);
    if (!ok) ui.text('Not approved.');
    return ok;
  },
};

async function disconnect() {
  const previous = client;
  offSessionEvents?.();
  offSessionEvents = undefined;
  sessionEpoch += 1;
  sessionProviderSnapshot = undefined;
  sessionRememberWarning = false;
  screen.sandboxAttachment = (screen.sandboxAttachment ?? 0) + 1;
  sessionHasTurns = false;
  session = client = screen.lastUsed = screen.context = screen.sandboxIncarnation = screen.sandboxRevision = undefined;
  screen.actions = catalog(screen.installed);
  screen.runtime = screen.skills = undefined;
  if (previous) await previous.stop();
}

function snapshotProvider(provider) {
  return provider ? JSON.parse(JSON.stringify(provider)) : provider;
}

async function attach(resume = false) {
  const current = client;
  const providerSnapshot = snapshotProvider(prefs.provider);
  const memory = await memoryPrompt(memoryFile(providerSnapshot)).catch(() => '');
  const ready = await openSession(current, ui, resume, screen.model, {
    permission: prefs.permission,
    harness: prefs.harness,
    effort: prefs.effort,
    provider: providerSnapshot,
    memory,
  });
  if (current !== client || screen.closed) return;
  offSessionEvents?.();
  const epoch = ++sessionEpoch;
  screen.sandboxAttachment = (screen.sandboxAttachment ?? 0) + 1;
  session = ready;
  sessionProviderSnapshot = snapshotProvider(providerSnapshot);
  sessionRememberWarning = false;
  if (!resume) sessionHasTurns = false;
  screen.sandboxIncarnation = undefined;
  screen.sandboxRevision = undefined;
  offSessionEvents = typeof ready.on === 'function'
    ? ready.on(event => {
      if (event.type === 'session.sandbox_state_changed') applySandboxState(screen, event.data);
      if (session === ready && sessionEpoch === epoch && isConversationEvent(event)) {
        sessionConversationRevision += 1;
        if (!sessionHasTurns) {
          sessionHasTurns = true;
          rememberActiveSession(ready, epoch, sessionProviderSnapshot);
        }
      }
    })
    : undefined;
  screen.context = screen.lastUsed = undefined;
  await recordSessionBoundary(ready.sessionId, sessionProviderSnapshot).catch(() => {});
  await Promise.all([refreshStatus(ready, screen), refreshCommands(ready, screen)]);
}

function hasConversation() {
  return Boolean(session && sessionHasTurns);
}

function isConversationEvent(event) {
  return Boolean(event && !event.agentId && event.ephemeral !== true && ['user.message', 'assistant.message'].includes(event.type));
}

function rememberActiveSession(activeSession, epoch, provider) {
  sessionRememberWrite = sessionRememberWrite
    .catch(() => {})
    .then(() => {
      if (session !== activeSession || sessionEpoch !== epoch) return;
      return rememberSession(activeSession, snapshotProvider(provider)).catch(error => {
        if (session === activeSession && sessionEpoch === epoch && !sessionRememberWarning) {
          sessionRememberWarning = true;
          ui.text(`Could not record this session for resume (${error.message}).`);
        }
      });
    })
    .catch(() => {});
  return sessionRememberWrite;
}

async function reconcileConversationState(activeSession) {
  try {
    const events = await activeSession.getEvents();
    return events.some(event => isConversationEvent(event));
  } catch {
    return undefined;
  }
}

async function updatePrefs(patch, reattach = false) {
  prefs = await savePrefs({ ...prefs, ...patch });
  screen.prefs = prefs;
  screen.theme = prefs.theme;
  screen.harness = prefs.harness;
  screen.effort = prefs.effort;
  screen.permission = PERMISSION_LABELS[prefs.permission];
  if (reattach && session) {
    if (hasConversation()) {
      await switchSession(session.sessionId, true, { skipTransferCheck: true });
    } else {
      await switchSession(false, true);
    }
  }
}

async function warmup() {
  const current = createClientWithProvider(prefs.provider);
  client = current;
  await current.start();
  const cloud = prefs.provider.mode === 'cloud';
  const shouldAttach = !cloud || (await current.getAuthStatus()).isAuthenticated;
  if (shouldAttach && client === current && !screen.closed) {
    if (cloud) {
      current.listModels().catch(error => {
        if (current === client && !screen.closed) screen.add('error', `Model catalog: ${error.message}`);
      });
    }
    await attach();
  }
}

async function connect(force, signal) {
  if (prefs.provider.mode !== 'cloud') {
    ui.status(`Connecting to ${prefs.provider.mode} model provider`);
    if (!client) {
      client = createClientWithProvider(prefs.provider);
      await client.start();
    }
    return true;
  }
  ui.status('Connecting to GitHub');
  if (!client) {
    client = createClientWithProvider(prefs.provider);
    await client.start();
  }
  if (force || !(await client.getAuthStatus()).isAuthenticated) {
    await disconnect();
    if (!await login(ui, signal)) return false;
    client = createClientWithProvider(prefs.provider);
    await client.start();
    if (!(await client.getAuthStatus()).isAuthenticated) throw new Error('Please sign in again.');
  }
  return true;
}

async function restoreTimeline() {
  const activeSession = session;
  const epoch = sessionEpoch;
  const events = await activeSession.getEvents();
  if (session !== activeSession || sessionEpoch !== epoch) return;
  screen.entries = [];
  for (const { type, data, agentId, timestamp, ephemeral } of events) {
    if (agentId || ephemeral === true || !['user.message', 'assistant.message'].includes(type)) continue;
    const text = data.displayPrompt ?? data.content;
    if (!text) continue;
    screen.add(type === 'user.message' ? 'user' : 'agent', text);
    screen.entries.at(-1).time = new Date(timestamp).toTimeString().slice(0, 5);
  }
}

async function switchSession(id, force = false, { skipTransferCheck = false } = {}) {
  const previous = session;
  const target = id ? await resolveResumeTarget(id) : false;
  if (target && !skipTransferCheck) {
    if (!await confirmSessionTransfer(target, prefs.provider, ui)) {
      ui.text('Resume cancelled; conversation history was not transferred.');
      return;
    }
  }
  if (force || target !== previous?.sessionId || !target) {
    await attach(target);
    if (previous && previous !== session && previous.sessionId !== session?.sessionId) {
      await previous.disconnect();
    }
  }
  if (!session) return;
  if (target) {
    const activeSession = session;
    const epoch = sessionEpoch;
    const revision = sessionConversationRevision;
    await restoreTimeline();
    if (session !== activeSession || sessionEpoch !== epoch) return;
    const turns = screen.entries.some(e => e.kind === 'user' || e.kind === 'agent');
    if (turns || sessionConversationRevision === revision) sessionHasTurns = turns;
    if (sessionHasTurns) await rememberActiveSession(activeSession, epoch, sessionProviderSnapshot);
    ui.activity('Session resumed.');
  } else {
    sessionHasTurns = false;
    screen.entries = [];
    ui.activity('New conversation ready.');
  }
}

async function reconnectProvider(next, signal) {
  await warming;
  warming = undefined;
  signal.throwIfAborted();
  const previousProvider = sessionProviderSnapshot
    ? snapshotProvider(sessionProviderSnapshot)
    : snapshotProvider(prefs.provider);
  const previousHasHistory = Boolean(session && hasConversation());
  const previousId = previousHasHistory ? session.sessionId : undefined;
  let resumeId = previousId;
  if (previousId && providerBoundaryChanged(previousProvider, next)) {
    const approved = await ui.confirm(
      `Transfer existing conversation history to ${providerBoundaryLabel(next)}? Choose No to start a fresh conversation instead.`
    );
    if (!approved) resumeId = undefined;
  }
  await updatePrefs({ provider: next });
  screen.model = next.mode === 'cloud' ? await defaultModel() : providerSelectionId(next);
  await disconnect();
  if (next.mode === 'cloud') {
    if (!await connect(false, signal)) {
      if (previousId) screen.entries = [];
      return false;
    }
  } else {
    await connect(false, signal);
  }
  if (resumeId) {
    try {
      await switchSession(resumeId, true, { skipTransferCheck: true });
      return true;
    } catch (error) {
      await switchSession(false, true);
      ui.text(`Could not resume previous conversation (${error.message}); started a new conversation.`);
      return true;
    }
  }
  if (previousId) {
    await switchSession(false, true);
    ui.text('Started a new conversation without transferring previous messages.');
    return true;
  }
  await attach();
  return true;
}

function localOllamaUrl() {
  return prefs.provider.profiles?.local?.baseUrl || 'http://127.0.0.1:11434/v1';
}

function modelInstalled(models, target) {
  return models.some(m => m.name === target || (!target.includes(':') && m.name === `${target}:latest`));
}

function remoteOllamaModel(model) {
  return Boolean(model.remote_host || model.remote_model);
}

function unresponsiveOllamaHint(st) {
  if (st.running || !st.managed || !st.pid) return '';
  return `Managed Ollama (PID ${st.pid}) is not responding. Check ~/.config/agentos/ollama/server.log or run /local stop followed by /local start.`;
}

async function localProviderHint(provider, signal) {
  if (provider.mode !== 'local' || provider.type !== 'ollama' || !isLoopbackOllamaUrl(provider.baseUrl)) return '';
  const st = await ollamaStatus(provider.baseUrl, { signal }).catch(() => null);
  if (!st) return '';
  if (!st.running) {
    const unresponsive = unresponsiveOllamaHint(st);
    if (unresponsive) return `\n${unresponsive}`;
    return st.installed
      ? '\nLocal Ollama is not running. Run /local start (or type "ollama serve").'
      : '\nOllama is not installed yet. Run /local install (or type "install ollama"), then /local start and /local pull.';
  }
  if (!modelInstalled(st.models, provider.model)) {
    const available = st.models.length ? ` Installed: ${st.models.slice(0, 5).map(m => `${m.name}${remoteOllamaModel(m) ? ' (remote-backed)' : ''}`).join(', ')}.` : '';
    return `\nModel "${provider.model}" is not pulled locally yet.${available} Run /local pull ${provider.model} (or /local models).`;
  }
  return `\nLocal Ollama ready at ${st.origin}.`;
}

async function handleLocalOllama(action, arg, signal) {
  const localProfile = prefs.provider.mode === 'local' ? prefs.provider : prefs.provider.profiles?.local;
  if (localProfile?.type && localProfile.type !== 'ollama') {
    throw new Error('The local profile is not Ollama. Switch to local mode and set /provider type ollama before using /local.');
  }
  const baseUrl = prefs.provider.mode === 'local' ? prefs.provider.baseUrl : localOllamaUrl();
  const defaultLocalModel = prefs.provider.profiles?.local?.model || 'qwen3:1.7b';
  if (!action) {
    return screen.choose('Local Ollama runtime', [
      { label: 'status', detail: 'Show Ollama binary, server status, and installed models', value: '/local status' },
      { label: 'install', detail: 'Download & install official Ollama under ~/.local (no sudo, SHA-256 verified)', value: '/local install' },
      { label: 'start', detail: `Start local Ollama server (${baseUrl})`, value: '/local start' },
      { label: 'stop', detail: 'Stop AgentOS-managed local Ollama server', value: '/local stop' },
      { label: 'pull', detail: `Download a model (default: ${defaultLocalModel})`, value: '/local pull ', insert: true },
      { label: 'models', detail: 'Browse & select an installed local model', value: '/local models' },
      { label: 'rm', detail: 'Remove an installed local model', value: '/local rm ', insert: true },
    ]);
  }
  if (action === 'status') {
    ui.status('Checking local Ollama status');
    const st = await ollamaStatus(baseUrl, { signal });
    const lines = [
      `Binary: ${st.installed ? `${st.bin}${st.version ? ` (${st.version})` : ''}` : (st.running && !st.managed ? 'not installed (external server)' : 'not installed (run /local install)')}`,
      `Endpoint: ${st.origin || baseUrl}`,
      `Server: ${st.running ? (st.managed ? `running (AgentOS PID ${st.pid})` : 'running (external)') : (unresponsiveOllamaHint(st) || 'stopped (run /local start)')}`,
      `Configured local model: ${defaultLocalModel}`,
      st.models.length
        ? `Installed models (${st.models.length}): ${st.models.map(m => `${m.name}${remoteOllamaModel(m) ? ' (remote-backed)' : ''}${m.size ? ` (${formatBytes(m.size)})` : ''}`).join(', ')}`
        : (st.running ? 'Installed models: none (run /local pull)' : 'Installed models: unavailable while server is not responding'),
    ];
    return ui.text(lines.join('\n'));
  }
  if (action === 'install') {
    if (!await ui.confirm('Download and install official Ollama for Linux x86-64 (~1.7 GB, SHA-256 verified) under ~/.config/agentos/ollama?')) {
      return;
    }
    const res = await installOllama({ baseUrl, signal, onStatus: msg => ui.status(msg) });
    return ui.text([
      `Installed Ollama ${res.tag} at ${res.bin}`,
      `SHA-256: ${res.sha256.slice(0, 16)}…`,
      `Next: run /local start and /local pull ${defaultLocalModel}, then /provider local.`,
    ].join('\n'));
  }
  if (action === 'start') {
    ui.status(`Starting local Ollama at ${baseUrl}`);
    const res = await startOllama(baseUrl, { signal });
    const count = res.models.length;
    const summary = res.alreadyRunning
      ? `Local Ollama is already running at ${res.endpoint.origin}.`
      : `Started local Ollama at ${res.endpoint.origin} (PID ${res.pid}).`;
    const modelHint = count
      ? `Installed models (${count}): ${res.models.slice(0, 8).map(m => `${m.name}${remoteOllamaModel(m) ? ' (remote-backed)' : ''}`).join(', ')}`
      : `No models pulled yet. Run /local pull ${defaultLocalModel}.`;
    return ui.text(`${summary}\n${modelHint}`);
  }
  if (action === 'stop') {
    ui.status('Stopping local Ollama');
    const res = await stopOllama(baseUrl, { signal });
    return ui.text(res.message);
  }
  if (action === 'pull') {
    const target = arg || defaultLocalModel;
    const res = await pullOllamaModel(target, baseUrl, { signal, onStatus: msg => ui.status(msg) });
    const switchHint = prefs.provider.mode === 'local' && prefs.provider.model === res.model
      ? 'Ready to chat in local mode.'
      : (prefs.provider.mode === 'local'
        ? `Run /provider model ${res.model} to select it.`
        : `Run /provider local (and /provider model ${res.model}) to use it.`);
    return ui.text(`Pulled local model ${res.model} on ${res.endpoint.origin}.\n${switchHint}`);
  }
  if (action === 'models' || action === 'list') {
    ui.status('Listing local Ollama models');
    const st = await ollamaStatus(baseUrl, { signal });
    if (!st.running) {
      const unresponsive = unresponsiveOllamaHint(st);
      if (unresponsive) return ui.text(unresponsive);
      return ui.text(st.installed
        ? `Local Ollama is not running at ${st.origin || baseUrl}. Run /local start first.`
        : 'Ollama is not installed yet. Run /local install first.');
    }
    if (!st.models.length) {
      return ui.text(`No models installed on ${st.origin}. Run /local pull ${defaultLocalModel}.`);
    }
    if (prefs.provider.mode === 'local') {
      return screen.choose('Local Ollama models', st.models.map(m => ({
        label: m.name,
        detail: `${m.name === prefs.provider.model ? 'Current · ' : ''}${remoteOllamaModel(m) ? 'Remote-backed · ' : ''}${formatBytes(m.size) || 'model'}`,
        value: `/provider model ${m.name}`,
      })));
    }
    return ui.text([
      `Local Ollama models at ${st.origin}:`,
      ...st.models.map(m => `- ${m.name}${remoteOllamaModel(m) ? ' (remote-backed)' : ''}${m.size ? ` (${formatBytes(m.size)})` : ''}`),
      'Switch to local mode with /provider local.',
    ].join('\n'));
  }
  if (action === 'rm' || action === 'remove') {
    if (!arg) throw new Error('Usage: /local rm <model>');
    if (!await ui.confirm(`Remove local Ollama model "${arg}"?`)) return;
    ui.status(`Removing local model ${arg}`);
    const res = await removeOllamaModel(arg, baseUrl, { signal });
    return ui.text(`Removed local model ${res.model} from ${res.endpoint.origin}.`);
  }
  throw new Error('Usage: /local [status|install|start|stop|pull [model]|models|rm <model>]');
}

function chooseActions(skillsOnly = false) {
  const items = screen.actions.filter(item => !skillsOnly || /skill/i.test(item.type));
  screen.choose(skillsOnly ? 'Skills' : 'Commands & skills', items);
}

async function copyReply() {
  const reply = screen.entries.findLast(entry => entry.kind === 'agent');
  if (!reply) throw new Error('No assistant reply to copy.');
  await new Promise((resolve, reject) => {
    const child = execFile('/mnt/c/Windows/System32/clip.exe', error => error ? reject(error) : resolve());
    child.stdin.on('error', reject);
    child.stdin.end(reply.text, 'utf16le');
  });
  ui.activity('Copied Markdown to Windows.');
}

async function modelControl(intent, signal) {
  if (prefs.provider.mode !== 'cloud') {
    if (intent.action === 'list') {
      return ui.text([
        `Provider model: ${prefs.provider.model}`,
        `Selection id: ${providerSelectionId(prefs.provider)}`,
        'Use /provider model <id> to switch model id for your local/custom endpoint.',
      ].join('\n'));
    }
    if (intent.action === 'set') {
      const model = parseProviderModel(intent.name);
      const next = updateProviderProfile(prefs.provider, { model });
      await reconnectProvider(next, signal);
      return ui.text(`Provider model: ${next.model}  ·  Saved for future sessions.`);
    }
    return ui.text(`Provider model: ${prefs.provider.model}`);
  }
  ui.status('Checking available models');
  if (intent.action === 'list') {
    const models = await client.listModels();
    const items = [{ id: 'auto', name: 'Automatic selection' }, ...models.filter(m => m.policy?.state !== 'disabled' && m.id !== 'auto')];
    screen.choose('Choose model', items.map(({ id, name }) => ({
      label: id, detail: id === screen.model ? 'Current' : name, value: `/model ${id}`,
    })));
    return;
  }
  screen.model = await selectModel(client, session, intent.name);
  ui.text(`Default model: ${screen.model}  ·  Saved for future sessions.`);
}

async function sessionCommand(command) {
  const { name, input } = command;
  const rpc = session.rpc;
  switch (name) {
    case 'collect-debug-logs': {
      if (!await ui.confirm('Save session diagnostics locally? Review the archive before sharing.')) return;
      const result = await rpc.debug.collectLogs({
        destination: { kind: 'archive', outputPath: `${process.cwd()}/agentos-debug.tgz`, noOverwrite: true },
      });
      return ui.text(`Saved locally: ${result.path}`);
    }
    case 'ide': {
      const state = await rpc.mcp.ide.state();
      return ui.text(state.connectedIde ? 'IDE connected.' : 'IDE not connected. Starting a connection requires the native CLI.');
    }
    case 'limits': {
      const { quotaSnapshots } = await client.rpc.account.getQuota({});
      const rows = Object.entries(quotaSnapshots).map(([key, q]) =>
        `${key}  ${q.isUnlimitedEntitlement ? 'Unlimited' : `${q.remainingPercentage}% remaining`}  ${q.resetDate ?? ''}`);
      return ui.text(rows.join('\n') || 'No quota data available.');
    }
    case 'environments': {
      const { environments } = await client.rpc.environments.list({});
      return ui.text(environments.map(env => `${env.name} · ${env.kind} · ${env.status}`).join('\n') || 'No environments available.');
    }
    case 'restart': {
      const id = session.sessionId;
      await disconnect();
      if (await connect(false, controller.signal)) await switchSession(id);
      return;
    }
    case 'refine': {
      const prompt = input || await ui.ask('What prompt should I improve?');
      if (!prompt) return;
      const draft = await client.createSession({
        model: screen.model,
        ...providerSessionConfig(prefs.provider),
        tools: { availableTools: [] },
        permissions: { mode: 'manual', sandbox: sandboxPolicy(null), onRequest: () => ({ kind: 'reject' }) },
      });
      const stop = () => draft.abort().catch(error => screen.add('error', error.message));
      controller.signal.addEventListener('abort', stop, { once: true });
      try {
        ui.status('Refining prompt');
        const result = await draft.sendAndWait({ prompt: `Rewrite this request clearly, in its original language. Return only the edited prompt. Do not perform the task.\n${prompt}` });
        if (!result?.data.content) throw new Error('No refined prompt returned.');
        screen.setDraft(result.data.content);
      } finally {
        controller.signal.removeEventListener('abort', stop);
        await draft.disconnect();
      }
      return;
    }
    case 'resume': {
      const sessions = (await client.listSessions({ workingDirectory: process.cwd() }))
        .filter(s => !s.isRemote && s.sessionId !== session.sessionId);
      if (input) {
        const match = sessions.filter(s => s.sessionId.startsWith(input) || s.summary === input);
        if (match.length !== 1) throw new Error('Choose a unique local session from /resume.');
        return switchSession(match[0].sessionId);
      }
      if (!sessions.length) return ui.text('No earlier sessions in this workspace.');
      return screen.choose('Resume session', sessions.map(s => ({
        label: s.summary || s.sessionId, detail: s.modifiedTime.toLocaleString(), value: `/resume ${s.sessionId}`,
      })));
    }
    case 'fork': {
      if (/^worktree\b/.test(input)) throw new Error('Worktree forks require the native CLI.');
      const fork = await client.rpc.sessions.fork({ sessionId: session.sessionId, name: input || undefined });
      await recordSessionBoundary(fork.sessionId, snapshotProvider(sessionProviderSnapshot));
      return switchSession(fork.sessionId, false, { skipTransferCheck: true });
    }
    case 'rewind': {
      const activeSession = session;
      const epoch = sessionEpoch;
      const { points, unavailableReason } = await rpc.history.listRewindPoints();
      if (!points.length) return ui.text(unavailableReason || 'Nothing to rewind.');
      if (!input) return screen.choose('Rewind conversation', points.map(p => ({
        label: p.userMessage, detail: p.timestamp, value: `/rewind ${p.eventId}`,
      })));
      const point = points.find(p => p.eventId === input);
      if (!point) throw new Error('Choose a turn from /rewind.');
      if (!await ui.confirm(`Remove this turn and later messages? Files will not change.\n${point.userMessage}`)) return;
      if (session !== activeSession || sessionEpoch !== epoch) return;
      const result = await rpc.history.rewind({ eventId: input, mode: 'conversation' });
      if (result.error) throw new Error(result.error);
      if (session !== activeSession || sessionEpoch !== epoch) return;
      await restoreTimeline();
      if (session !== activeSession || sessionEpoch !== epoch) return;
      sessionHasTurns = screen.entries.some(e => e.kind === 'user' || e.kind === 'agent');
      return ui.text(result.outcome);
    }
    case 'agent':
    case 'subagents': {
      if (input) return ui.text(`Agent: ${(await rpc.agent.select({ name: input })).agent.displayName}`);
      const { agents } = await rpc.agent.list();
      const items = agents.filter(a => a.userInvocable !== false)
        .map(a => ({ label: a.displayName, detail: a.description, value: `/agent ${a.name}` }));
      return items.length ? screen.choose('Agents', items) : ui.text('No selectable agents.');
    }
    case 'tasks': {
      const { all } = await listAllTasks(session);
      if (!all.length) return ui.text('No running background tasks or systemd user timers.');
      return screen.choose('Tasks & timers', all.map(t => ({
        label: `[${t.status}] ${t.description}`,
        detail: t.kind === 'timer' ? 'Enter to run now · /tasks stop <unit>' : 'SDK task',
        value: t.kind === 'timer' ? `/tasks run ${t.id}` : '/tasks',
      })));
    }
    case 'instructions':
      return ui.text((await rpc.instructions.getSources()).sources.map(s => s.sourcePath).join('\n') || 'No instruction files.');
    case 'lsp':
      return ui.text((await rpc.lsp.list({})).configs.map(s => s.id).join('\n') || 'No language servers.');
    case 'user': {
      const auth = await client.getAuthStatus();
      return ui.text(`${auth.login || auth.authType} · ${auth.host || 'github.com'}`);
    }
    case 'logout':
      if (await ui.confirm('Sign out of the current Copilot account?')) {
        await rpc.account.logout();
        await disconnect();
        ui.text('Copilot account signed out. Separate GitHub CLI credentials are unchanged.');
      }
      return;
    case 'ask':
      if (!input) return screen.setDraft('/ask ');
      return `Answer this question without modifying files: ${input}`;
    default:
      return invoke(session, command, screen, ui);
  }
}

async function handle(input, signal) {
  const slash = parseSlash(input, screen.actions);
  const interact = input.match(/^(?:\/interact|交互预览|互动预览|interactive preview)(?:\s+(.+))?$/i);
  if (interact) {
    if (interact[1]) await screen.canvas.show(interact[1]);
    if (!screen.canvas.content?.html) return ui.text('Preview a local HTML document first, then press F4.');
    return screen.canvas.interact();
  }
  if (/^(打开预览|打开画布|open canvas|show preview)$/i.test(input)) return screen.canvas.show();
  if (/^(关闭预览|关闭画布|close canvas|hide preview)$/i.test(input)) return screen.canvas.close();
  if (/^(查看最近文件|浏览文件|show recent files|\/files)$/i.test(input)) {
    return screen.showFiles(true);
  }
  const preview = input.match(/^(?:预览(?:文件)?|preview)\s+(.+)$/i);
  if (preview) return screen.canvas.show(preview[1]);
  if (slash) {
    const { name, input: arg } = slash;
    if (name === 'canvas' || name === 'preview') {
      if (arg === 'close' || (!arg && screen.canvas.visible && name === 'canvas')) return screen.canvas.close();
      return screen.canvas.show(arg === 'live' ? '' : arg);
    }
    if (name === 'help') {
      if (!arg) return chooseActions();
      const item = screen.actions.find(a => a.label === `/${arg.replace(/^\//, '')}`);
      return ui.text(item ? `${item.label} · ${item.type}\n${item.summary}` : 'Command not found.');
    }
    if (name === 'history') return screen.showHistory();
    if (name === 'search') {
      const items = screen.entries.slice(0, -1).filter(e => ['user', 'agent', 'local'].includes(e.kind))
        .map(e => ({ label: e.text, detail: e.time, value: e.text, insert: true })).reverse();
      screen.choose('Search transcript', items);
      screen.setDraft(arg);
      return;
    }
    if (name === 'copy') return copyReply();
    if (name === 'feedback') return ui.text('Report AgentOS issues privately: https://github.com/arechen_microsoft/agentos/issues/new');
    if (name === 'terminal-setup') return ui.text('Alt+Enter or Ctrl+J inserts a newline. Bracketed paste is enabled.');
    if (name === 'version') {
      ui.text(`AgentOS ${screen.version}`);
      return execute(['/usr/local/bin/copilot', '--version'], ui, signal);
    }
    if (name === 'theme') {
      if (!arg) return screen.choose('Theme', ['ocean', 'amber', 'mono'].map(label => ({ label, value: `/theme ${label}` })));
      if (!['ocean', 'amber', 'mono'].includes(arg)) throw new Error('Choose a theme from /theme.');
      await updatePrefs({ theme: arg });
      return ui.text(`Theme: ${arg}`);
    }
    if (name === 'permission') {
      const descriptions = {
        safe: 'Ask before every tool or shell action (inside sandbox)',
        balanced: 'Auto-approve safe workspace actions; confirm destructive/external ones',
        yolo: 'Auto-approve ordinary actions inside sandbox',
      };
      if (!arg) {
        return screen.choose('Permission mode', PERMISSIONS.map(mode => ({
          label: mode, detail: `${mode === prefs.permission ? 'Current · ' : ''}${descriptions[mode]}`, value: `/permission ${mode}`,
        })));
      }
      if (!PERMISSIONS.includes(arg)) throw new Error(`Choose one of: ${PERMISSIONS.join(', ')}`);
      await updatePrefs({ permission: arg }, true);
      return ui.text(`Permission mode: ${PERMISSION_LABELS[arg]}  ·  Saved for future sessions.`);
    }
    if (name === 'harness') {
      const descriptions = {
        freehand: 'Minimal ~180-word prompt + bash/ask_user/skill (best for frontier models)',
        standard: 'Full Copilot coding-agent system prompt and built-in tools',
      };
      if (!arg) {
        return screen.choose('Agent harness', HARNESSES.map(mode => ({
          label: mode, detail: `${mode === prefs.harness ? 'Current · ' : ''}${descriptions[mode]}`, value: `/harness ${mode}`,
        })));
      }
      if (!HARNESSES.includes(arg)) throw new Error(`Choose one of: ${HARNESSES.join(', ')}`);
      await updatePrefs({ harness: arg }, true);
      return ui.text(`Harness: ${arg}  ·  Saved for future sessions.`);
    }
    if (name === 'effort') {
      if (!arg) {
        return screen.choose('Reasoning effort', EFFORTS.map(level => ({
          label: level, detail: level === prefs.effort ? 'Current' : 'Model reasoning depth', value: `/effort ${level}`,
        })));
      }
      if (!EFFORTS.includes(arg)) throw new Error(`Choose one of: ${EFFORTS.join(', ')}`);
      await updatePrefs({ effort: arg }, true);
      return ui.text(`Reasoning effort: ${arg}  ·  Saved for future sessions.`);
    }
    if (['model', 'models'].includes(name) && prefs.provider.mode !== 'cloud') {
      if (!arg) return modelControl({ action: 'list' }, signal);
      return modelControl({ action: 'set', name: arg }, signal);
    }
    if (name === 'provider') {
      const [sub = '', ...rest] = arg.trim().split(/\s+/);
      const value = rest.join(' ').trim();
      if (!sub || sub === 'list') {
        return screen.choose('Model provider', [
          { label: 'show', detail: 'Show current provider config', value: '/provider show' },
          ...PROVIDER_MODES.map(mode => ({
            label: mode,
            detail: `${mode === prefs.provider.mode ? 'Current · ' : ''}${mode === 'local' ? 'Use local CPU/GPU model endpoint' : mode === 'cloud' ? 'Use GitHub Copilot cloud models' : 'Use custom OpenAI-compatible endpoint'}`,
            value: `/provider ${mode}`,
          })),
          { label: 'endpoint', detail: 'Set endpoint: /provider endpoint <url>', value: '/provider endpoint ', insert: true },
          { label: 'model', detail: 'Set model id: /provider model <id>', value: '/provider model ', insert: true },
          { label: 'type', detail: `Set provider type (${PROVIDER_TYPES.join(', ')})`, value: '/provider type ', insert: true },
          { label: 'key', detail: 'Set API key: /provider key <secret>', value: '/provider key ', insert: true },
        ]);
      }
      if (sub === 'show') {
        const cloud = prefs.provider.mode === 'cloud';
        return ui.text([
          `Mode: ${prefs.provider.mode}`,
          ...(cloud
            ? [
              'Endpoint: GitHub Copilot cloud (CAPI)',
              `Model: ${screen.model}`,
            ]
            : [
              `Type: ${prefs.provider.type}`,
              `Endpoint: ${prefs.provider.baseUrl}`,
              `Model: ${prefs.provider.model}`,
              `API key: ${maskApiKey(prefs.provider.apiKey)}`,
              `Selection id: ${providerSelectionId(prefs.provider)}`,
            ]),
        ].join('\n'));
      }
      if (['install', 'start', 'stop', 'status', 'pull', 'models', 'rm', 'remove'].includes(sub)) {
        return handleLocalOllama(sub, value, signal);
      }
      let next = prefs.provider;
      let clearedApiKey = false;
      if (PROVIDER_MODES.includes(sub)) {
        next = switchProviderMode(prefs.provider, sub);
        if (sub === prefs.provider.mode) {
          const hint = await localProviderHint(next, signal);
          return ui.text(next.mode === 'cloud'
            ? `Provider already set to cloud  ·  Model: ${screen.model}`
            : `Provider already set to ${next.mode}  ·  ${next.type}  ·  ${next.baseUrl}\nModel: ${next.model}${hint}`);
        }
      } else if (sub === 'endpoint' || sub === 'url') {
        const hadKey = Boolean(prefs.provider.apiKey);
        next = updateProviderProfile(prefs.provider, { baseUrl: parseProviderBaseUrl(value) });
        clearedApiKey = hadKey && !next.apiKey;
      } else if (sub === 'model') {
        next = updateProviderProfile(prefs.provider, { model: parseProviderModel(value) });
      } else if (sub === 'type') {
        if (!value || !PROVIDER_TYPES.includes(value)) {
          throw new Error(`Usage: /provider type <${PROVIDER_TYPES.join('|')}>`);
        }
        next = updateProviderProfile(prefs.provider, { type: value });
      } else if (sub === 'key') {
        if (!value) throw new Error('Usage: /provider key <secret|clear>');
        next = updateProviderProfile(prefs.provider, {
          apiKey: /^(?:clear|none|unset)$/i.test(value) ? '' : value,
        });
      } else {
        throw new Error('Usage: /provider [show|local|cloud|custom|endpoint <url>|model <id>|type <name>|key <secret|clear>]');
      }
      if (!await reconnectProvider(next, signal)) {
        return ui.text('Provider switched to cloud. Sign-in cancelled.');
      }
      const keyNotice = clearedApiKey ? '\nAPI key cleared because the endpoint changed; set a new key with /provider key <secret>.' : '';
      const localHint = await localProviderHint(next, signal);
      return ui.text(next.mode === 'cloud'
        ? `Provider: cloud  ·  GitHub Copilot CAPI\nModel: ${screen.model}`
        : `Provider: ${next.mode}  ·  ${next.type}  ·  ${next.baseUrl}\nModel: ${next.model}${keyNotice}${localHint}`);
    }
    if (name === 'local') {
      const [sub = '', ...rest] = arg.trim().split(/\s+/);
      return handleLocalOllama(sub.toLowerCase(), rest.join(' ').trim(), signal);
    }
    if (name === 'undo') {
      const list = await checkpoints.list(20);
      if (!list.length) return ui.text('No workspace checkpoints yet. Checkpoints are created automatically before each turn.');
      if (!arg) {
        return screen.choose('Restore workspace checkpoint', list.map(cp => ({
          label: `${cp.shortId}  ${cp.label}`, detail: cp.time.toLocaleString(), value: `/undo ${cp.shortId}`,
        })));
      }
      const match = list.find(cp => cp.id.startsWith(arg) || cp.shortId === arg);
      if (!match) throw new Error(`Checkpoint not found: ${arg}`);
      const plan = await checkpoints.previewRestore(match.id);
      if (!plan.total) return ui.text(`Workspace already matches checkpoint ${match.shortId}.`);
      const summary = [
        plan.modified.length && `Revert: ${plan.modified.slice(0, 8).join(', ')}`,
        plan.restore.length && `Restore deleted: ${plan.restore.slice(0, 8).join(', ')}`,
        plan.remove.length && `Remove created: ${plan.remove.slice(0, 8).join(', ')}`,
      ].filter(Boolean).join('\n');
      if (!await ui.confirm(`Restore workspace to ${match.shortId} (${match.label})?\n${summary}`)) return;
      await checkpoints.restore(match.id);
      return ui.text(`Restored workspace to ${match.shortId} (${plan.total} file change${plan.total === 1 ? '' : 's'} reverted).`);
    }
    if (name === 'memory') {
      const [sub = '', ...rest] = arg.trim().split(/\s+/);
      const value = rest.join(' ').trim();
      const memPath = memoryFile(prefs.provider);
      if (!sub || sub === 'list') {
        const entries = await loadEntries(memPath);
        if (!entries.length) return ui.text('No saved memories yet. Use /memory add <fact> to store a preference.');
        return ui.text(entries.map((item, i) => `${i + 1}. ${item}`).join('\n'));
      }
      if (sub === 'canvas') {
        const entries = await loadEntries(memPath);
        screen.canvas.showVirtual('memory.md', entries.length ? entries.map((e, i) => `${i + 1}. ${e}`).join('\n') : 'No memories saved.', '.md');
        return;
      }
      if (sub === 'add') {
        const res = await addMemory(value, memPath);
        if (session) await (hasConversation() ? switchSession(session.sessionId, true, { skipTransferCheck: true }) : switchSession(false, true));
        return ui.text(res.added ? `Remembered (${res.entries.length} total).` : 'Already in memory.');
      }
      if (sub === 'search') {
        const hits = await searchMemory(value, memPath);
        return ui.text(hits.length ? hits.map(h => `${h.index}. ${h.text}`).join('\n') : 'No matching memories.');
      }
      if (sub === 'forget') {
        const res = await forgetMemory(value, memPath);
        if (session) await (hasConversation() ? switchSession(session.sessionId, true, { skipTransferCheck: true }) : switchSession(false, true));
        return ui.text(`Removed ${res.removed.length} memory item(s). ${res.remaining} remaining.`);
      }
      if (sub === 'clear') {
        if (!await ui.confirm('Clear all saved AgentOS memories for this provider?')) return;
        await clearMemory(memPath);
        if (session) await (hasConversation() ? switchSession(session.sessionId, true, { skipTransferCheck: true }) : switchSession(false, true));
        return ui.text('All AgentOS memories cleared for this provider.');
      }
      throw new Error('Usage: /memory [list|canvas|add <fact>|search <query>|forget <#|query>|clear]');
    }
    if (name === 'update') {
      const [sub = '', targetTag = ''] = arg.trim().split(/\s+/);
      const cmd = sub.toLowerCase();
      if (cmd === 'rollback') return ui.text(await rollbackOverlay());
      if (cmd === 'apply') {
        ui.status(`Downloading and verifying ${targetTag || 'latest'} runtime overlay`);
        const res = await applyUpdate({ tag: targetTag });
        return ui.text(`Installed ${res.tagName} (${res.name})\nCopilot SDK: ${res.sdkVersion || 'unknown'}\nSHA-256: ${res.sha256.slice(0, 16)}…\nRestart AgentOS to run the updated runtime. Use /update rollback to revert.`);
      }
      if (cmd && cmd !== 'check') throw new Error('Usage: /update [check|apply [tag]|rollback]');
      const selected = await selectedVersion();
      const bundled = await bundledVersion();
      const nextRuntime = selected === 'bundled' ? `${bundled} (bundled)` : selected;
      const runningLine = selected === 'bundled' && screen.version === bundled
        ? `Current runtime: ${nextRuntime}`
        : `Running runtime: ${screen.version}\nSelected for next restart: ${nextRuntime}`;
      ui.status('Checking latest AgentOS release');
      const [latest, sdk] = await Promise.all([checkRelease(), checkSdkVersion()]);
      const hasTui = latest.assets.some(a => a.name === TUI_ASSET);
      return ui.text([
        runningLine,
        `Latest release: ${latest.tagName} (${latest.name})`,
        `Copilot SDK: ${sdk.current || 'unknown'} (latest on npm: ${sdk.latest || 'unavailable'})`,
        'SDK updates are included with tested AgentOS releases.',
        latest.url,
        hasTui
          ? 'Run /update apply to install the verified TUI overlay, or /update rollback to revert.'
          : 'This release has no lightweight TUI tarball; install the .wsl package or use /update rollback.',
      ].join('\n'));
    }
    if (name === 'tasks' && arg) {
      const [sub, unit] = arg.trim().split(/\s+/);
      if (sub === 'stop' && unit) { await stopUserTimer(unit); return ui.text(`Stopped timer: ${unit}`); }
      if (sub === 'run' && unit) { await runUserTimerNow(unit); return ui.text(`Started service for timer: ${unit}`); }
      throw new Error('Usage: /tasks [run <unit.timer>|stop <unit.timer>]');
    }
    if (['settings', 'config', 'footer', 'statusline'].includes(name)) {
      if (!arg) return screen.choose('Session settings', screen.actions.filter(a =>
        ['provider', 'local', 'model', 'effort', 'harness', 'permission', 'undo', 'memory', 'theme', 'sandbox', 'user', 'context', 'usage', 'update'].includes(a.name)));
      if (/^(?:provider|local|model)(?:\s|$)/.test(arg)) return handle(`/${arg}`, signal);
      throw new Error('Open /settings to see supported options.');
    }
    if (['skills', 'skill'].includes(name) && !arg) {
      await discovery;
      if (session) await refreshCommands(session, screen);
      return chooseActions(true);
    }
    if (name === 'diff') {
      if (arg && arg !== 'canvas') throw new Error('Use /diff or /diff canvas.');
      const { stdout } = await exec('/usr/bin/git', ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv'], { signal, maxBuffer: 4 * 1024 * 1024 });
      if (!stdout.trim()) return ui.text('No unstaged changes.');
      if (arg === 'canvas' || (screen.canvas.visible && stdout.split('\n').length > 35)) {
        screen.canvas.showVirtual('git diff', stdout, '.diff');
        return ui.activity('Opened git diff in Canvas.');
      }
      return screen.add('agent', `\`\`\`diff\n${stdout.trimEnd()}\n\`\`\``);
    }
    if (name === 'pr') {
      if (arg) throw new Error('Use /pr without arguments, or describe the task.');
      return execute(['/usr/local/bin/gh', 'pr', 'status'], ui, signal);
    }
    if (['doctor', 'diagnose'].includes(name)) input = 'check my environment';
    if (name === 'workspace') input = 'open workspace';
    if (name === 'github') input = 'connect github';
    if (name === 'login') input = 'sign in';
    if (['new', 'clear'].includes(name) && arg) throw new Error('Use /new without arguments to start a conversation.');
  }
  const ollamaCmd = parseOllamaCommand(input);
  if (ollamaCmd) {
    return handleLocalOllama(ollamaCmd.action, ollamaCmd.model || '', signal);
  }
  const command = localCommand(input);
  if (command) {
    ui.status(`Running ${command[0].split('/').pop()}`);
    return execute(command, ui, signal);
  }
  if (/^(?:gh auth login|连接\s*github|登录\s*github|connect github)$/i.test(input)) {
    return connectGitHub(ui, signal);
  }
  if (/^(打开工作区|open workspace)$/i.test(input)) {
    const distro = process.env.WSL_DISTRO_NAME;
    if (!distro) throw new Error('Windows Explorer requires WSL.');
    const target = process.cwd().replaceAll('/', '\\');
    return execute(['/mnt/c/Windows/explorer.exe', `\\\\wsl.localhost\\${distro}${target}`], ui, signal);
  }
  const intent = input === '/model' ? { action: 'list' } : modelIntent(input);
  if (intent?.action === 'show') {
    return ui.text(`Default model: ${screen.model}${screen.lastUsed ? `  ·  Last reply: ${screen.lastUsed}` : ''}`);
  }
  ui.status('Preparing session');
  const failure = await warming;
  if (failure) {
    warming = undefined;
    await disconnect();
    ui.activity(`Startup failed: ${failure.message}. Reconnecting…`);
  }
  signal.throwIfAborted();
  const signIn = /^(sign in|登录|重新登录)$/i.test(input);
  if (signIn && prefs.provider.mode !== 'cloud') {
    return ui.text('Cloud sign-in is disabled in local/custom provider mode. Run /provider cloud first.');
  }
  if ((!session || signIn) && !await connect(signIn, signal)) return ui.text('Sign-in cancelled. Local checks still work.');
  if (signIn) { await attach(); return ui.text('Signed in.'); }
  if (intent) return modelControl(intent, signal);
  if (/^(resume last session|继续上次会话|继续上次的工作)$/i.test(input)) return switchSession(true);
  if (/^(new conversation|新对话|开始新对话|\/new|\/clear)$/i.test(input)) return switchSession(false);
  if (!session) await attach();
  signal.throwIfAborted();
  let prompt = input;
  if (slash) {
    const current = parseSlash(input, screen.actions) ?? slash;
    if (current.name === 'skill') current.name = 'skills';
    prompt = await sessionCommand(current);
    if (!prompt) return;
  }
  await checkpoints.snapshot(typeof prompt === 'string' ? prompt : prompt.displayPrompt || 'Before turn').catch(() => {});
  runningTurn = true;
  const activeSession = session;
  const epoch = sessionEpoch;
  const providerSnapshot = snapshotProvider(sessionProviderSnapshot);
  const turnRevision = sessionConversationRevision;
  try {
    screen.lastUsed = await turn(activeSession, prompt, ui);
    if (session === activeSession && sessionEpoch === epoch) {
      if (sessionHasTurns) {
        await rememberActiveSession(activeSession, epoch, providerSnapshot);
      } else {
        const revision = sessionConversationRevision;
        const turns = await reconcileConversationState(activeSession);
        if (session === activeSession && sessionEpoch === epoch && turns !== undefined
          && (turns || sessionConversationRevision === revision)) {
          sessionHasTurns = turns;
          if (turns) await rememberActiveSession(activeSession, epoch, providerSnapshot);
        }
      }
    }
  } catch (error) {
    const turns = await reconcileConversationState(activeSession);
    if (session === activeSession && sessionEpoch === epoch && turns !== undefined
      && (turns || sessionConversationRevision === turnRevision)) {
      sessionHasTurns = turns;
      if (turns) await rememberActiveSession(activeSession, epoch, providerSnapshot);
    }
    throw error;
  } finally {
    runningTurn = false;
  }
  if (!signal.aborted) {
    const latency = firstReply ? `first text ${firstReply}s  ·  ` : '';
    ui.activity(`${screen.lastUsed || screen.model}  ·  ${latency}total ${elapsed()}s`);
  }
}

function cancel() {
  controller?.abort();
  if (runningTurn) session.abort().catch(error => screen.add('error', error.message));
}

screen.start(cancel);
process.on('SIGTERM', () => screen.close());
process.on('SIGHUP', () => screen.close());
let warming = warmup().catch(error => error);
const discovery = installedCatalog().then(installed => {
  screen.installed = installed;
  screen.actions = catalog(installed, screen.runtime, screen.skills);
  screen.schedule();
}).catch(error => screen.add('error', `Command catalog: ${error.message}`));
try {
  while (!screen.closed) {
    const input = await screen.read();
    if (screen.closed || /^(exit|quit|退出|关闭会话|\/exit|\/quit)$/i.test(input)) break;
    controller = new AbortController();
    firstReply = stream = undefined;
    screen.begin(redactProviderInput(input));
    try {
      await handle(input, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) screen.add('error', error.message);
    } finally {
      if (controller.signal.aborted) ui.text('Stopped.');
      controller = undefined;
      screen.end();
    }
  }
} finally {
  screen.closed = true;
  screen.restore();
  await disconnect();
}
