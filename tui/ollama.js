import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parseProviderBaseUrl } from './prefs.js';
import { clean } from './render.js';

const exec = promisify(execFile);
export const OLLAMA_REPO = 'ollama/ollama';
export const OLLAMA_LINUX_ASSET = 'ollama-linux-amd64.tar.zst';
export const OLLAMA_CHECKSUMS_ASSET = 'sha256sum.txt';
const isValidProcessId = pid => Number.isSafeInteger(pid) && pid > 1;
const OLLAMA_RELEASE_API = `https://api.github.com/repos/${OLLAMA_REPO}/releases/latest`;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const OLLAMA_PROXY_ENV = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];
const MAX_OLLAMA_PROGRESS_LINE_BYTES = 16 * 1024;
const MAX_OLLAMA_ERROR_RESPONSE_BYTES = 4 * 1024;
const OLLAMA_DEVICE_ENV = [
  'CUDA_VISIBLE_DEVICES',
  'HIP_VISIBLE_DEVICES',
  'ROCR_VISIBLE_DEVICES',
  'GPU_DEVICE_ORDINAL',
  'ONEAPI_DEVICE_SELECTOR',
  'ZE_AFFINITY_MASK',
  'NVIDIA_VISIBLE_DEVICES',
];

export function defaultOllamaPaths(home = homedir()) {
  // Keep runtime, downloads, logs, and PID records inside ~/.config/agentos,
  // which is denied to sandboxed commands in tui/agent.js.
  const baseDir = join(home, '.config', 'agentos', 'ollama');
  return {
    baseDir,
    installDir: join(baseDir, 'runtime'),
    homeDir: join(baseDir, 'home'),
    binLink: join(home, '.local', 'bin', 'ollama'),
    stateDir: join(baseDir, 'state'),
    logFile: join(baseDir, 'server.log'),
  };
}

export function stateFileForEndpoint(paths, origin) {
  if (paths.stateFile) return paths.stateFile;
  const dir = paths.stateDir ?? join(paths.baseDir ?? dirname(paths.installDir), 'state');
  const hash = createHash('sha256').update(String(origin || 'default')).digest('hex').slice(0, 16);
  return join(dir, `server-${hash}.json`);
}

async function withRuntimeLock(paths, opts, action) {
  opts.signal?.throwIfAborted();
  const parent = dirname(resolve(paths.installDir));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== parent) {
    throw new Error('Ollama runtime lock directory must not contain symlinks.');
  }
  try {
    await access('/usr/bin/flock', constants.X_OK);
    await access('/usr/bin/cat', constants.X_OK);
  } catch {
    throw new Error('Ollama lifecycle management requires /usr/bin/flock (util-linux) and /usr/bin/cat (coreutils). Restore these system tools before retrying.');
  }
  const key = createHash('sha256').update(resolve(paths.installDir)).digest('hex').slice(0, 16);
  const lockFile = join(parent, `.runtime-${key}.lock`);
  const handle = await open(lockFile, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let keeper;
  const lost = new AbortController();
  let stderr = '';
  let released = false;
  let resolveClosed;
  const closedPromise = new Promise(resolveClose => { resolveClosed = resolveClose; });
  let setupError = null;
  let closeListenerInstalled = false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Ollama runtime lock must be a regular file with one link.');
    await handle.chmod(0o600);
    // --no-fork leaves just flock, then cat, holding the descriptor. The
    // parent's pipe closing (including on crash) makes cat exit and unlock.
    // Never unlink this file: all contenders must lock the same inode.
    keeper = (opts.lockSpawnFn ?? spawn)('/usr/bin/flock', ['--exclusive', '--no-fork', '/proc/self/fd/3', '/usr/bin/cat'], {
      stdio: ['pipe', 'pipe', 'pipe', handle.fd],
    });
    keeper.once('close', code => {
      if (!released) {
        const error = new Error(`Ollama runtime lock exited (${code}): ${clean(stderr).trim()}`);
        error.code = 'OLLAMA_LOCK_LOST';
        lost.abort(error);
      }
      resolveClosed();
    });
    closeListenerInstalled = true;
    keeper.once('error', error => lost.abort(error));
    keeper.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
    keeper.stdin.on('error', error => lost.abort(error));
  } catch (error) {
    setupError = error;
  }
  let closeError = null;
  try {
    await (opts.lockHandleCloseFn ?? (lockHandle => lockHandle.close()))(handle);
  } catch (error) {
    closeError = error;
  }
  if (setupError || closeError) {
    const errors = [setupError, closeError].filter(Boolean);
    if (keeper) {
      released = true;
      try { keeper.stdin.end(); } catch (error) { errors.push(error); }
      try { keeper.kill('SIGTERM'); } catch (error) { errors.push(error); }
      if (closeListenerInstalled) {
        try { await closedPromise; } catch (error) { errors.push(error); }
      }
    }
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, 'Ollama runtime lock setup failed and cleanup also reported errors.');
  }

  const signal = opts.signal ? AbortSignal.any([opts.signal, lost.signal]) : lost.signal;
  let acquired = false;
  const closed = closedPromise;
  const cancel = () => {
    if (acquired) return;
    keeper.stdin.destroy();
    keeper.kill('SIGTERM');
  };
  signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => lost.abort(new Error('Timed out acquiring the Ollama runtime lock.')), opts.lockTimeoutMs ?? 30000);
  try {
    signal.throwIfAborted();
    const token = `${randomUUID()}\n`;
    await new Promise((resolveReady, rejectReady) => {
      let received = '';
      const onAbort = () => { cleanup(); rejectReady(signal.reason); };
      const onData = chunk => {
        received += chunk.toString();
        if (received === token) { cleanup(); resolveReady(); }
      };
      const cleanup = () => {
        keeper.stdout.off('data', onData);
        signal.removeEventListener('abort', onAbort);
      };
      keeper.stdout.on('data', onData);
      signal.addEventListener('abort', onAbort, { once: true });
      keeper.stdin.write(token);
      if (signal.aborted) onAbort();
    });
    acquired = true;
    clearTimeout(timeout);
    signal.throwIfAborted();
    const result = await action({ ...opts, signal, isLockLost: () => lost.signal.aborted });
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timeout);
    released = true;
    signal.removeEventListener('abort', cancel);
    keeper.stdin.end();
    // Also release a contender which has not acquired the lock yet.
    keeper.kill('SIGTERM');
    await closed;
  }
}

export function parseOllamaModel(model) {
  if (typeof model !== 'string') throw new Error('Specify a model name, e.g. /local pull qwen3:1.7b');
  const value = model.trim();
  if (!value || value.length > 200 || !/^[A-Za-z0-9@][\w.@/:-]*$/.test(value)) {
    throw new Error('Invalid local model name. Start with a letter, digit, or "@", and use only letters, digits, ".", "_", "@", "/", ":", or "-".');
  }
  return value;
}

