import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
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
  startOllama,
  stopOllama,
} from '../tui/ollama.js';

const exec = promisify(execFile);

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

  for (const json of [async () => '<html>ok</html>', async () => ({ status: 'ok' }), async () => null]) {
    const result = await probeOllama('http://127.0.0.1:11434/v1', {
      fetchFn: async () => ({ ok: true, json }),
    });
    assert.equal(result.running, false);
    assert.deepEqual(result.models, []);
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

test('startOllama, ollamaStatus, and stopOllama manage a real loopback process with PID identity checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-ollama-proc-'));
  const previousProxy = process.env.HTTPS_PROXY;
  const previousModels = process.env.OLLAMA_MODELS;
  try {
    // Pick a free ephemeral loopback port.
    const probeServer = createServer();
    await new Promise(resolveListen => probeServer.listen(0, '127.0.0.1', resolveListen));
    const { port } = probeServer.address();
    await new Promise(resolveClose => probeServer.close(resolveClose));
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const mockScript = join(root, 'mock-ollama.mjs');
    await writeFile(mockScript, `
      import { createServer } from 'node:http';
      import { mkdirSync, writeFileSync } from 'node:fs';
      mkdirSync(process.env.HOME, { recursive: true });
      writeFileSync(process.env.HOME + '/environment.json', JSON.stringify({
        home: process.env.HOME,
        models: process.env.OLLAMA_MODELS || '',
        httpsProxy: process.env.HTTPS_PROXY || '',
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

    const paths = {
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

    const outsideModels = join(root, 'workspace-models');
    process.env.OLLAMA_MODELS = outsideModels;
    let versionEnv;
    assert.equal(
      await ollamaVersion(process.execPath, async (_bin, _args, options) => {
        versionEnv = options.env;
        return { stdout: 'ollama version 0.0.0', stderr: '' };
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
  } finally {
    if (previousProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previousProxy;
    if (previousModels === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = previousModels;
    await rm(root, { recursive: true, force: true });
  }
});
