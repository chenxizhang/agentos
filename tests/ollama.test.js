import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  OLLAMA_CHECKSUMS_ASSET,
  OLLAMA_LINUX_ASSET,
  extractVerifiedZstdTarball,
  findOllamaBinary,
  installOllama,
  isLoopbackOllamaUrl,
  ollamaEndpointInfo,
  ollamaStatus,
  ollamaVersion,
  parseOllamaChecksums,
  parseOllamaCommand,
  parseOllamaModel,
  probeOllama,
  pullOllamaModel,
  readProcIdentity,
  removeOllamaModel,
  startOllama,
  stateFileForEndpoint,
  stopOllama,
} from '../tui/ollama.js';

const exec = promisify(execFile);

function launchOllamaWorker(source) {
  const moduleUrl = new URL('../tui/ollama.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startOllama, stopOllama, extractVerifiedZstdTarball } from ${JSON.stringify(moduleUrl)};
    try {
      ${source}
    } catch (error) {
      process.send({ error: error.message });
    } finally {
      process.disconnect();
    }
  `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  child.on('message', message => messages.push(message));
  const closed = new Promise(resolveClose => child.once('close', code => resolveClose({ code, stderr })));
  return {
    child,
    closed,
    async message() {
      const deadline = Date.now() + 8000;
      while (!messages.length && Date.now() < deadline) await delay(10);
      assert.ok(messages.length, `Worker did not respond: ${stderr}`);
      return messages.shift();
    },
  };
}

test('runtime advisory lock serializes processes, aborts contenders, and releases after owner crash', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-lock-test-'));
  const workers = [];
  const paths = { baseDir: root, installDir: join(root, 'runtime'), logFile: join(root, 'server.log') };
  const endpoint = 'http://127.0.0.1:11434/v1';
  const serializedPaths = JSON.stringify(paths);
  const holderSource = `
    const result = await startOllama(${JSON.stringify(endpoint)}, {
      paths: ${serializedPaths},
      fetchFn: async (_url, { signal }) => {
        process.send({ holding: true });
        await new Promise((resolve, reject) => {
          process.once('message', resolve);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { ok: true, json: async () => ({ models: [] }) };
      },
    });
    process.send({ result });
  `;
  const waiterSource = `
    const result = await stopOllama(${JSON.stringify(endpoint)}, {
      paths: ${serializedPaths},
      fetchFn: async () => ({ ok: false }),
    });
    process.send({ result });
  `;
  const launch = source => {
    const worker = launchOllamaWorker(source);
    workers.push(worker);
    return worker;
  };
  try {
    const holder = launch(holderSource);
    assert.deepEqual(await holder.message(), { holding: true });
    const [lockName] = (await readdir(root)).filter(name => name.endsWith('.lock'));
    assert.ok(lockName);
    const lockPath = join(root, lockName);
    const inode = (await stat(lockPath)).ino;
    await assert.rejects(exec('/usr/bin/flock', ['--nonblock', lockPath, '/usr/bin/true']));

    const cancelled = launch(`
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('cancelled contender')), 100);
      await stopOllama(${JSON.stringify(endpoint)}, {
        paths: ${serializedPaths}, signal: controller.signal, fetchFn: async () => ({ ok: false }),
      });
    `);
    assert.match((await cancelled.message()).error, /cancelled contender/);
    assert.equal((await cancelled.closed).code, 0);
    await assert.rejects(exec('/usr/bin/flock', ['--nonblock', lockPath, '/usr/bin/true']));

    const timedOut = launch(`
      await stopOllama(${JSON.stringify(endpoint)}, {
        paths: ${serializedPaths}, lockTimeoutMs: 100, fetchFn: async () => ({ ok: false }),
      });
    `);
    assert.match((await timedOut.message()).error, /Timed out acquiring/);
    assert.equal((await timedOut.closed).code, 0);

    const waiter = launch(waiterSource);
    await delay(100);
    holder.child.send('release');
    assert.ok((await holder.message()).result.alreadyRunning);
    assert.equal((await waiter.message()).result.stopped, false);
    await Promise.all([holder.closed, waiter.closed]);
    assert.equal((await stat(lockPath)).ino, inode);

    const crashed = launch(holderSource);
    assert.deepEqual(await crashed.message(), { holding: true });
    const crashWaiter = launch(waiterSource);
    crashed.child.kill('SIGKILL');
    await crashed.closed;
    assert.equal((await crashWaiter.message()).result.stopped, false);
    assert.equal((await crashWaiter.closed).code, 0);
    assert.equal((await stat(lockPath)).ino, inode);
    await exec('/usr/bin/flock', ['--nonblock', lockPath, '/usr/bin/true']);

    const lostHolder = launch(holderSource);
    assert.deepEqual(await lostHolder.message(), { holding: true });
    const childPids = (await readFile(`/proc/${lostHolder.child.pid}/task/${lostHolder.child.pid}/children`, 'utf8'))
      .trim().split(/\s+/).map(Number);
    assert.equal(childPids.length, 1);
    process.kill(childPids[0], 'SIGKILL');
    assert.match((await lostHolder.message()).error, /runtime lock exited/);
    assert.equal((await lostHolder.closed).code, 0);
    await exec('/usr/bin/flock', ['--nonblock', lockPath, '/usr/bin/true']);

    await rm(lockPath);
    await symlink(join(root, 'unrelated'), lockPath);
    await assert.rejects(stopOllama(endpoint, { paths, fetchFn: async () => ({ ok: false }) }), /ELOOP/);
  } finally {
    for (const worker of workers) worker.child.kill('SIGKILL');
    await Promise.all(workers.map(worker => worker.closed));
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime advisory lock reports an early flock spawn error without an unhandled child error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-lock-error-'));
  const spawnError = new Error('flock executable unavailable');
  const lockSpawnFn = () => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.write = () => true;
    child.stdin.end = () => {};
    child.stdin.destroy = () => {};
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    process.nextTick(() => {
      child.emit('error', spawnError);
      child.emit('close', -2);
    });
    return child;
  };
  try {
    await assert.rejects(
      stopOllama('http://127.0.0.1:11434/v1', {
        paths: { baseDir: root, installDir: join(root, 'runtime') },
        lockSpawnFn,
      }),
      error => error === spawnError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime advisory lock cleanup preserves a descriptor close error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-lock-close-error-'));
  const closeError = new Error('lock descriptor close failed');
  let keeperKilled = false;
  const lockSpawnFn = () => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.write = () => true;
    child.stdin.end = () => {};
    child.stdin.destroy = () => {};
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      keeperKilled = true;
      child.emit('close', null);
      return true;
    };
    return child;
  };
  try {
    await assert.rejects(
      stopOllama('http://127.0.0.1:11434/v1', {
        paths: { baseDir: root, installDir: join(root, 'runtime') },
        lockSpawnFn,
        lockHandleCloseFn: async handle => {
          await handle.close();
          throw closeError;
        },
      }),
      error => error === closeError,
    );
    assert.equal(keeperKilled, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('managed Ollama server receives a protected cwd and empty device selection values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-server-env-'));
  const previousModels = process.env.OLLAMA_MODELS;
  const previousCudaDevices = process.env.CUDA_VISIBLE_DEVICES;
  process.env.CUDA_VISIBLE_DEVICES = '';
  delete process.env.OLLAMA_MODELS;
  const paths = {
    baseDir: root,
    installDir: join(root, 'runtime'),
    homeDir: join(root, 'home'),
    stateDir: join(root, 'state'),
    logFile: join(root, 'server.log'),
  };
  let spawnOptions;
  const spawnFn = (_bin, _args, options) => {
    spawnOptions = options;
    const child = new EventEmitter();
    child.pid = process.pid;
    child.unref = () => {};
    setImmediate(() => child.emit('exit', 1));
    return child;
  };
  try {
    await assert.rejects(
      startOllama('http://127.0.0.1:11434/v1', {
        paths,
        binOverride: process.execPath,
        fetchFn: async () => ({ ok: false }),
        spawnFn,
      }),
      /Ollama server exited immediately/,
    );
    assert.equal(spawnOptions.cwd, paths.homeDir);
    assert.equal(spawnOptions.env.HOME, paths.homeDir);
    assert.equal(Object.hasOwn(spawnOptions.env, 'CUDA_VISIBLE_DEVICES'), true);
    assert.equal(spawnOptions.env.CUDA_VISIBLE_DEVICES, '');
  } finally {
    if (previousModels === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = previousModels;
    if (previousCudaDevices === undefined) delete process.env.CUDA_VISIBLE_DEVICES;
    else process.env.CUDA_VISIBLE_DEVICES = previousCudaDevices;
    await rm(root, { recursive: true, force: true });
  }
});

test('stopOllama detects an external server when its PID record is stale', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-stale-external-'));
  const paths = {
    baseDir: root,
    installDir: join(root, 'runtime'),
    stateFile: join(root, 'state', 'stale.json'),
  };
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ models: [] }));
  });
  try {
    await mkdir(join(root, 'state'), { recursive: true });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await writeFile(paths.stateFile, JSON.stringify({
      pid: process.pid,
      startTime: '0',
      bin: '/nonexistent/ollama',
      origin: new URL(baseUrl).origin,
    }), { mode: 0o600 });

    const result = await stopOllama(baseUrl, { paths });
    assert.equal(result.stopped, false);
    assert.equal(result.external, true);
    assert.match(result.message, /not started by AgentOS/);
    await assert.rejects(lstat(paths.stateFile), { code: 'ENOENT' });
    assert.equal((await probeOllama(baseUrl)).running, true);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
    await rm(root, { recursive: true, force: true });
  }
});

test('cross-process starts preserve live PID ownership and swaps exclude all runtime endpoints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-race-test-'));
  const paths = {
    baseDir: root, installDir: join(root, 'runtime'),
    stateDir: join(root, 'state'), logFile: join(root, 'server.log'),
  };
  const workers = [];
  const endpoints = [];
  const launch = source => {
    const worker = launchOllamaWorker(source);
    workers.push(worker);
    return worker;
  };
  try {
    for (let i = 0; i < 2; i++) {
      const server = createServer();
      await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
      endpoints.push(`http://127.0.0.1:${server.address().port}/v1`);
      await new Promise(resolveClose => server.close(resolveClose));
    }
    await mkdir(join(paths.installDir, 'bin'), { recursive: true });
    const runtimeBin = join(paths.installDir, 'bin', 'ollama');
    await copyFile(process.execPath, runtimeBin, constants.COPYFILE_FICLONE);
    await writeFile(join(paths.installDir, 'marker'), 'old runtime');
    const script = join(root, 'server.mjs');
    await writeFile(script, `
      import { createServer } from 'node:http';
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      const url = new URL('http://' + process.env.OLLAMA_HOST);
      const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ models: [] }));
      });
      setTimeout(() => server.listen(Number(url.port), url.hostname), 150);
      process.on('SIGTERM', () => server.close(() => {
        const marker = ${JSON.stringify(join(root, 'replacement.json'))};
        if (existsSync(marker)) {
          const replacement = JSON.parse(readFileSync(marker));
          writeFileSync(replacement.path, JSON.stringify(replacement.record));
        }
        process.exit(0);
      }));
    `);
    const startOptions = { paths, binOverride: runtimeBin, serveArgs: [script], matchArgv: script };
    const source = `
      const result = await startOllama(${JSON.stringify(endpoints[0])}, ${JSON.stringify(startOptions)});
      process.send({ result });
    `;
    const first = launch(source);
    const second = launch(source);
    const results = [(await first.message()).result, (await second.message()).result];
    assert.equal(results[0].pid, results[1].pid);
    assert.equal(results.filter(result => !result.alreadyRunning).length, 1);
    await Promise.all([first.closed, second.closed]);
    const sf = stateFileForEndpoint(paths, new URL(endpoints[0]).origin);
    const stateBefore = await readFile(sf, 'utf8');
    await assert.rejects(startOllama(endpoints[0], {
      paths, binOverride: join(root, 'missing'), fetchFn: async () => ({ ok: false }),
    }), /still running but is not responding/);
    const live = await startOllama(endpoints[0], startOptions);
    assert.equal(live.pid, results[0].pid);
    assert.equal(live.alreadyRunning, true);
    assert.equal(await readFile(sf, 'utf8'), stateBefore);

    const another = await startOllama(endpoints[1], startOptions);
    assert.notEqual(another.pid, live.pid);
    const failed = launch(`
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('abort live probe')), 100);
      await startOllama(${JSON.stringify(endpoints[0])}, {
        ...${JSON.stringify(startOptions)}, signal: controller.signal,
        fetchFn: async (_url, { signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      });
    `);
    assert.match((await failed.message()).error, /abort live probe/);
    assert.equal((await failed.closed).code, 0);
    assert.equal(await readFile(sf, 'utf8'), stateBefore);
    const src = join(root, 'package');
    await mkdir(join(src, 'bin'), { recursive: true });
    await writeFile(join(src, 'bin', 'ollama'), '#!/bin/sh\necho new runtime\n');
    const tarPath = join(root, 'package.tar');
    await exec('/usr/bin/tar', ['-cf', tarPath, '-C', src, 'bin']);
    const bytes = makeRawZstdFrame(await readFile(tarPath));
    const archive = join(root, 'package.tar.zst');
    await writeFile(archive, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (typeof (await import('node:zlib')).createZstdDecompress === 'function') {
      await assert.rejects(extractVerifiedZstdTarball(archive, sha, paths.installDir, null, { paths }), /runtime is in use/);
      await stopOllama(endpoints[0], { paths });
      await assert.rejects(extractVerifiedZstdTarball(archive, sha, paths.installDir, null, { paths }), /runtime is in use/);
      assert.equal(await readFile(join(paths.installDir, 'marker'), 'utf8'), 'old runtime');
      assert.equal((await probeOllama(endpoints[1])).running, true);
      const otherStateFile = stateFileForEndpoint(paths, new URL(endpoints[1]).origin);
      const replacementRecord = { ...JSON.parse(await readFile(otherStateFile, 'utf8')), startedAt: 'replacement owner' };
      await writeFile(join(root, 'replacement.json'), JSON.stringify({ path: otherStateFile, record: replacementRecord }));
      await stopOllama(endpoints[1], { paths });
      assert.deepEqual(JSON.parse(await readFile(otherStateFile, 'utf8')), replacementRecord);
      await rm(join(root, 'replacement.json'));

      const swap = launch(`
        const result = await extractVerifiedZstdTarball(${JSON.stringify(archive)}, ${JSON.stringify(sha)}, ${JSON.stringify(paths.installDir)}, null, {
          paths: ${JSON.stringify(paths)},
          onBeforeSwap: async () => {
            process.send({ swapping: true });
            await new Promise(resolve => process.once('message', resolve));
          },
        });
        process.send({ result });
      `);
      assert.deepEqual(await swap.message(), { swapping: true });
      const startAfterSwap = launch(`
        const result = await startOllama(${JSON.stringify(endpoints[0])}, ${JSON.stringify({ ...startOptions, binOverride: process.execPath })});
        process.send({ result });
      `);
      await delay(100);
      swap.child.send('release');
      assert.ok((await swap.message()).result.bin);
      assert.equal((await startAfterSwap.message()).result.alreadyRunning, false);
      await Promise.all([swap.closed, startAfterSwap.closed]);
      assert.equal(await readFile(join(paths.installDir, 'bin', 'ollama'), 'utf8'), '#!/bin/sh\necho new runtime\n');
      const systemState = JSON.parse(await readFile(sf, 'utf8'));
      assert.equal(systemState.runtimeDir, undefined);
      await extractVerifiedZstdTarball(archive, sha, paths.installDir, null, { paths });
      assert.equal((await probeOllama(endpoints[0])).running, true);
      await stopOllama(endpoints[0], { paths });

      const slowScript = join(root, 'slow-server.mjs');
      const slowPidFile = join(root, 'slow.pid');
      const slowPidTmp = `${slowPidFile}.tmp`;
      await writeFile(slowScript, `
        import { renameSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(slowPidTmp)}, String(process.pid));
        renameSync(${JSON.stringify(slowPidTmp)}, ${JSON.stringify(slowPidFile)});
        setInterval(() => {}, 1000);
      `);
      const controller = new AbortController();
      let startupSettled = false;
      const startup = startOllama(endpoints[0], {
        paths, binOverride: process.execPath, serveArgs: [slowScript], matchArgv: slowScript,
        signal: controller.signal,
      }).finally(() => { startupSettled = true; });
      const pidDeadline = Date.now() + 5000;
      let slowPid = NaN;
      while (!startupSettled && Date.now() < pidDeadline) {
        try {
          slowPid = Number(await readFile(slowPidFile, 'utf8'));
          if (Number.isInteger(slowPid) && slowPid > 0) break;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await delay(20);
      }
      controller.abort(new Error('abort fresh startup'));
      await assert.rejects(startup, error => error === controller.signal.reason || error.cause === controller.signal.reason);
      assert.ok(Number.isInteger(slowPid) && slowPid > 0, 'slow startup server did not write its PID before abort');
      const reapDeadline = Date.now() + 2000;
      while (await readProcIdentity(slowPid) && Date.now() < reapDeadline) await delay(20);
      assert.equal(await readProcIdentity(slowPid), null);
      await assert.rejects(lstat(sf), { code: 'ENOENT' });

      await copyFile(process.execPath, runtimeBin, constants.COPYFILE_FICLONE);
      const external = spawn(runtimeBin, [script, 'serve'], {
        env: { ...process.env, OLLAMA_HOST: new URL(endpoints[0]).host },
        stdio: 'ignore',
      });
      const externalClosed = new Promise(resolveClose => external.once('close', resolveClose));
      try {
        const deadline = Date.now() + 3000;
        while (!(await probeOllama(endpoints[0])).running && Date.now() < deadline) await delay(30);
        assert.equal((await probeOllama(endpoints[0])).running, true);
        await assert.rejects(startOllama(endpoints[0], {
          ...startOptions, fetchFn: async () => ({ ok: false }),
        }), /unrecorded Ollama process/);
        const externalStatus = await startOllama(endpoints[0], startOptions);
        assert.equal(externalStatus.alreadyRunning, true);
        assert.equal(externalStatus.managed, false);
        await assert.rejects(lstat(sf), { code: 'ENOENT' });
        assert.equal((await stopOllama(endpoints[0], { paths })).external, true);
        assert.equal((await probeOllama(endpoints[0])).running, true);
      } finally {
        external.kill('SIGKILL');
        await externalClosed;
      }
    }
  } finally {
    for (const worker of workers) worker.child.kill('SIGKILL');
    await Promise.all(workers.map(worker => worker.closed));
    for (const endpoint of endpoints) await stopOllama(endpoint, { paths, stopTimeoutMs: 1000 }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

function makeRawZstdFrame(data) {
  const frameHeader = Buffer.alloc(9);
  Buffer.from([0x28, 0xb5, 0x2f, 0xfd]).copy(frameHeader);
  frameHeader[4] = 0xa0;
  frameHeader.writeUInt32LE(data.length, 5);
  const blocks = [frameHeader];
  for (let offset = 0; offset < data.length;) {
    const end = Math.min(offset + 128 * 1024, data.length);
    const chunk = data.subarray(offset, end);
    const last = end === data.length;
    const blockHeader = Buffer.alloc(3);
    const blockValue = (chunk.length << 3) | (last ? 1 : 0);
    blockHeader[0] = blockValue & 0xff;
    blockHeader[1] = (blockValue >>> 8) & 0xff;
    blockHeader[2] = (blockValue >>> 16) & 0xff;
    blocks.push(blockHeader, chunk);
    offset = end;
  }
  return Buffer.concat(blocks);
}

test('parseOllamaModel, ollamaEndpointInfo, and parseOllamaCommand validate strictly', () => {
  assert.equal(parseOllamaModel('qwen3:1.7b'), 'qwen3:1.7b');
  assert.equal(parseOllamaModel('@cf/meta/llama-3.1-8b-instruct'), '@cf/meta/llama-3.1-8b-instruct');
  for (const bad of ['', '  ', '--insecure', '-v', '.hidden', 'qwen3;id', 'a b']) {
    assert.throws(() => parseOllamaModel(bad), /Invalid local model name/);
  }

  assert.deepEqual(ollamaEndpointInfo('http://127.0.0.1:11434/v1'), {
    baseUrl: 'http://127.0.0.1:11434/v1',
    origin: 'http://127.0.0.1:11434',
    host: '127.0.0.1:11434',
  });
  assert.equal(ollamaEndpointInfo('http://localhost.:8080/v1').host, 'localhost:8080');
  assert.deepEqual(ollamaEndpointInfo('http://localhost.:80/v1'), {
    baseUrl: 'http://localhost/v1',
    origin: 'http://localhost',
    host: 'localhost:80',
  });
  assert.equal(ollamaEndpointInfo('http://[::1]/v1').host, '[::1]:80');
  assert.equal(isLoopbackOllamaUrl('http://[::1]:11434/v1'), true);
  assert.equal(isLoopbackOllamaUrl('https://api.openai.com/v1'), false);
  assert.equal(isLoopbackOllamaUrl('http://0.0.0.0:11434/v1'), false);
  assert.equal(isLoopbackOllamaUrl('http://remote.example.com/v1'), false);
  assert.throws(() => ollamaEndpointInfo('http://127.0.0.1:11434/ollama/v1'), /supports only the root or \/v1 endpoint path/);
  assert.equal(isLoopbackOllamaUrl('http://127.0.0.1:11434/ollama/v1'), false);

  assert.deepEqual(parseOllamaCommand('ollama serve'), { action: 'start' });
  assert.deepEqual(parseOllamaCommand('启动本地模型'), { action: 'start' });
  assert.deepEqual(parseOllamaCommand('install ollama'), { action: 'install' });
  assert.deepEqual(parseOllamaCommand('停止 ollama'), { action: 'stop' });
  assert.deepEqual(parseOllamaCommand('ollama list'), { action: 'models' });
  assert.deepEqual(parseOllamaCommand('ollama pull qwen3:1.7b'), { action: 'pull', model: 'qwen3:1.7b' });
  assert.deepEqual(parseOllamaCommand('ollama rm qwen3:1.7b'), { action: 'rm', model: 'qwen3:1.7b' });
  assert.equal(parseOllamaCommand('ollama serve; id'), null);
  assert.equal(parseOllamaCommand('tell me about ollama serve'), null);
  assert.throws(() => parseOllamaCommand('ollama pull --insecure'), /Invalid local model name/);

  const sums = parseOllamaChecksums(
    `${'a'.repeat(64)}  ./${OLLAMA_LINUX_ASSET}\n${'b'.repeat(64)}  *other.tgz\n`,
  );
  assert.equal(sums.get(OLLAMA_LINUX_ASSET), 'a'.repeat(64));
  assert.equal(sums.get('other.tgz'), 'b'.repeat(64));
});

test('probeOllama validates tags responses and normalizes localhost origins', async () => {
  const requests = [];
  const good = await probeOllama('http://localhost.:8080/v1', {
    fetchFn: async url => {
      requests.push(url);
      return { ok: true, json: async () => ({ models: [] }) };
    },
  });
  assert.deepEqual(good, { running: true, origin: 'http://localhost:8080', models: [] });
  assert.deepEqual(requests, ['http://localhost:8080/api/tags']);

  let unsupportedPathFetched = false;
  assert.deepEqual(await probeOllama('http://127.0.0.1:11434/ollama/v1', {
    fetchFn: async () => {
      unsupportedPathFetched = true;
      return { ok: true, json: async () => ({ models: [] }) };
    },
  }), { running: false, origin: '', models: [] });
  assert.equal(unsupportedPathFetched, false);

  for (const json of [async () => '<html>ok</html>', async () => ({ status: 'ok' }), async () => null]) {
    const result = await probeOllama('http://127.0.0.1:11434/v1', {
      fetchFn: async () => ({ ok: true, json }),
    });
    assert.equal(result.running, false);
    assert.deepEqual(result.models, []);
  }
});

test('probeOllama preserves remote model metadata without inventing it', async () => {
  const result = await probeOllama('http://127.0.0.1:11434/v1', {
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ models: [
        { name: 'local:latest', size: 12 },
        { name: 'remote:latest', size: 0, remote_host: 'https://remote.example', remote_model: 'remote-model' },
        { name: 'partial:latest', remote_host: '', remote_model: 'remote-only' },
        { name: 'invalid:latest', remote_host: {}, remote_model: null },
      ] }),
    }),
  });
  assert.deepEqual(result.models, [
    { name: 'local:latest', size: 12 },
    { name: 'remote:latest', size: 0, remote_host: 'https://remote.example', remote_model: 'remote-model' },
    { name: 'partial:latest', size: 0, remote_host: '', remote_model: 'remote-only' },
    { name: 'invalid:latest', size: 0 },
  ]);
});