export function ollamaEndpointInfo(baseUrl = 'http://127.0.0.1:11434/v1') {
  const url = new URL(parseProviderBaseUrl(baseUrl));
  if (url.protocol !== 'http:') {
    throw new Error('Local Ollama management requires a loopback http:// endpoint (for example http://127.0.0.1:11434/v1).');
  }
  url.hostname = url.hostname.replace(/\.$/, '');
  if (url.pathname !== '/' && url.pathname !== '/v1') {
    throw new Error('Local Ollama management supports only the root or /v1 endpoint path.');
  }
  return {
    baseUrl: url.toString(),
    origin: url.origin,
    host: `${url.hostname}:${url.port || '80'}`,
  };
}

export function isLoopbackOllamaUrl(baseUrl) {
  try {
    ollamaEndpointInfo(baseUrl);
    return true;
  } catch {
    return false;
  }
}

export function parseOllamaChecksums(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?\.?\/?(.+)$/i);
    if (match) map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

export function validateOllamaReleaseUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Ollama asset URL: ${rawUrl}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`Refusing non-HTTPS or credential-bearing Ollama URL: ${rawUrl}`);
  }
  if (url.hostname.toLowerCase() !== 'github.com' || !url.pathname.startsWith(`/${OLLAMA_REPO}/releases/download/`)) {
    throw new Error(`Refusing unexpected Ollama asset URL: ${rawUrl}`);
  }
  return url.toString();
}

export async function fetchVerifiedHttps(initialUrl, opts = {}) {
  const { fetchFn = globalThis.fetch, headers = {}, signal, maxRedirects = 5 } = opts;
  let current = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = new URL(current);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !ALLOWED_DOWNLOAD_HOSTS.has(host)) {
      throw new Error(`Refusing disallowed download redirect target: ${parsed.origin}`);
    }
    const res = await fetchFn(current, { headers, redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects while downloading Ollama release.');
}

export function parseOllamaCommand(input) {
  if (typeof input !== 'string') return null;
  const text = input.replace(/[?？。]+$/, '').trim();
  if (!text) return null;
  if (/^(?:ollama\s+serve|start\s+ollama|启动\s*ollama|启动本地模型(?:服务)?)$/i.test(text)) {
    return { action: 'start' };
  }
  if (/^(?:stop\s+ollama|停止\s*ollama|停止本地模型(?:服务)?)$/i.test(text)) {
    return { action: 'stop' };
  }
  if (/^(?:install\s+ollama|安装\s*ollama|安装本地模型(?:引擎|服务)?)$/i.test(text)) {
    return { action: 'install' };
  }
  if (/^(?:ollama\s+status|local\s+status|本地模型状态|检查本地模型)$/i.test(text)) {
    return { action: 'status' };
  }
  if (/^(?:ollama\s+(?:list|ls)|local\s+models|查看本地模型|本地模型列表)$/i.test(text)) {
    return { action: 'models' };
  }
  const pull = text.match(/^ollama\s+pull\s+(\S+)$/i);
  if (pull) return { action: 'pull', model: parseOllamaModel(pull[1]) };
  const remove = text.match(/^ollama\s+(?:rm|remove)\s+(\S+)$/i);
  if (remove) return { action: 'rm', model: parseOllamaModel(remove[1]) };
  return null;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export async function findOllamaBinary(opts = {}) {
  const paths = opts.paths ?? defaultOllamaPaths();
  const runtimeCandidate = join(paths.installDir, 'bin', 'ollama');
  const candidates = [runtimeCandidate, ...(opts.candidates ?? ['/usr/local/bin/ollama', '/usr/bin/ollama'])];
  const baseDir = paths.baseDir ?? dirname(paths.installDir);
  const runtimeRoot = await realpath(paths.installDir).catch(() => null);
  const protectedRoot = await realpath(baseDir).catch(() => null);
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      const resolved = await realpath(candidate);
      const info = await lstat(resolved);
      if (!info.isFile()) continue;
      if (resolve(candidate) === resolve(runtimeCandidate)) {
        const baseInfo = await lstat(baseDir);
        if (
          baseInfo.isDirectory()
          && !baseInfo.isSymbolicLink()
          && runtimeRoot
          && protectedRoot
          && protectedRoot === resolve(baseDir)
          && isPathWithin(protectedRoot, runtimeRoot)
          && isPathWithin(runtimeRoot, resolved)
        ) return resolved;
        continue;
      }
      if (await isRootOwnedSystemPath(resolved)) return resolved;
    } catch {}
  }
  return null;
}

function isPathWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function isRootOwnedSystemPath(path) {
  let current = path;
  while (true) {
    const info = await lstat(current);
    if (info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
    if (current === '/') return true;
    current = dirname(current);
  }
}

export async function ollamaVersion(bin, execFn = exec, opts = {}) {
  if (!bin) return '';
  const paths = opts.paths ?? defaultOllamaPaths();
  const env = await ollamaChildEnvironment(paths, bin, '127.0.0.1:11434', { includeModels: false });
  try {
    const { stdout = '', stderr = '' } = await execFn(bin, ['--version'], {
      timeout: 5000,
      env,
    });
    const output = clean(`${stderr}\n${stdout}`);
    const clientVersion = output.match(/\bclient version(?:\s+is)?\s*[:=]?\s*(v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?)/i);
    if (clientVersion) return `ollama version ${clientVersion[1]}`;
    if (/\bclient version\b/i.test(output)) return '';

    const serverVersion = clean(stdout).match(/\bversion(?:\s+is)?\s*[:=]?\s*(v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?)/i);
    return serverVersion ? `ollama version ${serverVersion[1]}` : '';
  } catch {
    return '';
  }
}

async function ollamaChildEnvironment(paths, bin, host, { includeModels = true } = {}) {
  const baseDir = paths.baseDir ?? dirname(paths.installDir);
  const managedHomePath = paths.homeDir ?? join(baseDir, 'home');
  await mkdir(managedHomePath, { recursive: true, mode: 0o700 });
  const protectedBase = await realpath(baseDir).catch(() => null);
  if (!protectedBase || protectedBase !== resolve(baseDir)) {
    throw new Error('Ollama managed home must not depend on symlinked AgentOS data directories.');
  }
  const homeInfo = await lstat(managedHomePath);
  if (!homeInfo.isDirectory() || homeInfo.isSymbolicLink()) {
    throw new Error('Ollama managed home must be a regular directory inside the protected AgentOS data directory.');
  }
  await chmod(managedHomePath, 0o700);
  const managedHome = await realpath(managedHomePath);
  if (!isPathWithin(protectedBase, managedHome)) {
    throw new Error('Ollama managed home resolves outside the protected AgentOS data directory.');
  }
  const env = {
    HOME: managedHome,
    PATH: `${dirname(bin)}:/usr/local/bin:/usr/bin:/bin`,
    OLLAMA_HOST: host,
    LANG: 'C.UTF-8',
  };
  for (const name of OLLAMA_PROXY_ENV) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const name of OLLAMA_DEVICE_ENV) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  if (process.env.OLLAMA_NO_CLOUD !== undefined) env.OLLAMA_NO_CLOUD = process.env.OLLAMA_NO_CLOUD;

  const configuredModels = includeModels ? process.env.OLLAMA_MODELS : '';
  if (configuredModels) {
    const configuredPath = resolve(configuredModels);
    if (!isPathWithin(protectedBase, configuredPath)) {
      throw new Error(`OLLAMA_MODELS must be an existing directory inside the protected AgentOS data directory: ${configuredModels}`);
    }
    const resolvedModels = await realpath(configuredPath).catch(() => null);
    const modelsInfo = resolvedModels ? await lstat(resolvedModels).catch(() => null) : null;
    if (
      !resolvedModels
      || !modelsInfo?.isDirectory()
      || modelsInfo.isSymbolicLink()
      || !isPathWithin(protectedBase, resolvedModels)
    ) {
      throw new Error(`OLLAMA_MODELS does not resolve to an existing directory inside the protected AgentOS data directory: ${configuredModels}`);
    }
    env.OLLAMA_MODELS = resolvedModels;
  }
  return env;
}

