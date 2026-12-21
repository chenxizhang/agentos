import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { createClient, openSession, turn } from './agent.js';
import { execute, localCommand, login } from './local.js';

const rl = createInterface({ input: stdin, output: stdout, terminal: true });
const paint = (code, value) => `\x1b[${code}m${value}\x1b[0m`;
const accent = value => paint('1;36', value);
const muted = value => paint('90', value);
const clean = value => stripVTControlCharacters(String(value))
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
const write = value => stdout.write(value);
const rule = () => muted('─'.repeat(Math.min(76, (stdout.columns || 80) - 1)));
let client, session, controller, activeQuestion;
let closed = false;
let streaming = false;
let statusVisible = false;
let pending = Promise.resolve();

function finishLine() {
  if (statusVisible) write('\r\x1b[2K');
  if (streaming) write('\n');
  statusVisible = streaming = false;
}

const ui = {
  text(message) {
    finishLine();
    write(`${clean(message)}\n`);
  },
  status(activity) {
    finishLine();
    write(muted(`  ◇  ${clean(activity).slice(0, Math.max(1, (stdout.columns || 80) - 10))} …`));
    statusVisible = true;
  },
  delta(fragment) {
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
      const answer = await rl.question(accent('  › '), { signal });
      ui.status('Working');
      return answer.trim();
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
  session = client = undefined;
  if (previous) await previous.stop();
}

async function connect(force, signal) {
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
  if (command) return execute(command, ui, signal);
  if (/^(打开工作区|open workspace)$/i.test(input)) {
    const distro = process.env.WSL_DISTRO_NAME;
    if (!distro) throw new Error('Windows Explorer requires WSL.');
    return execute(['/mnt/c/Windows/explorer.exe', `\\\\wsl.localhost\\${distro}\\home\\agent\\workspace`], ui, signal);
  }
  const signIn = /^(sign in|登录|重新登录)$/i.test(input);
  if ((!session || signIn) && !await connect(signIn, signal)) {
    return ui.text('Sign-in cancelled. Local checks still work.');
  }
  if (signIn) return ui.text('Signed in.');
  const resume = /^(resume last session|继续上次会话|继续上次的工作)$/i.test(input);
  const fresh = /^(new conversation|新对话|开始新对话)$/i.test(input);
  if (fresh || resume) {
    await session?.disconnect();
    session = undefined;
  }
  signal.throwIfAborted();
  session ??= await openSession(client, ui, resume);
  if (resume || fresh) return ui.text(resume ? 'Session resumed.' : 'New conversation ready.');
  signal.throwIfAborted();
  await turn(session, input, ui);
}

function cancel() {
  controller?.abort();
  activeQuestion?.abort();
  if (session && controller) session.abort().catch(error => ui.text(error.message));
}
rl.on('SIGINT', cancel);
rl.on('close', () => { closed = true; cancel(); });
process.on('SIGTERM', () => rl.close());
process.on('SIGHUP', () => rl.close());

write(`\n${accent('  ◆  AgentOS')}   ${muted('~/workspace  ·  Ubuntu on WSL')}\n`);
write(`  What would you like to do?\n${muted('  Describe a task or type a Linux command.  Ctrl+C stop  ·  Ctrl+D exit')}\n`);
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