test('ollamaVersion prioritizes client diagnostics and falls back to stdout without mismatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-version-'));
  try {
    const outputs = [
      {
        stdout: 'ollama version is 0.5.12\n',
        stderr: 'Warning: client version is 0.6.3, server version is 0.5.12\n',
        expected: 'ollama version 0.6.3',
      },
      {
        stdout: 'ollama version is 0.5.12\n',
        stderr: 'Warning: unrelated startup notice\n',
        expected: 'ollama version 0.5.12',
      },
      {
        stdout: 'ollama version is 0.5.12\n',
        stderr: 'Warning: client version is unavailable; server version is 0.5.12\n',
        expected: '',
      },
    ];
    for (const { stdout, stderr, expected } of outputs) {
      let args;
      const version = await ollamaVersion('/protected/ollama', async (_bin, receivedArgs) => {
        args = receivedArgs;
        return { stdout, stderr };
      }, { paths: { baseDir: root, installDir: join(root, 'runtime') } });
      assert.deepEqual(args, ['--version']);
      assert.equal(version, expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('findOllamaBinary rejects binaries outside the protected runtime or unsafe system paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-bin-'));
  try {
    const baseDir = join(root, 'config');
    const installDir = join(baseDir, 'runtime');
    const runtimeBin = join(installDir, 'bin', 'ollama');
    const outsideBin = join(root, 'workspace', 'ollama');
    await mkdir(join(installDir, 'bin'), { recursive: true });
    await mkdir(join(root, 'workspace'), { recursive: true });
    await writeFile(runtimeBin, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(await findOllamaBinary({ paths: { baseDir, installDir }, candidates: [] }), runtimeBin);

    await rm(runtimeBin);
    await writeFile(outsideBin, '#!/bin/sh\n', { mode: 0o755 });
    await symlink(outsideBin, runtimeBin);
    assert.equal(await findOllamaBinary({ paths: { baseDir, installDir }, candidates: [] }), null);
    assert.equal(await findOllamaBinary({ paths: { baseDir, installDir }, candidates: [outsideBin] }), null);

    const linkBase = join(root, 'linked-config');
    await symlink(baseDir, linkBase);
    assert.equal(await findOllamaBinary({
      paths: { baseDir: linkBase, installDir: join(linkBase, 'runtime') },
      candidates: [],
    }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('installOllama verifies SHA-256, decompresses native zstd tarballs, and rejects tampering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-inst-'));
  try {
    const src = join(root, 'pkg');
    await mkdir(join(src, 'bin'), { recursive: true });
    await mkdir(join(src, 'lib', 'ollama'), { recursive: true });
    await writeFile(join(src, 'bin', 'ollama'), '#!/bin/sh\necho ollama version is 0.40.26\n', { mode: 0o755 });
    await writeFile(join(src, 'lib', 'ollama', 'libtest.so'), 'dummy');

    const rawTar = join(root, 'ollama.tar');
    await exec('/usr/bin/tar', ['-cf', rawTar, '-C', src, 'bin', 'lib']);
    const zstBytes = makeRawZstdFrame(await readFile(rawTar));
    const expectedSha = createHash('sha256').update(zstBytes).digest('hex');

    const paths = {
      installDir: join(root, 'home', '.local', 'share', 'agentos', 'ollama'),
      binLink: join(root, 'home', '.local', 'bin', 'ollama'),
      stateFile: join(root, 'home', '.config', 'agentos', 'ollama.json'),
      logFile: join(root, 'home', '.local', 'state', 'agentos', 'ollama.log'),
    };

    // SHA-256 mismatch rejects before extraction.
    const badArchive = join(root, 'bad.tar.zst');
    await writeFile(badArchive, zstBytes);
    await assert.rejects(
      extractVerifiedZstdTarball(badArchive, '0'.repeat(64), paths.installDir, paths.binLink),
      /SHA-256 mismatch/,
    );
    await assert.rejects(lstat(paths.installDir));

    // Full installOllama with mocked GitHub release + streaming zstd body.
    const fetchCalls = [];
    const mockFetch = async url => {
      fetchCalls.push(url);
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v0.40.26',
            assets: [
              {
                name: OLLAMA_LINUX_ASSET,
                size: zstBytes.length,
                browser_download_url: `https://github.com/ollama/ollama/releases/download/v0.40.26/${OLLAMA_LINUX_ASSET}`,
              },
              {
                name: OLLAMA_CHECKSUMS_ASSET,
                size: 120,
                browser_download_url: `https://github.com/ollama/ollama/releases/download/v0.40.26/${OLLAMA_CHECKSUMS_ASSET}`,
              },
            ],
          }),
        };
      }
      if (url.endsWith(OLLAMA_CHECKSUMS_ASSET)) {
        return { ok: true, text: async () => `${expectedSha}  ./${OLLAMA_LINUX_ASSET}\n` };
      }
      return {
        ok: true,
        headers: new Headers({ 'content-length': String(zstBytes.length) }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(zstBytes);
            controller.close();
          },
        }),
      };
    };

    const { createZstdDecompress } = await import('node:zlib');
    if (typeof createZstdDecompress !== 'function') {
      await assert.rejects(
        installOllama({ fetchFn: mockFetch, paths, platform: 'linux', arch: 'x64' }),
        /Node.js version with native zstd support/,
      );
      assert.equal(fetchCalls.length, 2);
      await assert.rejects(
        extractVerifiedZstdTarball(badArchive, expectedSha, paths.installDir, paths.binLink),
        /Node.js version with native zstd support/,
      );
      await assert.rejects(lstat(paths.installDir));
    } else {
      fetchCalls.length = 0;
      const installed = await installOllama({ fetchFn: mockFetch, paths, platform: 'linux', arch: 'x64' });
      assert.equal(fetchCalls.length, 3);
      assert.equal(installed.tag, 'v0.40.26');
      assert.equal(installed.sha256, expectedSha);
      assert.equal(await readlink(paths.binLink), join(paths.installDir, 'bin', 'ollama'));
      assert.equal((await stat(installed.bin)).mode & 0o111, 0o111);
      assert.equal(await readFile(join(paths.installDir, 'lib', 'ollama', 'libtest.so'), 'utf8'), 'dummy');

      const previousTarOptions = process.env.TAR_OPTIONS;
      const previousMarker = process.env.AGENTOS_TEST_INHERITED;
      process.env.TAR_OPTIONS = '--checkpoint=1';
      process.env.AGENTOS_TEST_INHERITED = 'must not reach tar';
      let tarSpawnOptions;
      const sanitizedInstallDir = join(root, 'sanitized-runtime');
      try {
        await extractVerifiedZstdTarball(badArchive, expectedSha, sanitizedInstallDir, null, {
          tarSpawnFn: (command, args, options) => {
            tarSpawnOptions = options;
            return spawn(command, args, options);
          },
        });
      } finally {
        if (previousTarOptions === undefined) delete process.env.TAR_OPTIONS;
        else process.env.TAR_OPTIONS = previousTarOptions;
        if (previousMarker === undefined) delete process.env.AGENTOS_TEST_INHERITED;
        else process.env.AGENTOS_TEST_INHERITED = previousMarker;
      }
      assert.deepEqual(tarSpawnOptions.env, { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' });
      assert.equal(await readFile(join(sanitizedInstallDir, 'lib', 'ollama', 'libtest.so'), 'utf8'), 'dummy');

      const userBinLink = join(root, 'home', '.local', 'bin', 'custom-ollama');
      await mkdir(join(root, 'home', '.local', 'bin'), { recursive: true });
      await writeFile(userBinLink, '#!/bin/sh\necho user wrapper\n', { mode: 0o755 });
      const separateInstallDir = join(root, 'separate-runtime');
      await extractVerifiedZstdTarball(badArchive, expectedSha, separateInstallDir, userBinLink);
      assert.equal(await readFile(userBinLink, 'utf8'), '#!/bin/sh\necho user wrapper\n');
      assert.equal(await readlink(paths.binLink), join(paths.installDir, 'bin', 'ollama'));

      const existingInstallDir = join(root, 'existing-runtime');
      await mkdir(existingInstallDir);
      await writeFile(join(existingInstallDir, 'sentinel'), 'keep runtime');
      await assert.rejects(
        extractVerifiedZstdTarball(badArchive, expectedSha, existingInstallDir, null, {
          renameFn: async (from, to) => {
            if (from === existingInstallDir) {
              const error = new Error('simulated backup failure');
              error.code = 'ENOSPC';
              throw error;
            }
            return rename(from, to);
          },
        }),
        /simulated backup failure/,
      );
      assert.equal(await readFile(join(existingInstallDir, 'sentinel'), 'utf8'), 'keep runtime');
      let retainedBackup;
      await assert.rejects(
        extractVerifiedZstdTarball(badArchive, expectedSha, existingInstallDir, null, {
          renameFn: async (from, to) => {
            if (from === existingInstallDir) {
              retainedBackup = to;
              return rename(from, to);
            }
            if (from === retainedBackup) throw new Error('simulated restore failure');
            if (to === existingInstallDir) throw new Error('simulated staging swap failure');
            return rename(from, to);
          },
        }),
        error => {
          assert.ok(error instanceof AggregateError);
          assert.ok(error.message.includes(retainedBackup));
          assert.ok(error.errors.some(cause => /simulated restore failure/.test(cause.message)));
          return true;
        },
      );
      assert.equal(await readFile(join(retainedBackup, 'sentinel'), 'utf8'), 'keep runtime');
      await assert.rejects(lstat(existingInstallDir), { code: 'ENOENT' });
      await rename(retainedBackup, existingInstallDir);
      const lockLoss = launchOllamaWorker(`
        const { rename, readFile } = await import('node:fs/promises');
        await extractVerifiedZstdTarball(${JSON.stringify(badArchive)}, ${JSON.stringify(expectedSha)}, ${JSON.stringify(existingInstallDir)}, null, {
          renameFn: async (from, to) => {
            await rename(from, to);
            if (from === ${JSON.stringify(existingInstallDir)}) {
              process.send({ backup: to });
              const children = (await readFile('/proc/' + process.pid + '/task/' + process.pid + '/children', 'utf8')).trim().split(/\\s+/).map(Number);
              if (children.length !== 1) throw new Error('Unexpected lock-holder count');
              process.kill(children[0], 'SIGKILL');
              const deadline = Date.now() + 2000;
              while ((await readFile('/proc/' + process.pid + '/task/' + process.pid + '/children', 'utf8')).trim() && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
              }
            }
          },
        });
      `);
      try {
        const { backup } = await lockLoss.message();
        assert.ok(backup);
        const { error } = await lockLoss.message();
        assert.match(error, /No rollback was attempted without the lock/);
        assert.ok(error.includes(backup));
        assert.equal(await readFile(join(backup, 'sentinel'), 'utf8'), 'keep runtime');
        await assert.rejects(lstat(existingInstallDir), { code: 'ENOENT' });
        assert.equal((await lockLoss.closed).code, 0);
      } finally {
        lockLoss.child.kill('SIGKILL');
        await lockLoss.closed;
      }
      const abortRecoveryDir = join(root, 'abort-recovery-runtime');
      await mkdir(abortRecoveryDir);
      await writeFile(join(abortRecoveryDir, 'sentinel'), 'keep runtime');
      const abortThenLockLoss = launchOllamaWorker(`
        const { rename, rm, readFile } = await import('node:fs/promises');
        const controller = new AbortController();
        let backup;
        await extractVerifiedZstdTarball(${JSON.stringify(badArchive)}, ${JSON.stringify(expectedSha)}, ${JSON.stringify(abortRecoveryDir)}, null, {
          signal: controller.signal,
          renameFn: async (from, to) => {
            await rename(from, to);
            if (from === ${JSON.stringify(abortRecoveryDir)}) {
              backup = to;
              process.send({ backup });
            } else if (from === backup) {
              process.send({ unsafeRestore: true });
            } else if (to === ${JSON.stringify(abortRecoveryDir)}) {
              controller.abort(new Error('caller aborted before lock loss'));
            }
          },
          rmFn: async (path, options) => {
            await rm(path, options);
            const children = (await readFile('/proc/' + process.pid + '/task/' + process.pid + '/children', 'utf8')).trim().split(/\\s+/).map(Number);
            if (children.length !== 1) throw new Error('Unexpected lock-holder count');
            process.kill(children[0], 'SIGKILL');
            const deadline = Date.now() + 2000;
            while ((await readFile('/proc/' + process.pid + '/task/' + process.pid + '/children', 'utf8')).trim() && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 10));
            }
          },
        });
      `);
      try {
        const { backup } = await abortThenLockLoss.message();
        assert.ok(backup);
        const { error } = await abortThenLockLoss.message();
        assert.match(error, /lock was lost during rollback; recovery stopped/);
        assert.ok(error.includes(backup));
        assert.equal(await readFile(join(backup, 'sentinel'), 'utf8'), 'keep runtime');
        await assert.rejects(lstat(abortRecoveryDir), { code: 'ENOENT' });
        assert.equal((await abortThenLockLoss.closed).code, 0);
      } finally {
        abortThenLockLoss.child.kill('SIGKILL');
        await abortThenLockLoss.closed;
      }
    }

    // Rejects unexpected download origin, path traversal, and disallowed redirect hops.
    const evilFetch = async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v0.40.26',
        assets: [
          { name: OLLAMA_LINUX_ASSET, browser_download_url: 'https://evil.example/ollama.tar.zst' },
          { name: OLLAMA_CHECKSUMS_ASSET, browser_download_url: 'https://evil.example/sha256sum.txt' },
        ],
      }),
    });
    await assert.rejects(
      installOllama({ fetchFn: evilFetch, paths, platform: 'linux', arch: 'x64' }),
      /unexpected Ollama asset URL/,
    );
    const redirectEvilFetch = async url => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v0.40.26',
            assets: [
              { name: OLLAMA_LINUX_ASSET, browser_download_url: `https://github.com/ollama/ollama/releases/download/v0.40.26/${OLLAMA_LINUX_ASSET}` },
              { name: OLLAMA_CHECKSUMS_ASSET, browser_download_url: `https://github.com/ollama/ollama/releases/download/v0.40.26/${OLLAMA_CHECKSUMS_ASSET}` },
            ],
          }),
        };
      }
      return { status: 302, ok: false, headers: new Headers({ location: 'https://attacker.invalid/sha256sum.txt' }) };
    };
    await assert.rejects(
      installOllama({ fetchFn: redirectEvilFetch, paths, platform: 'linux', arch: 'x64' }),
      /disallowed download redirect target/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('installOllama checks runtime use under lock before making network requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-preflight-'));
  const paths = {
    baseDir: root,
    installDir: join(root, 'runtime'),
    stateDir: join(root, 'state'),
  };
  const identity = await readProcIdentity(process.pid);
  assert.ok(identity?.argv.at(-1));
  let fetchCalls = 0;
  try {
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(join(paths.stateDir, 'server-active.json'), JSON.stringify({
      pid: process.pid,
      startTime: identity.startTime,
      bin: identity.exe,
      runtimeDir: paths.installDir,
      matchArgv: identity.argv.at(-1),
      origin: 'http://127.0.0.1:11434',
    }));
    await assert.rejects(
      installOllama({
        fetchFn: async () => { fetchCalls++; throw new Error('network request should not occur'); },
        paths,
        platform: 'linux',
        arch: 'x64',
      }),
      /runtime is in use/,
    );
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('startOllama, ollamaStatus, and stopOllama manage a real loopback process with PID identity checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-proc-'));
  const previousProxy = process.env.HTTPS_PROXY;
  const previousModels = process.env.OLLAMA_MODELS;
  const previousCudaDevices = process.env.CUDA_VISIBLE_DEVICES;
  const previousRocrDevices = process.env.ROCR_VISIBLE_DEVICES;
  const previousNoCloud = process.env.OLLAMA_NO_CLOUD;
  let baseUrl;
  let paths;
  try {
    // Pick a free ephemeral loopback port.
    const probeServer = createServer();
    await new Promise(resolveListen => probeServer.listen(0, '127.0.0.1', resolveListen));
    const { port } = probeServer.address();
    await new Promise(resolveClose => probeServer.close(resolveClose));
    baseUrl = `http://127.0.0.1:${port}/v1`;

    const mockScript = join(root, 'mock-ollama.mjs');
    await writeFile(mockScript, `
      import { createServer } from 'node:http';
      import { mkdirSync, writeFileSync } from 'node:fs';
      mkdirSync(process.env.HOME, { recursive: true });
      writeFileSync(process.env.HOME + '/environment.json', JSON.stringify({
        home: process.env.HOME,
        models: process.env.OLLAMA_MODELS || '',
        httpsProxy: process.env.HTTPS_PROXY || '',
        cwd: process.cwd(),
        cudaVisibleDevices: process.env.CUDA_VISIBLE_DEVICES || '',
        rocrVisibleDevices: process.env.ROCR_VISIBLE_DEVICES || '',
        noCloud: process.env.OLLAMA_NO_CLOUD,
      }));
      const [host, p] = (process.env.OLLAMA_HOST || '127.0.0.1:${port}').split(':');
      const server = createServer((req, res) => {
        if (req.url === '/api/tags') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'qwen3:1.7b', size: 1200000000 }] }));
          return;
        }
        res.writeHead(404).end();
      });
      server.listen(Number(p), host);
      process.on('SIGTERM', () => server.close(() => process.exit(0)));
    `);

    paths = {
      baseDir: join(root, 'config', 'ollama'),
      installDir: join(root, 'config', 'ollama', 'runtime'),
      binLink: join(root, 'bin', 'ollama'),
      stateDir: join(root, 'config', 'ollama', 'state'),
      logFile: join(root, 'config', 'ollama', 'server.log'),
    };
    const modelsDir = join(paths.baseDir, 'models');
    await mkdir(modelsDir, { recursive: true });
    process.env.HTTPS_PROXY = 'http://proxy.example:3128';
    process.env.OLLAMA_MODELS = modelsDir;
    process.env.CUDA_VISIBLE_DEVICES = '2,5';
    process.env.ROCR_VISIBLE_DEVICES = '3';
    process.env.OLLAMA_NO_CLOUD = '1';

    const outsideModels = join(root, 'workspace-models');
    process.env.OLLAMA_MODELS = outsideModels;
    let versionEnv;
    assert.equal(
      await ollamaVersion(process.execPath, async (_bin, _args, options) => {
        versionEnv = options.env;
        return { stdout: 'ollama version 0.0.0', stderr: 'Warning: server version 9.9.9 is unrelated' };
      }, { paths }),
      'ollama version 0.0.0',
    );
    assert.equal(versionEnv.HOME, join(paths.baseDir, 'home'));
    assert.equal(versionEnv.OLLAMA_MODELS, undefined);

    process.env.OLLAMA_MODELS = outsideModels;
    await assert.rejects(
      startOllama(baseUrl, { paths, binOverride: process.execPath }),
      /OLLAMA_MODELS must be an existing directory inside the protected AgentOS data directory/,
    );
    process.env.OLLAMA_MODELS = modelsDir;

    const hugeLogPath = join(root, 'huge-server.log');
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.pid = process.pid;
      child.unref = () => {};
      setImmediate(async () => {
        await writeFile(hugeLogPath, `${'x'.repeat(1024 * 1024)}\nfinal log line\n`);
        child.emit('exit', 1);
      });
      return child;
    };
    await assert.rejects(
      startOllama(baseUrl, {
        paths: { ...paths, logFile: hugeLogPath },
        binOverride: process.execPath,
        spawnFn: fakeSpawn,
      }),
      error => {
        assert.match(error.message, /final log line/);
        assert.ok(error.message.length < 9000);
        assert.doesNotMatch(error.message, /^x/);
        return true;
      },
    );

    let unverifiedSignals = 0;
    await assert.rejects(startOllama(baseUrl, {
      paths,
      binOverride: process.execPath,
      spawnFn: () => {
        const child = new EventEmitter();
        child.pid = 2147483647;
        child.unref = () => {};
        child.kill = () => {
          unverifiedSignals++;
          setImmediate(() => child.emit('close', 0));
          return true;
        };
        return child;
      },
    }), error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /could not be safely terminated/);
      assert.ok(error.errors.some(cause => /no signal was sent/.test(cause.message)));
      return true;
    });
    assert.equal(unverifiedSignals, 0);

    // Spawn error (ENOENT) rejects cleanly instead of crashing the process.
    await assert.rejects(
      startOllama(baseUrl, { paths, binOverride: join(root, 'no-such-binary') }),
      /Failed to start Ollama/,
    );

    const started = await startOllama(baseUrl, {
      paths,
      binOverride: process.execPath,
      serveArgs: [mockScript],
      matchArgv: mockScript,
    });
    assert.equal(started.alreadyRunning, false);
    assert.equal(started.managed, true);
    assert.equal(started.models[0].name, 'qwen3:1.7b');
    assert.deepEqual(JSON.parse(await readFile(join(paths.baseDir, 'home', 'environment.json'), 'utf8')), {
      home: join(paths.baseDir, 'home'),
      models: modelsDir,
      httpsProxy: 'http://proxy.example:3128',
      cwd: join(paths.baseDir, 'home'),
      cudaVisibleDevices: '2,5',
      rocrVisibleDevices: '3',
      noCloud: '1',
    });

    // Second start is idempotent and does not spawn a duplicate process.
    const again = await startOllama(baseUrl, { paths, binOverride: process.execPath, serveArgs: [mockScript], matchArgv: mockScript });
    assert.equal(again.alreadyRunning, true);

    const st = await ollamaStatus(baseUrl, { paths });
    assert.equal(st.running, true);
    assert.equal(st.managed, true);
    assert.equal(st.pid, started.pid);
    assert.equal(st.models.length, 1);

    // Stopping a different endpoint does not stop the running managed server.
    const otherStop = await stopOllama(`http://127.0.0.1:${port === 65535 ? 65534 : port + 1}/v1`, { paths });
    assert.equal(otherStop.stopped, false);
    assert.equal((await probeOllama(baseUrl)).running, true);

    // Stop terminates the verified process and removes the endpoint state file.
    const stopped = await stopOllama(baseUrl, { paths });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.pid, started.pid);
    assert.equal((await probeOllama(baseUrl)).running, false);

    // Stale/mismatched PID record is safely discarded without signalling another process.
    const explicitPaths = { ...paths, stateFile: join(root, 'config', 'stale.json') };
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(explicitPaths.stateFile, JSON.stringify({ pid: process.pid, startTime: '0', bin: '/nonexistent/ollama', origin: `http://127.0.0.1:${port}` }), { mode: 0o600 });
    const stale = await stopOllama(baseUrl, { paths: explicitPaths });
    assert.equal(stale.stopped, false);
    assert.match(stale.message, /stale PID/);
    await assert.rejects(lstat(explicitPaths.stateFile));

    const externalServer = createServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ models: [] }));
    });
    await new Promise(resolveListen => externalServer.listen(port, '127.0.0.1', resolveListen));
    const externalStalePath = { ...paths, stateFile: join(root, 'config', 'external-stale.json') };
    await writeFile(externalStalePath.stateFile, JSON.stringify({
      pid: process.pid,
      startTime: '0',
      bin: '/nonexistent/ollama',
      origin: new URL(baseUrl).origin,
    }), { mode: 0o600 });
    try {
      const externalStale = await stopOllama(baseUrl, { paths: externalStalePath });
      assert.equal(externalStale.stopped, false);
      assert.equal(externalStale.external, true);
      assert.match(externalStale.message, /not started by AgentOS/);
      await assert.rejects(lstat(externalStalePath.stateFile), { code: 'ENOENT' });
      assert.equal((await probeOllama(baseUrl)).running, true);
    } finally {
      await new Promise(resolveClose => externalServer.close(resolveClose));
    }
  } finally {
    if (previousProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previousProxy;
    if (previousModels === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = previousModels;
    if (previousCudaDevices === undefined) delete process.env.CUDA_VISIBLE_DEVICES;
    else process.env.CUDA_VISIBLE_DEVICES = previousCudaDevices;
    if (previousRocrDevices === undefined) delete process.env.ROCR_VISIBLE_DEVICES;
    else process.env.ROCR_VISIBLE_DEVICES = previousRocrDevices;
    if (previousNoCloud === undefined) delete process.env.OLLAMA_NO_CLOUD;
    else process.env.OLLAMA_NO_CLOUD = previousNoCloud;
    if (baseUrl && paths) await stopOllama(baseUrl, { paths });
    await rm(root, { recursive: true, force: true });
  }
});