export async function probeOllama(baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  const { fetchFn = globalThis.fetch, timeoutMs = 2500, signal } = opts;
  let endpoint;
  try {
    endpoint = ollamaEndpointInfo(baseUrl);
  } catch {
    return { running: false, origin: '', models: [] };
  }
  const { origin } = endpoint;
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetchFn(`${origin}/api/tags`, {
      headers: { Accept: 'application/json' },
      signal: reqSignal,
    });
    if (!res.ok) return { running: false, origin, models: [] };
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.models)) {
      return { running: false, origin, models: [] };
    }
    const models = data.models
      .filter(m => m && typeof m.name === 'string')
      .map(m => ({
        name: m.name,
        size: Number(m.size) || 0,
        ...(typeof m.remote_host === 'string' ? { remote_host: m.remote_host } : {}),
        ...(typeof m.remote_model === 'string' ? { remote_model: m.remote_model } : {}),
      }));
    return { running: true, origin, models };
  } catch {
    return { running: false, origin, models: [] };
  }
}

export async function readProcIdentity(pid) {
  if (!isValidProcessId(pid)) return null;
  try {
    const [statText, cmdRaw, exe] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile(`/proc/${pid}/cmdline`),
      realpath(`/proc/${pid}/exe`).catch(() => ''),
    ]);
    const closeIdx = statText.lastIndexOf(')');
    if (closeIdx < 0) return null;
    const fields = statText.slice(closeIdx + 2).trim().split(/\s+/);
    const startTime = fields[19];
    if (!startTime || !/^\d+$/.test(startTime)) return null;
    const argv = cmdRaw.toString('utf8').split('\0').filter(Boolean);
    return { pid, startTime, state: fields[0], argv, exe };
  } catch {
    return null;
  }
}

