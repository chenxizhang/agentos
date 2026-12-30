import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { zstdCompressSync } from 'node:zlib';
import {
  OLLAMA_CHECKSUMS_ASSET,
  OLLAMA_LINUX_ASSET,
  extractVerifiedZstdTarball,
  installOllama,
  isLoopbackOllamaUrl,
  ollamaEndpointInfo,
  ollamaStatus,
  parseOllamaChecksums,
  parseOllamaCommand,
  parseOllamaModel,
  probeOllama,
  startOllama,
  stopOllama,
} from '../tui/ollama.js';

const exec = promisify(execFile);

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
    const zstBytes = zstdCompressSync(await readFile(rawTar));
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
    const mockFetch = async url => {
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

    const installed = await installOllama({ fetchFn: mockFetch, paths, platform: 'linux', arch: 'x64' });
    assert.equal(installed.tag, 'v0.40.26');
    assert.equal(installed.sha256, expectedSha);
    assert.equal(await readlink(paths.binLink), join(paths.installDir, 'bin', 'ollama'));
    assert.equal((await stat(installed.bin)).mode & 0o111, 0o111);
    assert.equal(await readFile(join(paths.installDir, 'lib', 'ollama', 'libtest.so'), 'utf8'), 'dummy');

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
    await rm(root, { recursive: true, force: true });
  }
});