test('start and stop retain live records when process identity is unverifiable and never signal a different executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-identity-'));
  const paths = {
    baseDir: root,
    installDir: join(root, 'runtime'),
    stateDir: join(root, 'state'),
  };
  const baseUrl = 'http://127.0.0.1:11434/v1';
  const origin = new URL(baseUrl).origin;
  const stateFile = stateFileForEndpoint(paths, origin);
  const child = spawn(process.execPath, [
    '-e',
    'process.on("SIGTERM", () => process.stdout.write("SIGTERM\\n")); setInterval(() => {}, 1000);',
    'serve',
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  let signaled = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { signaled += chunk; });
  const closed = new Promise(resolveClose => child.once('close', resolveClose));
  try {
    await new Promise((resolveSpawn, rejectSpawn) => {
      child.once('spawn', resolveSpawn);
      child.once('error', rejectSpawn);
    });
    let identity;
    const deadline = Date.now() + 2000;
    while (!identity && Date.now() < deadline) {
      identity = await readProcIdentity(child.pid);
      if (!identity) await delay(20);
    }
    assert.ok(identity?.exe);
    await mkdir(paths.stateDir, { recursive: true });

    const unverifiedRecord = {
      pid: child.pid,
      startTime: identity.startTime,
      matchArgv: 'serve',
      origin,
      runtimeDir: paths.installDir,
    };
    await writeFile(stateFile, JSON.stringify(unverifiedRecord));
    await assert.rejects(startOllama(baseUrl, { paths, fetchFn: async () => ({ ok: false }) }), /identity.*retained/i);
    await assert.rejects(stopOllama(baseUrl, { paths, fetchFn: async () => ({ ok: false }) }), /identity.*retained/i);
    assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).pid, child.pid);
    assert.equal((await readProcIdentity(child.pid))?.startTime, identity.startTime);
    let fetchCalls = 0;
    await assert.rejects(installOllama({
      fetchFn: async () => { fetchCalls++; throw new Error('unexpected network request'); },
      paths,
      platform: 'linux',
      arch: 'x64',
    }), /identity.*retained/i);
    assert.equal(fetchCalls, 0);

    await writeFile(stateFile, JSON.stringify({ ...unverifiedRecord, bin: '/different/ollama' }));
    const stopped = await stopOllama(baseUrl, { paths, fetchFn: async () => ({ ok: false }) });
    assert.equal(stopped.stopped, false);
    await delay(50);
    assert.equal(signaled, '');
    assert.ok(await readProcIdentity(child.pid));
    await assert.rejects(lstat(stateFile), { code: 'ENOENT' });
  } finally {
    child.kill('SIGKILL');
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

test('stopOllama rejects malformed PID records without passing unsafe PIDs to process.kill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-invalid-pid-'));
  const endpoint = 'http://127.0.0.1:11434/v1';
  const origin = new URL(endpoint).origin;
  const originalKill = process.kill;
  process.kill = function (pid, signal) {
    assert.ok(Number.isSafeInteger(pid) && pid > 1, `unsafe PID passed to process.kill: ${pid}`);
    return originalKill.call(process, pid, signal);
  };
  try {
    for (const [index, pid] of [-1, 0, 1, 1.5, Number.MAX_SAFE_INTEGER + 1].entries()) {
      const stateFile = join(root, `malformed-${index}.json`);
      const paths = {
        baseDir: root,
        installDir: join(root, 'runtime'),
        stateFile,
      };
      await writeFile(stateFile, JSON.stringify({
        pid,
        startTime: '123',
        bin: '/not/ollama',
        origin,
      }));
      const result = await stopOllama(endpoint, { paths, fetchFn: async () => ({ ok: false }) });
      assert.equal(result.stopped, false);
      assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).pid, pid);
    }
  } finally {
    process.kill = originalKill;
    await rm(root, { recursive: true, force: true });
  }
});