async function readManagedState(stateFile) {
  try {
    const raw = JSON.parse(await readFile(stateFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || !isValidProcessId(raw.pid) || typeof raw.startTime !== 'string') {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

async function writeManagedState(stateFile, record) {
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  const temp = `${stateFile}.${randomUUID()}`;
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, stateFile);
}

async function removeOwnedState(stateFile, record, isLockLost) {
  const current = await readManagedState(stateFile);
  if (isLockLost()) throw new Error(`Ollama runtime lock was lost; retained PID record ${stateFile}.`);
  if (JSON.stringify(current) === JSON.stringify(record)) await rm(stateFile, { force: true });
}

function matchesManagedOllama(identity, record) {
  if (!identity || !record) return false;
  if (identity.startTime !== record.startTime) return false;
  if (
    typeof identity.exe !== 'string'
    || !identity.exe
    || identity.exe.endsWith(' (deleted)')
    || typeof record.bin !== 'string'
    || !record.bin
    || identity.exe !== record.bin
  ) return false;
  if (record.matchArgv) return identity.argv.includes(record.matchArgv);
  const cmd = identity.argv[0] || '';
  return (cmd === record.bin || cmd.endsWith('/ollama') || cmd === 'ollama') && identity.argv.includes('serve');
}

function processIdentityUnavailable(identity, record) {
  if (identity && identity.startTime !== record.startTime) return false;
  return !identity?.exe
    || identity.exe.endsWith(' (deleted)')
    || typeof record.bin !== 'string'
    || !record.bin;
}

function isProcessAlive(pid, identity) {
  if (!isValidProcessId(pid) || identity?.state === 'Z' || identity?.state === 'X') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

async function verifiedManagedProcessIsRunning(pid, record) {
  const identity = await readProcIdentity(pid);
  if (identity?.state === 'Z' || identity?.state === 'X') return false;
  if (processIdentityUnavailable(identity, record)) {
    if (isProcessAlive(pid, identity)) {
      const current = await readProcIdentity(pid);
      if (current?.state === 'Z' || current?.state === 'X') return false;
      if (current && current.startTime !== record.startTime) return false;
      if (current && !processIdentityUnavailable(current, record)) {
        return matchesManagedOllama(current, record);
      }
      if (!current && !isProcessAlive(pid)) return false;
      throw new Error(`Could not verify Ollama process identity for PID ${pid}; its PID record was retained.`);
    }
    return false;
  }
  return matchesManagedOllama(identity, record);
}

export async function isManagedOllamaRunning(stateFile, expectedOrigin) {
  const record = await readManagedState(stateFile);
  if (!record) return null;
  if (expectedOrigin && record.origin !== expectedOrigin) return null;
  if (!await verifiedManagedProcessIsRunning(record.pid, record)) return null;
  return record;
}

async function terminateVerifiedProcess(pid, record, opts = {}) {
  const { stopTimeoutMs = 5000, signal, isLockLost = () => false } = opts;
  if (!await verifiedManagedProcessIsRunning(pid, record)) return false;
  if (isLockLost()) throw new Error(`Ollama runtime lock was lost; no signal sent to PID ${pid}.`);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return true;
  }
  const deadline = Date.now() + stopTimeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) break;
    if (!await verifiedManagedProcessIsRunning(pid, record)) return true;
    await wait(150);
  }
  if (await verifiedManagedProcessIsRunning(pid, record)) {
    if (isLockLost()) throw new Error(`Ollama runtime lock was lost; no further signal sent to PID ${pid}.`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline) {
    if (!await verifiedManagedProcessIsRunning(pid, record)) return true;
    await wait(50);
  }
  throw new Error(`Could not confirm Ollama process ${pid} exited; retained its PID record.`);
}

async function assertRuntimeUnused(paths) {
  const runtime = resolve(paths.installDir);
  const stateDir = paths.stateDir ?? join(paths.baseDir ?? dirname(runtime), 'state');
  let names;
  try {
    names = await readdir(stateDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    names = [];
  }
  const stateFiles = new Set(names.filter(name => /^server-.*\.json$/.test(name)).map(name => join(stateDir, name)));
  if (paths.stateFile) stateFiles.add(paths.stateFile);
  for (const file of stateFiles) {
    const record = await readManagedState(file);
    if (!record || !(record.runtimeDir === runtime || (record.bin && isPathWithin(runtime, record.bin)))) continue;
    if (await verifiedManagedProcessIsRunning(record.pid, record)) {
      throw new Error(`Ollama runtime is in use at ${record.origin || `PID ${record.pid}`}; stop its managed server before installing.`);
    }
  }
  // Also catch real Ollama processes whose owner crashed before writing a
  // record, or whose record resides in another explicitly configured directory.
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let exe;
    try {
      exe = await readlink(`/proc/${name}/exe`);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        const comm = await readFile(`/proc/${name}/comm`, 'utf8').catch(() => '');
        if (!/^ollama(?:\n|_|$)/.test(comm)) continue;
        throw new Error(`Cannot verify whether Ollama PID ${name} can access this runtime; refusing to install while its executable is inaccessible.`);
      }
      throw error;
    }
    if (isPathWithin(runtime, exe.replace(/ \(deleted\)$/, ''))) {
      throw new Error(`Ollama runtime is in use by PID ${name}; stop it before installing.`);
    }
  }
}

async function findUnrecordedRuntimeServer(paths, endpoint) {
  const runtime = resolve(paths.installDir);
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const identity = await readProcIdentity(Number(name));
    if (!identity?.exe || !isPathWithin(runtime, identity.exe) || !identity.argv.includes('serve')) continue;
    const environ = await readFile(`/proc/${name}/environ`).catch(() => null);
    if (!environ?.toString().split('\0').includes(`OLLAMA_HOST=${endpoint.host}`)) continue;
    const record = {
      pid: identity.pid,
      startTime: identity.startTime,
      bin: identity.exe,
      host: endpoint.host,
      origin: endpoint.origin,
      runtimeDir: runtime,
      startedAt: new Date().toISOString(),
    };
    if (matchesManagedOllama(await readProcIdentity(record.pid), record)) return record;
  }
  return null;
}
async function openProtectedLog(logFile) {
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  const handle = await open(logFile, flags, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Ollama log path is not a regular file.');
    await handle.chmod(0o600);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readLogTail(logFile, maxLines = 8) {
  let handle;
  try {
    handle = await open(logFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile()) return '';
    const maxBytes = 8192;
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    const text = clean(buffer.subarray(0, bytesRead).toString('utf8')).trim();
    if (!text) return '';
    return text.split('\n').slice(-maxLines).join('\n');
  } catch {
    return '';
  } finally {
    await handle?.close();
  }
}

async function requireNativeZstd() {
  const { createZstdDecompress } = await import('node:zlib');
  if (typeof createZstdDecompress !== 'function') {
    throw new Error('Ollama installation requires a Node.js version with native zstd support (Node.js 22.15 or newer).');
  }
  return createZstdDecompress;
}

export async function extractVerifiedZstdTarball(archivePath, expectedSha, installDir, binLink, opts = {}) {
  const paths = { ...(opts.paths ?? {}), installDir };
  const { signal, onStatus, onBeforeSwap, renameFn = rename, rmFn = rm, tarSpawnFn = spawn } = opts;
  // Open archive once with O_NOFOLLOW and reuse the same fd for both hashing
  // and extraction so the verified bytes cannot be swapped between steps.
  const archiveHandle = await open(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const archiveInfo = await archiveHandle.stat();
    if (!archiveInfo.isFile()) throw new Error('Ollama archive path is not a regular file.');

    const hash = createHash('sha256');
    for await (const chunk of archiveHandle.createReadStream({ start: 0, autoClose: false })) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
    const actualSha = hash.digest('hex');
    if (actualSha !== expectedSha.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${OLLAMA_LINUX_ASSET}: expected ${expectedSha}, got ${actualSha}`);
    }
    const createZstdDecompress = await requireNativeZstd();

    onStatus?.('Extracting Ollama archive');
    const parent = dirname(installDir);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stageDir = join(parent, `.ollama.stage-${randomUUID()}`);
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    try {
      const tar = tarSpawnFn('/usr/bin/tar', ['--no-same-owner', '-xf', '-', '-C', stageDir], {
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
        signal,
      });
      let stderr = '';
      tar.stderr.setEncoding('utf8');
      tar.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
      const pipeAbort = new AbortController();
      const onCallerAbort = () => pipeAbort.abort(signal.reason);
      if (signal) {
        if (signal.aborted) onCallerAbort();
        else signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      let tarStdinClosed = false;
      let tarStdinError = null;
      let tarError = null;
      tar.stdin.on('close', () => { tarStdinClosed = true; });
      tar.stdin.on('error', err => {
        tarStdinClosed = true;
        if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
          tarStdinError = err;
          pipeAbort.abort(err);
        }
      });
      const tarExit = new Promise((resolveExit, rejectExit) => {
        tar.on('error', err => {
          tarError = err;
          pipeAbort.abort(err);
          rejectExit(err);
        });
        tar.on('close', (code, termSignal) => {
          if (code === 0) resolveExit();
          else {
            const detail = code === null ? `signal ${termSignal}` : `exit ${code}`;
            tarError = new Error(`tar extraction failed (${detail}): ${clean(stderr).trim()}`);
            pipeAbort.abort(tarError);
            rejectExit(tarError);
          }
        });
      });
      // GNU tar exits 0 right after the end-of-archive zero blocks without reading
      // trailing padding; drain remaining zstd bytes cleanly instead of failing
      // with ERR_STREAM_PREMATURE_CLOSE on tar.stdin.
      const tarSink = new Writable({
        write(chunk, encoding, cb) {
          if (tarStdinError) { cb(tarStdinError); return; }
          if (tarStdinClosed || tar.stdin.destroyed || tar.stdin.writableEnded) { cb(); return; }
          const ok = tar.stdin.write(chunk, encoding);
          if (ok || tarStdinClosed || tar.stdin.destroyed) { cb(tarStdinError || undefined); return; }
          const done = () => {
            tar.stdin.off('drain', done);
            tar.stdin.off('close', done);
            tar.stdin.off('error', done);
            cb(tarStdinError || undefined);
          };
          tar.stdin.once('drain', done);
          tar.stdin.once('close', done);
          tar.stdin.once('error', done);
        },
        final(cb) {
          if (tarStdinError) { cb(tarStdinError); return; }
          if (tarStdinClosed || tar.stdin.destroyed || tar.stdin.writableEnded) { cb(); return; }
          const done = () => {
            tar.stdin.off('finish', done);
            tar.stdin.off('close', done);
            tar.stdin.off('error', done);
            cb(tarStdinError || undefined);
          };
          tar.stdin.once('finish', done);
          tar.stdin.once('close', done);
          tar.stdin.once('error', done);
          tar.stdin.end();
        },
        destroy(err, cb) {
          if (!tar.stdin.destroyed) tar.stdin.destroy();
          cb(err);
        },
      });
      try {
        const pipePromise = pipeline(
          archiveHandle.createReadStream({ start: 0, autoClose: false }),
          createZstdDecompress(),
          tarSink,
          { signal: pipeAbort.signal },
        );
        const [tarRes, pipeRes] = await Promise.allSettled([tarExit, pipePromise]);
        if (signal?.aborted) {
          if (tarRes.status === 'rejected') throw tarRes.reason;
          if (pipeRes.status === 'rejected') throw pipeRes.reason;
          signal.throwIfAborted();
        }
        if (pipeRes.status === 'rejected' && !(pipeAbort.signal.aborted && pipeAbort.signal.reason === tarError)) {
          throw pipeRes.reason;
        }
        if (tarRes.status === 'rejected') throw tarRes.reason;
        if (pipeRes.status === 'rejected') throw pipeRes.reason;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
        if (!tar.stdin.destroyed) tar.stdin.destroy();
        await tarExit.catch(() => {});
      }

      const stagedBin = join(stageDir, 'bin', 'ollama');
      const info = await lstat(stagedBin);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error('Ollama archive did not contain a regular bin/ollama executable.');
      }
      const resolvedStage = await realpath(stageDir);
      const resolvedBin = await realpath(stagedBin);
      if (!resolvedBin.startsWith(`${resolvedStage}/`)) {
        throw new Error('Ollama executable resolves outside its staging directory.');
      }
      await chmod(stagedBin, 0o755);

      return await withRuntimeLock(paths, opts, async ({ signal, isLockLost }) => {
        // Callbacks and runtime-use checks run under the same lock as starts.
        if (onBeforeSwap) await onBeforeSwap();
        signal.throwIfAborted();
        await assertRuntimeUnused(paths);
        signal.throwIfAborted();

        const backupDir = join(parent, `.ollama.backup-${randomUUID()}`);
        let hadExisting = false;
        try {
          await lstat(installDir);
          hadExisting = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        signal.throwIfAborted();
        if (hadExisting) await renameFn(installDir, backupDir);
        let stageInstalled = false;
        let createdLink = false;
        try {
          signal.throwIfAborted();
          await renameFn(stageDir, installDir);
          stageInstalled = true;
          signal.throwIfAborted();
          const installedBin = join(installDir, 'bin', 'ollama');
          if (binLink) {
            await mkdir(dirname(binLink), { recursive: true, mode: 0o700 });
            try {
              await lstat(binLink);
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
              try {
                await symlink(installedBin, binLink);
                createdLink = true;
              } catch (linkErr) {
                if (linkErr.code !== 'EEXIST') throw linkErr;
              }
            }
          }
          signal.throwIfAborted();
          if (hadExisting) {
            try {
              await rm(backupDir, { recursive: true, force: true });
            } catch (cause) {
              const error = new Error(`Ollama installed at ${installDir}, but backup cleanup failed. Retained backup: ${backupDir}.`, { cause });
              error.code = 'OLLAMA_BACKUP_CLEANUP_FAILED';
              throw error;
            }
          }
          return { bin: installedBin, sha256: actualSha };
        } catch (swapError) {
          if (swapError.code === 'OLLAMA_BACKUP_CLEANUP_FAILED') throw swapError;
          if (isLockLost()) {
            throw new Error(
              `Ollama runtime lock was lost during installation. Runtime ${installDir} may be missing or partially swapped. ${hadExisting ? `Backup may be retained at ${backupDir}.` : 'No previous-runtime backup was created.'} No rollback was attempted without the lock; inspect these paths before retrying.`,
              { cause: swapError },
            );
          }
          const recoveryErrors = [];
          const requireRecoveryLock = () => {
            if (isLockLost()) {
              throw new Error(
                `Ollama runtime lock was lost during rollback; recovery stopped. Runtime: ${installDir}. Backup may remain at ${backupDir}. Inspect these paths before retrying.`,
                { cause: swapError },
              );
            }
          };
          if (createdLink && (await readlink(binLink).catch(() => null)) === join(installDir, 'bin', 'ollama')) {
            requireRecoveryLock();
            try {
              await rm(binLink, { force: true });
            } catch (error) {
              recoveryErrors.push(error);
            }
          }
          let runtimeRemoved = !stageInstalled;
          if (stageInstalled) {
            requireRecoveryLock();
            try {
              await rmFn(installDir, { recursive: true, force: true });
              runtimeRemoved = true;
            } catch (error) {
              recoveryErrors.push(error);
            }
          }
          if (hadExisting && runtimeRemoved) {
            requireRecoveryLock();
            try {
              await renameFn(backupDir, installDir);
            } catch (error) {
              recoveryErrors.push(error);
            }
          }
          if (recoveryErrors.length) {
            throw new AggregateError(
              [swapError, ...recoveryErrors],
              `Ollama installation failed and rollback or cleanup also failed. Runtime: ${installDir}. ${hadExisting ? `Previous-runtime backup may remain at ${backupDir}.` : 'No previous-runtime backup was created.'} Inspect these paths before retrying.`,
            );
          }
          throw swapError;
        }
      });
    } catch (error) {
      try {
        await rm(stageDir, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `${error.message} Staging cleanup also failed; retained staging path: ${stageDir}.`);
      }
      throw error;
    }
  } finally {
    await archiveHandle.close();
  }
}

export async function installOllama(opts = {}) {
  const {
    fetchFn = globalThis.fetch,
    paths = defaultOllamaPaths(),
    baseUrl = 'http://127.0.0.1:11434/v1',
    platform = process.platform,
    arch = process.arch,
    signal,
    onStatus,
  } = opts;
  if (platform !== 'linux' || arch !== 'x64') {
    throw new Error(`Automatic Ollama installation supports Linux x86-64 only (current: ${platform}/${arch}).`);
  }
  await withRuntimeLock(paths, opts, async ({ signal: lockSignal }) => {
    lockSignal.throwIfAborted();
    await assertRuntimeUnused(paths);
    lockSignal.throwIfAborted();
  });
  onStatus?.('Checking latest Ollama release');
  const relRes = await fetchFn(OLLAMA_RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agentos-tui' },
    signal,
  });
  if (!relRes.ok) throw new Error(`Failed to fetch Ollama release metadata (${relRes.status}).`);
  const release = await relRes.json();
  const tag = String(release.tag_name || '').trim();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const tarAsset = assets.find(a => a?.name === OLLAMA_LINUX_ASSET);
  const sumAsset = assets.find(a => a?.name === OLLAMA_CHECKSUMS_ASSET);
  if (!tarAsset?.browser_download_url || !sumAsset?.browser_download_url) {
    throw new Error(`Ollama release ${tag || 'latest'} is missing ${OLLAMA_LINUX_ASSET} or ${OLLAMA_CHECKSUMS_ASSET}.`);
  }
  const tarUrl = validateOllamaReleaseUrl(tarAsset.browser_download_url);
  const sumUrl = validateOllamaReleaseUrl(sumAsset.browser_download_url);

  onStatus?.(`Fetching Ollama ${tag} checksums`);
  const sumRes = await fetchVerifiedHttps(sumUrl, {
    fetchFn,
    headers: { 'User-Agent': 'agentos-tui' },
    signal,
  });
  if (!sumRes.ok) throw new Error(`Failed to download ${OLLAMA_CHECKSUMS_ASSET} (${sumRes.status}).`);
  const checksums = parseOllamaChecksums(await sumRes.text());
  const expectedSha = checksums.get(OLLAMA_LINUX_ASSET);
  if (!expectedSha) throw new Error(`${OLLAMA_CHECKSUMS_ASSET} has no entry for ${OLLAMA_LINUX_ASSET}.`);
  await requireNativeZstd();

  // Download inside the sandbox-protected base directory instead of shared /tmp.
  const workRoot = paths.baseDir ?? dirname(paths.installDir);
  await mkdir(workRoot, { recursive: true, mode: 0o700 });
  const workDir = await mkdtemp(join(workRoot, '.download-'));
  await chmod(workDir, 0o700);
  const archivePath = join(workDir, OLLAMA_LINUX_ASSET);
  try {
    onStatus?.(`Downloading Ollama ${tag} (${formatBytes(tarAsset.size) || 'archive'})`);
    const tarRes = await fetchVerifiedHttps(tarUrl, {
      fetchFn,
      headers: { 'User-Agent': 'agentos-tui' },
      signal,
    });
    if (!tarRes.ok || !tarRes.body) throw new Error(`Failed to download ${OLLAMA_LINUX_ASSET} (${tarRes.status}).`);
    const totalBytes = Number(tarRes.headers?.get?.('content-length') || tarAsset.size || 0);
    let downloaded = 0;
    let lastReport = 0;
    const bodyStream = Readable.fromWeb(tarRes.body);
    const outStream = createWriteStream(archivePath, { mode: 0o600, flags: 'wx' });
    bodyStream.on('data', chunk => {
      downloaded += chunk.length;
      const now = Date.now();
      if (now - lastReport >= 500) {
        lastReport = now;
        const pct = totalBytes > 0 ? ` (${Math.min(100, Math.round((downloaded / totalBytes) * 100))}%)` : '';
        onStatus?.(`Downloading Ollama ${tag}: ${formatBytes(downloaded)}${pct}`);
      }
    });
    await pipeline(bodyStream, outStream, { signal });

    onStatus?.(`Verifying SHA-256 for Ollama ${tag}`);
    const installed = await extractVerifiedZstdTarball(archivePath, expectedSha, paths.installDir, paths.binLink, {
      paths,
      signal,
      onStatus,
    });
    return { tag, ...installed };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function startOllama(baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  ollamaEndpointInfo(baseUrl);
  const paths = opts.paths ?? defaultOllamaPaths();
  return withRuntimeLock(paths, opts, lockedOpts => startOllamaLocked(baseUrl, { ...lockedOpts, paths }));
}

async function startOllamaLocked(baseUrl, opts) {
  const {
    paths = defaultOllamaPaths(),
    fetchFn = globalThis.fetch,
    spawnFn = spawn,
    signal,
    startupTimeoutMs = 15000,
    binOverride,
    serveArgs = ['serve'],
    matchArgv,
  } = opts;
  const endpoint = ollamaEndpointInfo(baseUrl);
  const stateFile = stateFileForEndpoint(paths, endpoint.origin);
  signal?.throwIfAborted();
  let live = await isManagedOllamaRunning(stateFile, endpoint.origin);
  let unrecorded = null;
  if (!live) {
    unrecorded = await findUnrecordedRuntimeServer(paths, endpoint);
  }
  const existing = await probeOllama(endpoint.baseUrl, { fetchFn, signal });
  signal?.throwIfAborted();
  if (live && await isManagedOllamaRunning(stateFile, endpoint.origin)) {
    if (!existing.running) {
      throw new Error(`Managed Ollama process ${live.pid} is still running but is not responding; no duplicate server was started. Its PID record was retained.`);
    }
    return {
      alreadyRunning: true, managed: true, pid: live.pid, endpoint, models: existing.models,
    };
  }
  if (existing.running) {
    const managed = await isManagedOllamaRunning(stateFile, endpoint.origin);
    return { alreadyRunning: true, managed: Boolean(managed), endpoint, models: existing.models };
  }
  if (unrecorded) {
    throw new Error('An unrecorded Ollama process already uses this endpoint; stop it from the environment that launched it. AgentOS did not adopt its PID.');
  }

  const bin = binOverride ?? await findOllamaBinary({ paths });
  if (!bin) {
    throw new Error('Ollama is not installed yet. Run /local install (or type "install ollama") first.');
  }

  const childEnv = await ollamaChildEnvironment(paths, bin, endpoint.host);
  const logHandle = await openProtectedLog(paths.logFile);
  let child;
  let spawnError = null;
  let exitedCode = null;
  try {
    signal?.throwIfAborted();
    child = spawnFn(bin, serveArgs, {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env: childEnv,
      cwd: childEnv.HOME,
    });
    child.on('error', err => { spawnError = err; });
    child.on('exit', code => { exitedCode = code ?? 1; });
    child.unref();
  } finally {
    await logHandle.close();
  }

  let record = null;
  let recorded = false;
  const cleanupFailedStart = async () => {
    if (child?.pid && exitedCode === null && !spawnError) {
      if (record) {
        await terminateVerifiedProcess(child.pid, record, { stopTimeoutMs: 2000, isLockLost: opts.isLockLost });
      } else {
        throw new Error(`Could not verify child process ${child.pid}; no signal was sent because its identity could not be established. It may still be running; inspect it from the launching environment.`);
      }
    }
    if (recorded && !matchesManagedOllama(await readProcIdentity(record.pid), record)) {
      await removeOwnedState(stateFile, record, opts.isLockLost);
    }
  };

  try {
    // Allow immediate ENOENT/EACCES spawn error events to surface before polling.
    await wait(20);
    if (spawnError) throw new Error(`Failed to start Ollama (${spawnError.message}).`);
    if (exitedCode !== null) {
      const tail = await readLogTail(paths.logFile);
      throw new Error(`Ollama server exited immediately (code ${exitedCode}).${tail ? `\n${tail}` : ''}`);
    }

    const identity = await readProcIdentity(child.pid);
    if (!identity) {
      throw new Error('Could not verify started Ollama process identity.');
    }
    record = {
      pid: child.pid,
      startTime: identity.startTime,
      bin: identity.exe || bin,
      host: endpoint.host,
      origin: endpoint.origin,
      ...(isPathWithin(resolve(paths.installDir), identity.exe || bin) ? { runtimeDir: resolve(paths.installDir) } : {}),
      ...(matchArgv ? { matchArgv } : {}),
      startedAt: new Date().toISOString(),
    };
    await writeManagedState(stateFile, record);
    recorded = true;

    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (spawnError) throw new Error(`Failed to start Ollama (${spawnError.message}).`);
      if (exitedCode !== null) {
        const tail = await readLogTail(paths.logFile);
        throw new Error(`Ollama server exited immediately (code ${exitedCode}).${tail ? `\n${tail}` : ''}`);
      }
      const check = await probeOllama(endpoint.baseUrl, { fetchFn, timeoutMs: 1000, signal });
      signal?.throwIfAborted();
      if (check.running) {
        if (!matchesManagedOllama(await readProcIdentity(child.pid), record)) {
          throw new Error('Started Ollama process exited before readiness was confirmed.');
        }
        return { alreadyRunning: false, managed: true, pid: child.pid, endpoint, models: check.models };
      }
      await wait(250, undefined, { signal });
    }
    const tail = await readLogTail(paths.logFile);
    throw new Error(`Timed out waiting for Ollama at ${endpoint.origin}.${tail ? `\n${tail}` : ''}`);
  } catch (error) {
    if (opts.isLockLost()) throw error;
    try {
      await cleanupFailedStart();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        recorded
          ? 'Ollama startup failed and cleanup could not confirm termination; retained its PID record.'
          : `Ollama startup failed and child process ${child?.pid} could not be safely terminated; no unverified signal was sent and existing PID records were left untouched. Inspect the child from the launching environment.`,
      );
    }
    throw error;
  }
}

export async function stopOllama(baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  ollamaEndpointInfo(baseUrl);
  const paths = opts.paths ?? defaultOllamaPaths();
  return withRuntimeLock(paths, opts, lockedOpts => stopOllamaLocked(baseUrl, { ...lockedOpts, paths }));
}

async function stopOllamaLocked(baseUrl, opts) {
  const { paths = defaultOllamaPaths(), fetchFn = globalThis.fetch, signal, stopTimeoutMs = 5000 } = opts;
  const endpoint = ollamaEndpointInfo(baseUrl);
  signal?.throwIfAborted();
  const stateFile = stateFileForEndpoint(paths, endpoint.origin);
  const record = await readManagedState(stateFile);
  if (!record || record.origin !== endpoint.origin) {
    const check = await probeOllama(endpoint.baseUrl, { fetchFn, signal });
    if (check.running) {
      return { stopped: false, external: true, message: `Ollama at ${check.origin} was not started by AgentOS; stop it from the environment that launched it.` };
    }
    return { stopped: false, external: false, message: 'Local Ollama server is not running.' };
  }

  const terminated = await terminateVerifiedProcess(record.pid, record, { stopTimeoutMs, signal, isLockLost: opts.isLockLost });
  if (opts.isLockLost()) throw new Error(`Ollama runtime lock was lost while stopping PID ${record.pid}; its PID record was retained.`);
  await removeOwnedState(stateFile, record, opts.isLockLost);
  if (!terminated) {
    const check = await probeOllama(endpoint.baseUrl, { fetchFn, signal });
    if (check.running) {
      return { stopped: false, external: true, message: `Ollama at ${check.origin} was not started by AgentOS; stop it from the environment that launched it.` };
    }
    return { stopped: false, external: false, message: 'Local Ollama server is not running (cleared stale PID record).' };
  }
  return { stopped: true, pid: record.pid, message: `Stopped local Ollama server (PID ${record.pid}).` };
}

export async function pullOllamaModel(model, baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  const {
    paths = defaultOllamaPaths(), fetchFn = globalThis.fetch, signal, onStatus,
    findBinaryFn = findOllamaBinary, startFn = startOllama,
    childEnvironmentFn = ollamaChildEnvironment, spawnFn = spawn,
  } = opts;
  const cleanModel = parseOllamaModel(model);
  const endpoint = ollamaEndpointInfo(baseUrl);
  const check = await probeOllama(endpoint.baseUrl, { fetchFn, signal });
  signal?.throwIfAborted();
  if (check.running) {
    onStatus?.(`Pulling ${cleanModel}`);
    await pullOllamaModelFromApi(endpoint, cleanModel, { fetchFn, signal, onStatus });
    return { model: cleanModel, endpoint };
  }
  const bin = await findBinaryFn({ paths });
  if (!bin) throw new Error('Ollama is not installed yet. Run /local install first.');
  onStatus?.(`Starting local Ollama at ${endpoint.origin}`);
  const started = await startFn(endpoint.baseUrl, { paths, fetchFn, signal });
  if (started.alreadyRunning) {
    onStatus?.(`Pulling ${cleanModel}`);
    await pullOllamaModelFromApi(endpoint, cleanModel, { fetchFn, signal, onStatus });
    return { model: cleanModel, endpoint };
  }

  onStatus?.(`Pulling ${cleanModel}`);
  const childEnv = await childEnvironmentFn(paths, bin, endpoint.host);
  await new Promise((resolvePull, rejectPull) => {
    const child = spawnFn(bin, ['pull', cleanModel], {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env: childEnv,
    });
    let output = '';
    const onData = chunk => {
      const text = clean(chunk.toString('utf8'));
      output = (output + text).slice(-2048);
      const line = text.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean).at(-1);
      if (line) onStatus?.(`Pulling ${cleanModel}: ${line.slice(0, 60)}`);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', rejectPull);
    child.on('close', code => {
      if (code === 0) resolvePull();
      else rejectPull(new Error(`ollama pull ${cleanModel} failed (exit ${code}). ${output.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
  return { model: cleanModel, endpoint };
}

async function pullOllamaModelFromApi(endpoint, model, { fetchFn, signal, onStatus }) {
  const response = await fetchFn(`${endpoint.origin}/api/pull`, {
    method: 'POST',
    headers: { Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
    credentials: 'omit',
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    const detail = clean(await readOllamaResponseText(response, MAX_OLLAMA_ERROR_RESPONSE_BYTES, signal)).trim().slice(0, 500);
    throw new Error(`ollama pull ${model} failed (${response.status}).${detail ? ` ${detail}` : ''}`);
  }
  if (!response.body) throw new Error(`ollama pull ${model} failed: Ollama returned no progress stream.`);

  const reader = response.body.getReader?.();
  if (!reader) throw new Error(`ollama pull ${model} failed: Ollama returned an invalid progress stream.`);
  const decoder = new TextDecoder();
  let buffer = '';
  let output = '';
  let succeeded = false;
  const consumeLine = line => {
    const text = clean(line).trim();
    if (!text) return;
    if (Buffer.byteLength(text) > MAX_OLLAMA_PROGRESS_LINE_BYTES) {
      throw new Error(`ollama pull ${model} failed: progress record exceeded the size limit.`);
    }
    output = (output + text + '\n').slice(-2048);
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      throw new Error(`ollama pull ${model} failed: Ollama returned malformed progress data.`);
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new Error(`ollama pull ${model} failed: Ollama returned malformed progress data.`);
    }
    if (typeof event.error === 'string' && event.error) {
      throw new Error(`ollama pull ${model} failed: ${clean(event.error).slice(0, 500)}`);
    }
    if (typeof event.status !== 'string' || !event.status) {
      throw new Error(`ollama pull ${model} failed: Ollama returned malformed progress data.`);
    }
    const progress = Number.isFinite(event.completed) && Number.isFinite(event.total) && event.total > 0
      ? ` (${formatBytes(event.completed)} / ${formatBytes(event.total)})`
      : '';
    onStatus?.(`Pulling ${model}: ${(event.status + progress).slice(0, 60)}`);
    if (event.status === 'success') succeeded = true;
  };
  const cancelReader = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancelReader, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      for (let offset = 0; offset < value.byteLength; offset += 64 * 1024) {
        buffer += decoder.decode(value.subarray(offset, offset + 64 * 1024), { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) consumeLine(line);
        if (Buffer.byteLength(buffer) > MAX_OLLAMA_PROGRESS_LINE_BYTES) {
          throw new Error(`ollama pull ${model} failed: progress record exceeded the size limit.`);
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeLine(buffer);
    signal?.throwIfAborted();
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancelReader);
    reader.releaseLock();
  }
  if (!output) throw new Error(`ollama pull ${model} failed: Ollama returned an empty progress stream.`);
  if (!succeeded) {
    throw new Error(`ollama pull ${model} failed: progress stream ended before completion (${output.trim().split('\n').at(-1)}).`);
  }
}

export async function removeOllamaModel(model, baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  const {
    fetchFn = globalThis.fetch,
    signal,
    deleteTimeoutMs = 30000,
  } = opts;
  const cleanModel = parseOllamaModel(model);
  const endpoint = ollamaEndpointInfo(baseUrl);
  const check = await probeOllama(endpoint.baseUrl, { fetchFn, signal });
  signal?.throwIfAborted();
  if (!check.running) {
    throw new Error(`Ollama is not running at ${endpoint.origin}. Run /local start first.`);
  }

  const timeoutSignal = AbortSignal.timeout(deleteTimeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchFn(`${endpoint.origin}/api/delete`, {
    method: 'DELETE',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: cleanModel }),
    credentials: 'omit',
    redirect: 'error',
    signal: requestSignal,
  });
  if (!response.ok) {
    const detail = clean(await readOllamaResponseText(response, MAX_OLLAMA_ERROR_RESPONSE_BYTES, requestSignal)).trim().slice(0, 500);
    throw new Error(`ollama rm ${cleanModel} failed (${response.status}).${detail ? ` ${detail}` : ''}`);
  }
  const body = clean(await readOllamaResponseText(response, MAX_OLLAMA_ERROR_RESPONSE_BYTES, requestSignal)).trim();
  let result = null;
  if (body) {
    try {
      result = JSON.parse(body);
    } catch {
      throw new Error(`ollama rm ${cleanModel} failed: Ollama returned malformed response data.`);
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error(`ollama rm ${cleanModel} failed: Ollama returned malformed response data.`);
    }
  }
  if (typeof result?.error === 'string' && result.error) {
    throw new Error(`ollama rm ${cleanModel} failed: ${clean(result.error).slice(0, 500)}`);
  }
  return { model: cleanModel, endpoint };
}

async function readOllamaResponseText(response, maxBytes, signal) {
  const reader = response.body?.getReader?.();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let receivedBytes = 0;
  const cancelReader = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancelReader, { once: true });
  try {
    while (receivedBytes < maxBytes) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - receivedBytes;
      const chunk = value.subarray(0, remaining);
      receivedBytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (chunk.byteLength < value.byteLength) {
        await reader.cancel();
        text += '…';
        break;
      }
    }
    if (receivedBytes >= maxBytes && !text.endsWith('…')) {
      await reader.cancel().catch(() => {});
      text += '…';
    }
    text += decoder.decode();
    signal?.throwIfAborted();
    return text;
  } finally {
    signal?.removeEventListener('abort', cancelReader);
    reader.releaseLock();
  }
}

export async function ollamaStatus(baseUrl = 'http://127.0.0.1:11434/v1', opts = {}) {
  const { paths = defaultOllamaPaths(), fetchFn = globalThis.fetch, signal } = opts;
  const endpoint = isLoopbackOllamaUrl(baseUrl) ? ollamaEndpointInfo(baseUrl) : null;
  const stateFile = endpoint ? stateFileForEndpoint(paths, endpoint.origin) : null;
  const [bin, probe, managed] = await Promise.all([
    findOllamaBinary({ paths }),
    probeOllama(baseUrl, { fetchFn, signal }),
    stateFile ? isManagedOllamaRunning(stateFile, endpoint.origin) : Promise.resolve(null),
  ]);
  const version = bin ? await ollamaVersion(bin, exec, { paths }) : '';
  return {
    installed: Boolean(bin),
    bin,
    version,
    running: probe.running,
    managed: Boolean(managed),
    pid: managed?.pid ?? null,
    origin: probe.origin,
    models: probe.models,
  };
}
