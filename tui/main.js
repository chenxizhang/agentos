import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { createClient, openSession, rememberSession, turn } from './agent.js';
import { connectGitHub, execute, localCommand, login } from './local.js';
import { defaultModel, modelIntent, selectModel } from './models.js';

const rl = createInterface({ input: stdin, output: stdout, terminal: true });
const paint = (code, value) => `\x1b[${code}m${value}\x1b[0m`;
const accent = value => paint('1;36', value);
const muted = value => paint('90', value);
const clean = value => stripVTControlCharacters(String(value))
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
const write = value => stdout.write(value);
const rule = () => muted('─'.repeat(Math.min(76, (stdout.columns || 80) - 1)));
let client, session, controller, activeQuestion;
let model = await defaultModel();
let lastUsed, started, timer, catalog, firstReply;
let runningTurn = false;
let asking = false;
let closed = false;
let streaming = false;
let statusVisible = false;
let pending = Promise.resolve();

function finishLine() {
  clearInterval(timer);
  if (statusVisible) write('\r\x1b[2K');
  if (streaming) write('\n');
  statusVisible = streaming = false;
}

const elapsed = () => ((performance.now() - started) / 1000).toFixed(1);
const ui = {
  text(message) {
    finishLine();
    write(`${clean(message)}\n`);
  },
  status(activity) {
    if (asking) return;
    finishLine();
    const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    let frame = 0;
    const render = () => {
      const label = clean(activity).replace(/\s+/g, ' ').slice(0, Math.max(1, (stdout.columns || 80) - 23));
      write(`\r\x1b[2K${accent(frames[frame++ % frames.length])}  ${label}  ${muted(`${elapsed()}s`)}`);
    };
    render();
    timer = setInterval(render, 150);
    statusVisible = true;
  },
  activity(message) {
    finishLine();
    write(`  ${muted(clean(message))}\n`);
  },
  delta(fragment) {
    firstReply ??= elapsed();
    if (!streaming) {
      finishLine();
      write(accent('◆  '));
      streaming = true;
    }
    write(clean(fragment));
  },
  ask(label) {
    const signal = controller.signal;
    const next = pending.then(async () => {
      signal.throwIfAborted();
      ui.text(label);
      asking = true;
      try {
        return (await rl.question(accent('  › '), { signal })).trim();
      } finally {
        asking = false;
        if (!signal.aborted) ui.status('Working');
      }
    });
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
  session = client = lastUsed = catalog = undefined;
  if (previous) await previous.stop();
}

// Start while the user types, without sending a prompt or replacing the resume pointer.
async function warmup() {
  const current = createClient();
  client = current;
  await current.start();
  if ((await current.getAuthStatus()).isAuthenticated && client === current && !closed) {
    // The SDK caches the catalog. Never delay a turn or prompt for login to fill it.
    catalog = current.listModels().then(() => undefined, error => error);
    const ready = await openSession(current, ui, false, model);
    if (client === current && !closed) session = ready;
  }
}

async function connect(force, signal) {
  ui.status('Connecting to GitHub');
  if (!client) {
    client = createClient();
    await client.start();
  }
  if (force || !(await client.getAuthStatus()).isAuthenticated) {
    await disconnect();
    if (!await login(ui, signal)) return false;
    client = createClient();
    await client.start();
    if (!(await client.getAuthStatus()).isAuthenticated) throw new Error('Please sign in again.');
  }
  return true;
}

async function handle(input, signal) {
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
    return execute(['/mnt/c/Windows/explorer.exe', `\\\\wsl.localhost\\${distro}\\home\\agent\\workspace`], ui, signal);
  }
  const intent = modelIntent(input);
  if (intent?.action === 'show') {
    return ui.text(`Default model: ${model}${lastUsed ? `  ·  Last reply: ${lastUsed}` : ''}`);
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
  if ((!session || signIn) && !await connect(signIn, signal)) {
    return ui.text('Sign-in cancelled. Local checks still work.');
  }
  if (signIn) return ui.text('Signed in.');
  if (intent) {
    ui.status('Checking available models');
    if (catalog) {
      const error = await catalog;
      catalog = undefined;
      if (error) ui.activity(`Model discovery failed: ${error.message}. Retrying…`);
    }
    signal.throwIfAborted();
    if (intent.action === 'list') {
      const models = await client.listModels();
      return ui.text(['auto', ...models.filter(item => item.policy?.state !== 'disabled')
        .map(item => item.id)].join('\n'));
    }
    model = await selectModel(client, session, intent.name);
    return ui.text(`Default model: ${model}  ·  Saved for future sessions.`);
  }
  const resume = /^(resume last session|继续上次会话|继续上次的工作)$/i.test(input);
  const fresh = /^(new conversation|新对话|开始新对话)$/i.test(input);
  if (fresh || resume) {
    await session?.disconnect();
    session = lastUsed = undefined;
  }
  signal.throwIfAborted();
  session ??= await openSession(client, ui, resume, model);
  if (resume || fresh) return ui.text(resume ? 'Session resumed.' : 'New conversation ready.');
  signal.throwIfAborted();
  await rememberSession(session);
  runningTurn = true;
  try {
    lastUsed = await turn(session, input, ui);
  } finally {
    runningTurn = false;
  }
  if (!signal.aborted) {
    const latency = firstReply ? `first text ${firstReply}s  ·  ` : '';
    ui.activity(`${lastUsed || model}  ·  ${latency}total ${elapsed()}s`);
  }
}

function cancel() {
  controller?.abort();
  activeQuestion?.abort();
  if (runningTurn) session.abort().catch(error => ui.text(error.message));
}
rl.on('SIGINT', cancel);
rl.on('close', () => { closed = true; cancel(); });
process.on('SIGTERM', () => rl.close());
process.on('SIGHUP', () => rl.close());

write(`\n${accent('  ◆  AgentOS')}   ${muted(`~/workspace  ·  ${model}  ·  Sandbox`)}\n`);
write(`  What would you like to do?\n${muted('  Describe a task or type a Linux command.  Ctrl+C stop  ·  Ctrl+D exit')}\n`);
let warming = warmup().catch(error => error);
try {
  while (!closed) {
    finishLine();
    write(`${rule()}\n`);
    activeQuestion = new AbortController();
    let input;
    try {
      input = (await rl.question(accent('  ❯ '), { signal: activeQuestion.signal })).trim();
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
      continue;
    } finally {
      activeQuestion = undefined;
    }
    if (!input) continue;
    if (/^(exit|quit|退出|关闭会话)$/i.test(input)) break;
    controller = new AbortController();
    started = performance.now();
    firstReply = undefined;
    ui.status('Working');
    try {
      await handle(input, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        ui.text(`AgentOS: ${error.message}`);
        if (!session) await disconnect();
      }
    } finally {
      if (controller.signal.aborted) ui.text('Stopped.');
      controller = undefined;
    }
  }
} finally {
  finishLine();
  rl.close();
  await disconnect();
}