test('stopOllama treats zombies as exited when executable identity is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-zombie-'));
  const endpoint = 'http://127.0.0.1:11434/v1';
  const origin = new URL(endpoint).origin;
  const stateFile = join(root, 'server-zombie.json');
  const shell = spawn('/bin/sh', ['-c', 'sleep 0.1 & echo $!; kill -STOP "$$"; wait'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const shellClosed = new Promise(resolveClose => shell.once('close', resolveClose));
  let childPid;
  let zombieStartTime;
  try {
    childPid = await new Promise((resolvePid, rejectPid) => {
      let output = '';
      const timer = setTimeout(() => rejectPid(new Error('Timed out waiting for zombie child PID.')), 2000);
      shell.stdout.setEncoding('utf8');
      shell.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/^\s*(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolvePid(Number(match[1]));
        }
      });
      shell.once('error', error => {
        clearTimeout(timer);
        rejectPid(error);
      });
    });
    let identity;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      identity = await readProcIdentity(childPid);
      if (identity?.state === 'Z') break;
      await delay(20);
    }
    assert.equal(identity?.state, 'Z');
    zombieStartTime = identity.startTime;
    await writeFile(stateFile, JSON.stringify({
      pid: childPid,
      startTime: identity.startTime,
      bin: '/usr/bin/sleep',
      origin,
    }));
    const result = await stopOllama(endpoint, {
      paths: { baseDir: root, installDir: join(root, 'runtime'), stateFile },
      fetchFn: async () => ({ ok: false }),
    });
    assert.equal(result.stopped, false);
    await assert.rejects(lstat(stateFile), { code: 'ENOENT' });
  } finally {
    shell.kill('SIGCONT');
    let closeTimer;
    let shellExited = await Promise.race([
      shellClosed.then(() => true),
      new Promise(resolveTimeout => {
        closeTimer = setTimeout(() => resolveTimeout(false), 1500);
      }),
    ]);
    clearTimeout(closeTimer);
    if (!shellExited) {
      shell.kill('SIGTERM');
      let termTimer;
      shellExited = await Promise.race([
        shellClosed.then(() => true),
        new Promise(resolveTimeout => {
          termTimer = setTimeout(() => resolveTimeout(false), 500);
        }),
      ]);
      clearTimeout(termTimer);
    }
    if (!shellExited) shell.kill('SIGKILL');
    await shellClosed;
    if (childPid && zombieStartTime) {
      const reapDeadline = Date.now() + 1000;
      let remaining = await readProcIdentity(childPid);
      while (remaining?.startTime === zombieStartTime && Date.now() < reapDeadline) {
        await delay(20);
        remaining = await readProcIdentity(childPid);
      }
      assert.notEqual(remaining?.startTime, zombieStartTime, 'the resumed shell should reap its zombie child');
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('model operations use the running loopback Ollama API without forwarding credentials', async () => {
  const baseUrl = 'http://127.0.0.1:11434/v1';
  const textEncoder = new TextEncoder();
  const stream = (...chunks) => new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(textEncoder.encode(chunk));
      controller.close();
    },
  });
  const requests = [];
  const fetchFn = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
    if (url.endsWith('/api/pull')) {
      return {
        ok: true,
        body: stream(
          '{"status":"pulling manifest"}\n{"status":"pull',
          'ing layer","completed":1024,"total":2048}\n{"status":"success"}',
        ),
      };
    }
    if (url.endsWith('/api/delete')) return { ok: true, body: stream('') };
    throw new Error(`Unexpected Ollama request: ${url}`);
  };
  const statuses = [];
  let binaryLookups = 0;
  const pulled = await pullOllamaModel('qwen3:1.7b', baseUrl, {
    fetchFn,
    findBinaryFn: async () => {
      binaryLookups++;
      return '/unused/local/ollama';
    },
    onStatus: status => statuses.push(status),
  });
  assert.equal(pulled.model, 'qwen3:1.7b');
  assert.equal(binaryLookups, 0);
  const pullRequest = requests.find(request => request.url.endsWith('/api/pull'));
  assert.equal(pullRequest.options.method, 'POST');
  assert.deepEqual(JSON.parse(pullRequest.options.body), { model: 'qwen3:1.7b', stream: true });
  assert.equal(pullRequest.options.redirect, 'error');
  assert.equal(pullRequest.options.credentials, 'omit');
  assert.deepEqual(Object.keys(pullRequest.options.headers).sort(), ['Accept', 'Content-Type'].sort());
  assert.ok(statuses.some(status => status.includes('pulling layer')));
  assert.ok(statuses.some(status => status.includes('success')));

  const removed = await removeOllamaModel('qwen3:1.7b', baseUrl, { fetchFn });
  assert.equal(removed.model, 'qwen3:1.7b');
  const deleteRequest = requests.find(request => request.url.endsWith('/api/delete'));
  assert.equal(deleteRequest.options.method, 'DELETE');
  assert.deepEqual(JSON.parse(deleteRequest.options.body), { model: 'qwen3:1.7b' });
  assert.equal(deleteRequest.options.redirect, 'error');
  assert.equal(deleteRequest.options.credentials, 'omit');

  let deletedWhenStopped = false;
  await assert.rejects(removeOllamaModel('qwen3:1.7b', baseUrl, {
    fetchFn: async url => {
      if (url.endsWith('/api/tags')) return { ok: false };
      deletedWhenStopped = true;
      throw new Error('delete must not be attempted while stopped');
    },
  }), /not running.*Run \/local start/);
  assert.equal(deletedWhenStopped, false);

  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    fetchFn: async url => {
      if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
      return { ok: true, body: stream('not-json\n') };
    },
    findBinaryFn: async () => '/unused/local/ollama',
  }), /malformed progress data/);

  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    fetchFn: async url => {
      if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
      return { ok: true, body: stream(`${'x'.repeat(16 * 1024 + 1)}`) };
    },
  }), /progress record exceeded the size limit/);

  await assert.rejects(removeOllamaModel('qwen3:1.7b', baseUrl, {
    fetchFn: async url => {
      if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
      return { ok: true, body: stream('{"error":"model not found"}') };
    },
  }), /model not found/);

  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(removeOllamaModel('qwen3:1.7b', baseUrl, {
      deleteTimeoutMs: 20,
      fetchFn: async (url, { signal }) => {
        if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    }), { name: 'TimeoutError' });
  } finally {
    clearTimeout(keepAlive);
  }

  const controller = new AbortController();
  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    signal: controller.signal,
    fetchFn: async url => {
      if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
      setTimeout(() => controller.abort(new Error('pull cancelled')), 10);
      return { ok: true, body: new ReadableStream({ start() {} }) };
    },
  }), /pull cancelled/);

  await assert.rejects(pullOllamaModel('qwen3:1.7b', 'https://example.com/v1', {
    fetchFn: async () => { throw new Error('non-loopback endpoint must not be fetched'); },
  }), /loopback http:\/\/ endpoint/);

  const abortedProbe = new AbortController();
  const probeAbortError = new Error('probe cancelled');
  abortedProbe.abort(probeAbortError);
  let binaryLookedUpAfterAbort = false;
  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    signal: abortedProbe.signal,
    fetchFn: async (_url, { signal }) => {
      signal.throwIfAborted();
      return { ok: true, json: async () => ({ models: [] }) };
    },
    findBinaryFn: async () => {
      binaryLookedUpAfterAbort = true;
      return null;
    },
  }), error => error === probeAbortError);
  assert.equal(binaryLookedUpAfterAbort, false);
  await assert.rejects(removeOllamaModel('qwen3:1.7b', baseUrl, {
    signal: abortedProbe.signal,
    fetchFn: async (_url, { signal }) => {
      signal.throwIfAborted();
      return { ok: true, json: async () => ({ models: [] }) };
    },
  }), error => error === probeAbortError);
});

