import { execFile, spawn } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';

const run = promisify(execFile);
const commands = new Map([
  ['pwd', ['/usr/bin/pwd']],
  ['whoami', ['/usr/bin/whoami']],
  ['date', ['/usr/bin/date']],
  ['uname -a', ['/usr/bin/uname', '-a']],
  ['uname -s', ['/usr/bin/uname', '-s']],
  ['df -h', ['/usr/bin/df', '-h', '.']],
  ['free -h', ['/usr/bin/free', '-h']],
  ['gh auth status', ['/usr/local/bin/gh', 'auth', 'status']],
  ['check my environment', ['/usr/lib/agentos/doctor']],
  ['检查环境', ['/usr/lib/agentos/doctor']],
  ['install browser', ['/usr/local/bin/agent-browser', 'install']],
  ['安装浏览器', ['/usr/local/bin/agent-browser', 'install']],
]);

// Only fixed, explicitly requested operations run outside the agent sandbox.
export function localCommand(input) {
  const text = input.replace(/[?？。]+$/, '').trim();
  if (/^(?:(?:请|帮我|请帮我)?(?:查看|看看|列出|显示|查询)?(?:一下)?我(?:的|有哪些)?(?:\s*github\s*)?私有仓库(?:都)?(?:有哪些|列表)?|(?:list|show)(?: me)? my private (?:github )?repos(?:itories)?|gh repo list --visibility private)$/i.test(text)) {
    return ['/usr/local/bin/gh', 'repo', 'list', '--visibility', 'private', '--limit', '1000',
      '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'];
  }
  if (/^(?:查看|检查)?(?:一下)?(?:磁盘空间|剩余空间|disk space)$/i.test(text)) return commands.get('df -h');
  if (/^(?:查看|检查)?(?:一下)?(?:内存使用情况|内存占用|memory usage)$/i.test(text)) return commands.get('free -h');
  if (/^ls(?: -[alh]{1,3})?$/.test(input)) return ['/usr/bin/ls', ...input.split(' ').slice(1)];
  if (/^(?:当前目录|我在哪个目录|where am i)[?？]?$/i.test(input)) return commands.get('pwd');
  if (/^(?:查看文件|列出文件|list files)$/i.test(input)) return ['/usr/bin/ls', '-la'];
  if (/^(?:检查|查看)\s*github\s*登录状态$/i.test(input)) return commands.get('gh auth status');
  return commands.get(input);
}

export async function execute(argv, ui, signal) {
  const [file, ...args] = argv;
  const display = text => file === '/usr/local/bin/gh' && args[0] === 'auth'
    ? text.replace(/^.*(?:token|令牌).*$/gim, '').trimEnd() : text.trimEnd();
  try {
    const { stdout, stderr } = await run(file, args, { signal, timeout: 300000 });
    if (args[0] === 'repo') {
      const names = stdout.trim().split('\n').filter(Boolean);
      ui.text(`Private repositories · ${names.length}${names.length === 1000 ? ' (limit reached)' : ''}`);
    }
    ui.text(display(stdout + stderr) || (args[0] === 'repo' ? 'No private repositories found.' : 'Done.'));
  } catch (error) {
    if (signal.aborted) throw error;
    if (file === '/mnt/c/Windows/explorer.exe' && error.code === 1 && !error.stderr) {
      ui.text(`Requested Explorer: ${args[0]}`);
      return;
    }

    throw new Error(display(`${error.stdout ?? ''}${error.stderr ?? ''}`) || error.message);
  }
}

export async function connectGitHub(ui, signal) {
  const gh = '/usr/local/bin/gh';
  try {
    await run(gh, ['auth', 'status', '--active', '--hostname', 'github.com'], { signal });
    ui.text('GitHub is already connected. No new sign-in needed.');
    return;
  } catch (error) {
    if (signal.aborted || error.code !== 1) throw error;
  }
  if (!await ui.confirm('Connect GitHub in Edge? GitHub CLI may store credentials in plain text if no keychain is available.')) return;
  ui.status('Waiting for GitHub');
  const child = spawn(gh, ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https'], {
    signal, env: { ...process.env, GH_BROWSER: '/usr/lib/agentos/edge', GH_PROMPT_DISABLED: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  let message = '';
  let shown = false;
  child.stderr.on('data', chunk => {
    message = (message + chunk).slice(-1024);
    const code = message.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i);
    if (code && !shown) {
      shown = true;
      ui.text(`Enter ${code[1]} only at https://github.com/login/device in Edge.`);
      ui.status('Waiting for GitHub');
    }
  });
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('GitHub authorization failed. Check Edge and your connection.')));
  });
  await execute(commands.get('gh auth status'), ui, signal);
}

// OAuth needs a terminal to ask for credential storage consent. Never attach
// its output to the user's terminal or pass the authorization URL to the model.
export async function login(ui, signal) {
  if (!await ui.confirm('Sign in to GitHub in Windows Edge?')) return false;
  ui.status('Waiting for Windows Edge authorization');
  const edge = '/usr/lib/agentos/edge';
  const child = spawn('/usr/bin/script', ['-qec', '/usr/local/bin/copilot login --web-flow', '/dev/null'], {
    env: { ...process.env, BROWSER: edge, GH_BROWSER: edge },
    stdio: ['pipe', 'pipe', 'ignore'], signal, timeout: 180000,
  });
  let buffer = '';
  let consent;
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve(code));
  });
  child.stdin.on('error', error => {
    if (error.code !== 'EPIPE') ui.text(error.message);
  });
  child.stdout.on('data', chunk => {
    buffer = (buffer + chunk).slice(-2048);
    if (!consent && /store token in plaintext/i.test(stripVTControlCharacters(buffer))) {
      consent = ui.confirm('No keychain available. Save the GitHub token in plain text inside this Linux account?')
        .then(ok => child.stdin.write(ok ? 'y\n' : 'n\n'), () => child.kill());
    }
  });
  if (await done !== 0) throw new Error('Sign-in did not complete. Check Edge or try again.');
  return true;
}