test('pull auto-starts a stopped server and preserves CLI output, exit and cancellation', async () => {
  const baseUrl = 'http://127.0.0.1:11435/v1';
  const paths = { installDir: '/test/ollama/runtime' };
  const env = { OLLAMA_HOST: '127.0.0.1:11435' };
  const statuses = [];
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push(['probe', url, options.signal]);
    return { ok: false };
  };
  const options = {
    paths,
    fetchFn,
    onStatus: message => statuses.push(message),
    findBinaryFn: async received => {
      assert.equal(received.paths, paths);
      calls.push(['find']);
      return '/test/ollama';
    },
    startFn: async (url, received) => {
      assert.equal(received.paths, paths);
      assert.equal(received.fetchFn, fetchFn);
      calls.push(['start', url, received.signal]);
      return { alreadyRunning: false };
    },
    childEnvironmentFn: async (receivedPaths, bin, host) => {
      assert.equal(receivedPaths, paths);
      assert.equal(bin, '/test/ollama');
      assert.equal(host, '127.0.0.1:11435');
      return env;
    },
  };
  const makeChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  };
  const success = await pullOllamaModel('qwen3:1.7b', baseUrl, {
    ...options,
    spawnFn: (bin, args, received) => {
      assert.equal(bin, '/test/ollama');
      assert.deepEqual(args, ['pull', 'qwen3:1.7b']);
      assert.deepEqual(received.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(received.env, env);
      const child = makeChild();
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('downloading layer\r'));
        child.emit('close', 0);
      });
      return child;
    },
  });
  assert.equal(success.model, 'qwen3:1.7b');
  assert.deepEqual(calls.map(call => call[0]), ['probe', 'find', 'start']);
  assert.equal(calls[2][1], baseUrl);
  assert.ok(statuses.some(message => message.includes('Starting local Ollama')));
  assert.ok(statuses.some(message => message.includes('downloading layer')));

  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    ...options,
    spawnFn: (_bin, _args, received) => {
      return spawn(process.execPath, ['-e', 'process.stderr.write("model not found\\n"); process.exitCode = 1'], received);
    },
  }), /ollama pull qwen3:1\.7b failed \(exit 1\).*model not found/);

  const controller = new AbortController();
  const abortReason = new Error('CLI pull aborted');
  let cancelledChildClosed;
  await assert.rejects(pullOllamaModel('qwen3:1.7b', baseUrl, {
    ...options,
    signal: controller.signal,
    spawnFn: (_bin, _args, received) => {
      assert.equal(received.signal, controller.signal);
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], received);
      cancelledChildClosed = new Promise(resolve => child.once('close', (_code, signal) => resolve(signal)));
      child.once('spawn', () => controller.abort(abortReason));
      return child;
    },
  }), error => error.name === 'AbortError' && error.cause === abortReason);
  assert.equal(await cancelledChildClosed, 'SIGTERM');
  assert.equal(calls.at(-1)[2], controller.signal);
});

test('extractVerifiedZstdTarball handles early tar EOF close while still rejecting tar and zstd errors', async () => {
  if (typeof (await import('node:zlib')).createZstdDecompress !== 'function') return;
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-eof-'));
  try {
    const src = join(root, 'pkg');
    await mkdir(join(src, 'bin'), { recursive: true });
    await writeFile(join(src, 'bin', 'ollama'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const tarPath = join(root, 'pkg.tar');
    await exec('/usr/bin/tar', ['-cf', tarPath, '-C', src, 'bin']);
    // Pad past the kernel pipe buffer so GNU tar exits 0 on EOF markers before zstd finishes writing.
    const paddedTar = Buffer.concat([await readFile(tarPath), Buffer.alloc(256 * 1024)]);
    const zstBytes = makeRawZstdFrame(paddedTar);
    const archive = join(root, 'padded.tar.zst');
    await writeFile(archive, zstBytes);
    const sha = createHash('sha256').update(zstBytes).digest('hex');

    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      extractVerifiedZstdTarball(archive, sha, join(root, `out-${i}`), null)));
    assert.equal(await readFile(join(root, 'out-0', 'bin', 'ollama'), 'utf8'), '#!/bin/sh\necho ok\n');

    // Non-zero tar exit still surfaces the tar error rather than an AbortError.
    await assert.rejects(
      extractVerifiedZstdTarball(archive, sha, join(root, 'tar-fail'), null, {
        tarSpawnFn: (_cmd, _args, opts) => spawn(
          process.execPath,
          ['-e', 'process.stderr.write("bad header\\n"); process.exit(2);'],
          opts,
        ),
      }),
      /tar extraction failed \(exit 2\): bad header/,
    );

    // Late zstd corruption inside the same frame after the valid 128 KiB tar block (where tar
    // exits 0 early): mark block 1 with RFC 8878 reserved block type 3 so libzstd deterministically
    // emits ZSTD_error_corruption_detected across Node 22+ and leaves installDir untouched.
    const lateCorrupt = Buffer.from(zstBytes);
    lateCorrupt[9 + 3 + 128 * 1024] |= 0x06;
    const corruptPath = join(root, 'late-corrupt.tar.zst');
    const corruptOut = join(root, 'corrupt-out');
    await writeFile(corruptPath, lateCorrupt);
    const corruptSha = createHash('sha256').update(lateCorrupt).digest('hex');
    let tarExitCode = null;
    await assert.rejects(
      extractVerifiedZstdTarball(corruptPath, corruptSha, corruptOut, null, {
        tarSpawnFn: (cmd, args, opts) => {
          const child = spawn(cmd, args, opts);
          child.once('close', code => { tarExitCode = code; });
          return child;
        },
      }),
      error => error?.code === 'ZSTD_error_corruption_detected',
    );
    assert.equal(tarExitCode, 0);
    await assert.rejects(lstat(corruptOut), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
