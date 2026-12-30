import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CheckpointStore } from '../tui/checkpoint.js';
import { addMemory, clearMemory, forgetMemory, loadEntries, memoryFile, memoryPrompt, searchMemory } from '../tui/memory.js';
import { normalizeWindowsPaths } from '../tui/paths.js';
import { DEFAULTS, loadPrefs, maskApiKey, normalizeProvider, parseProviderBaseUrl, parseProviderModel, providerBoundaryChanged, redactProviderInput, savePrefs, switchProviderMode, updateProviderProfile } from '../tui/prefs.js';
import { listAllTasks, stopUserTimer } from '../tui/tasks.js';
import { Terminal } from '../tui/terminal.js';
import { appVersion, applyUpdate, bundledVersion, checkSdkVersion, currentVersion, installOverlayFromTarball, loadedVersion, parseChecksums, rollbackOverlay, sdkVersion, selectedVersion, verifySha256 } from '../tui/update.js';

const exec = promisify(execFile);

test('CheckpointStore snapshots and restores modified, deleted, and newly created files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-cp-'));
  const work = join(root, 'work');
  const store = join(root, 'store');
  try {
    await exec('/bin/mkdir', ['-p', work]);
    await writeFile(join(work, 'keep.txt'), 'v1\n');
    await writeFile(join(work, 'del.txt'), 'original\n');
    const cp = new CheckpointStore(work, store);
    const snap = await cp.snapshot('Initial turn');
    assert.equal(snap.label, 'Initial turn');

    await writeFile(join(work, 'keep.txt'), 'v2\n');
    await rm(join(work, 'del.txt'));
    await writeFile(join(work, 'extra.txt'), 'new file\n');

    const plan = await cp.previewRestore(snap.id);
    assert.deepEqual(plan.modified, ['keep.txt']);
    assert.deepEqual(plan.restore, ['del.txt']);
    assert.deepEqual(plan.remove, ['extra.txt']);

    await cp.restore(snap.id);
    assert.equal(await readFile(join(work, 'keep.txt'), 'utf8'), 'v1\n');
    assert.equal(await readFile(join(work, 'del.txt'), 'utf8'), 'original\n');
    await assert.rejects(readFile(join(work, 'extra.txt'), 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prefs persist valid values and fall back to defaults on invalid entries', async () => {
  assert.equal(DEFAULTS.permission, 'yolo');
  assert.equal(DEFAULTS.harness, 'freehand');
  assert.equal(DEFAULTS.provider.mode, 'cloud');
  const dir = await mkdtemp(join(tmpdir(), 'agentos-prefs-'));
  const file = join(dir, 'prefs.json');
  try {
    assert.deepEqual(await loadPrefs(file), DEFAULTS);
    // Existing prefs files without provider stay on cloud mode when upgraded.
    await writeFile(file, '{"permission":"balanced","effort":"high"}');
    assert.equal((await loadPrefs(file)).provider.mode, 'cloud');

    let provider = switchProviderMode(DEFAULTS.provider, 'custom');
    provider = updateProviderProfile(provider, {
      type: 'anthropic',
      baseUrl: 'https://api.example.com/v1',
      model: 'Qwen/Qwen3-8B',
      apiKey: 'secret',
    });
    // Switching modes preserves both custom and local profiles independently.
    provider = switchProviderMode(provider, 'local');
    provider = updateProviderProfile(provider, { baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3:4b' });
    assert.equal(switchProviderMode(provider, 'local').baseUrl, 'http://127.0.0.1:8080/v1');
    provider = switchProviderMode(provider, 'custom');
    assert.equal(provider.type, 'anthropic');
    assert.equal(provider.baseUrl, 'https://api.example.com/v1');
    assert.equal(provider.model, 'Qwen/Qwen3-8B');
    assert.equal(provider.apiKey, 'secret');
    assert.equal(provider.profiles.local.baseUrl, 'http://127.0.0.1:8080/v1');
    assert.throws(() => updateProviderProfile(DEFAULTS.provider, { model: 'x' }), /Switch to \/provider local/);

    const saved = await savePrefs({
      permission: 'safe',
      harness: 'standard',
      effort: 'xhigh',
      theme: 'amber',
      provider,
    }, file);
    assert.deepEqual(await loadPrefs(file), saved);
    await writeFile(file, '{"permission":"bogus","effort":"high","provider":null}');
    assert.deepEqual(await loadPrefs(file), { ...DEFAULTS, permission: 'safe', effort: 'high' });
    await writeFile(file, '{corrupt json');
    assert.deepEqual(await loadPrefs(file), { ...DEFAULTS, permission: 'safe' });

    assert.equal(maskApiKey(''), '(not set)');
    assert.equal(maskApiKey('test'), '****');
    assert.equal(maskApiKey('123456'), '******');
    assert.equal(maskApiKey('sk-secret-1234'), '**********1234');
    assert.equal(redactProviderInput('/provider key sk-secret'), '/provider key ********');
    assert.equal(redactProviderInput('/provider key sk-secret', { preserveLength: true }), '/provider key *********');
    assert.equal(redactProviderInput('/settings provider key sk-secret'), '/settings provider key ********');
    assert.equal(redactProviderInput('/provider key clear'), '/provider key clear');
    for (const secretEndpoint of [
      '/provider endpoint https://user:secret@api.example.com/v1',
      '/provider endpoint https:\\\\user:my-secret@api.example.com/v1',
      '/provider endpoint https:/user:my-secret@api.example.com/v1',
      '/provider endpoint https:///user:my-secret@api.example.com/v1',
      '/provider endpoint https://user:p@ss@api.example.com/v1',
      '/provider endpoint https://user:123abc',
      '/provider endpoint https://api.example.com/v1?api_key=abc',
    ]) {
      assert.equal(redactProviderInput(secretEndpoint), '/provider endpoint ********');
      const maskedDraft = redactProviderInput(secretEndpoint, { preserveLength: true });
      assert.equal(maskedDraft.length, secretEndpoint.length);
      assert.ok(!maskedDraft.includes('secret') && !maskedDraft.includes('abc') && !maskedDraft.includes('p@ss'));
    }
    assert.equal(redactProviderInput('/provider endpoint http://127.0.0.1:11434/v1'), '/provider endpoint http://127.0.0.1:11434/v1');
    assert.equal(redactProviderInput('/provider endpoint https://api.example.com/v1'), '/provider endpoint https://api.example.com/v1');
    assert.equal(redactProviderInput('/provider endpoint http://[::1]:8080/v1'), '/provider endpoint http://[::1]:8080/v1');
    assert.equal(parseProviderBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
    assert.equal(parseProviderBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
    assert.equal(parseProviderBaseUrl('http://localhost:8080/v1'), 'http://localhost:8080/v1');
    assert.equal(parseProviderBaseUrl('http://localhost.:8080/v1'), 'http://localhost.:8080/v1');
    assert.equal(parseProviderBaseUrl('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');
    assert.equal(parseProviderBaseUrl('http://[::ffff:127.0.0.1]:8080/v1'), 'http://[::ffff:7f00:1]:8080/v1');
    assert.throws(() => parseProviderBaseUrl('http://0.0.0.0:8080/v1'), /https:\/\//);
    assert.throws(() => parseProviderBaseUrl('http://api.example.com/v1'), /https:\/\//);
    assert.throws(() => parseProviderBaseUrl('https://api.example.com/v1?api_key=secret'), /query/);
    assert.throws(() => parseProviderBaseUrl('ftp://example.com'), /http/);
    assert.throws(() => parseProviderBaseUrl('https://user:pass@api.example.com/v1'), /credentials/);
    assert.equal(parseProviderModel('@cf/meta/llama-3.1-8b-instruct'), '@cf/meta/llama-3.1-8b-instruct');
    assert.throws(() => parseProviderModel('bad model!'), /Invalid model id/);
    assert.deepEqual(normalizeProvider(null), DEFAULTS.provider);

    // Identical endpoint (modulo trailing slash) preserves API key; any path or origin change clears it atomically.
    const sameEndpoint = updateProviderProfile(provider, { baseUrl: 'https://api.example.com/v1/' });
    assert.equal(sameEndpoint.apiKey, 'secret');
    assert.equal(providerBoundaryChanged(provider, sameEndpoint), false);
    const diffKey = updateProviderProfile(provider, { apiKey: 'other-secret' });
    assert.equal(providerBoundaryChanged(provider, diffKey), true);
    const diffPath = updateProviderProfile(provider, { baseUrl: 'https://api.example.com/tenant-b/v1' });
    assert.equal(diffPath.apiKey, '');
    assert.equal(providerBoundaryChanged(provider, diffPath), true);
    const diffOrigin = updateProviderProfile(provider, { baseUrl: 'https://other.example.net/v1' });
    assert.equal(diffOrigin.apiKey, '');
    assert.equal(providerBoundaryChanged(provider, diffOrigin), true);
    assert.equal(providerBoundaryChanged(switchProviderMode(provider, 'local'), DEFAULTS.provider), true);
    // Malformed, missing, or empty saved custom URL falls back to default endpoint AND clears the saved API key.
    for (const badUrl of ['api.example.com/v1', '', undefined, 'http://remote.example.com/v1']) {
      const invalidSaved = normalizeProvider({
        mode: 'custom',
        profiles: { custom: { type: 'openai', ...(badUrl === undefined ? {} : { baseUrl: badUrl }), model: 'gpt-4o-mini', apiKey: 'sk-leak' } },
      });
      assert.equal(invalidSaved.baseUrl, 'https://api.openai.com/v1');
      assert.equal(invalidSaved.apiKey, '');
    }
    const cfModel = normalizeProvider({
      mode: 'custom',
      profiles: { custom: { type: 'openai', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/demo/ai/v1', model: '@cf/meta/llama-3.1-8b-instruct', apiKey: '' } },
    });
    assert.equal(cfModel.model, '@cf/meta/llama-3.1-8b-instruct');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('memory supports add, deduplication, search, forget, clear and prompt formatting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-mem-'));
  const file = join(dir, 'memory.md');
  try {
    assert.equal(await memoryPrompt(file), '');
    assert.equal((await addMemory('Prefer pytest over unittest', file)).added, true);
    assert.equal((await addMemory('prefer pytest over unittest', file)).added, false);
    await addMemory('Use English in code comments', file);
    assert.equal((await searchMemory('pytest', file)).length, 1);
    assert.match(await memoryPrompt(file), /<agentos_memory>[\s\S]*Prefer pytest/);
    await forgetMemory('1', file);
    assert.deepEqual(await loadEntries(file), ['Use English in code comments']);
    await clearMemory(file);
    assert.deepEqual(await loadEntries(file), []);

    // Memory files are isolated per provider boundary while cloud preserves memory.md.
    const cloudMem = memoryFile({ mode: 'cloud' }, dir);
    const localMem = memoryFile({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1' }, dir);
    const customMemA = memoryFile({ mode: 'custom', baseUrl: 'https://api.example.com/a/v1', apiKey: 'k1' }, dir);
    const customMemB = memoryFile({ mode: 'custom', baseUrl: 'https://api.example.com/a/v1', apiKey: 'k2' }, dir);
    assert.equal(cloudMem, join(dir, 'memory.md'));
    assert.notEqual(cloudMem, localMem);
    assert.notEqual(localMem, customMemA);
    assert.notEqual(customMemA, customMemB);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Windows UNC and drive paths normalize to workspace-relative or /mnt paths', () => {
  const unc = normalizeWindowsPaths('check \\\\wsl.localhost\\AgentOS\\home\\agent\\workspace\\src\\app.js', '/home/agent/workspace', 'AgentOS');
  assert.equal(unc.text, 'check src/app.js');
  assert.equal(unc.converted, true);
  assert.equal(unc.windowsDrive, false);

  const drive = normalizeWindowsPaths('read C:\\Users\\arechen\\report.csv', '/home/agent/workspace', 'AgentOS');
  assert.equal(drive.text, 'read /mnt/c/Users/arechen/report.csv');
  assert.equal(drive.windowsDrive, true);
});

test('Terminal @file autocomplete replaces only the @token and paste normalizes Windows paths', () => {
  const screen = new Terminal();
  screen.draw = () => {};
  screen.canvas.files = ['report.md', 'src/app.js'];
  screen.setDraft('review @app');
  const picker = screen.picker;
  assert.equal(picker.isAt, true);
  assert.equal(picker.items[0].label, '@src/app.js');
  screen.key(undefined, { name: 'tab' });
  assert.equal(screen.draft, 'review @src/app.js ');

  screen.setDraft('');
  screen.key(undefined, { name: 'paste-start' });
  screen.key('text', { sequence: 'D:\\data\\sales.csv' });
  screen.key(undefined, { name: 'paste-end' });
  assert.equal(screen.draft, '/mnt/d/data/sales.csv');
  assert.ok(screen.entries.some(e => e.kind === 'meta' && e.text.includes('/mnt/')));

  screen.canvas.showVirtual('git diff', '+added\n-removed', '.diff');
  assert.equal(screen.canvas.visible, true);
  assert.equal(screen.canvas.content.path, 'git diff');
});

test('tasks merges SDK tasks with systemd user timers and validates unit names', async () => {
  const mockSession = { rpc: { tasks: { list: async () => ({ tasks: [{ id: 't1', status: 'running', description: 'Build' }] }) } } };
  const mockExec = async () => ({ stdout: JSON.stringify([{ unit: 'daily.timer', activates: 'daily.service', next: 1700000000000000 }]) });
  const result = await listAllTasks(mockSession, mockExec);
  assert.equal(result.sdkTasks.length, 1);
  assert.equal(result.timerTasks.length, 1);
  assert.equal(result.all.length, 2);
  await assert.rejects(stopUserTimer('bad;rm -rf /', mockExec), /Invalid timer unit/);
});

test('update verifies SHA-256, installs user-scoped overlay, and rolls back cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-upd-'));
  try {
    const src = join(root, 'src');
    await exec('/bin/mkdir', ['-p', src]);
    await writeFile(join(src, 'main.js'), 'console.log("v1");\n');
    const tarPath = join(root, 'tui.tar.gz');
    await exec('/usr/bin/tar', ['-czf', tarPath, '-C', src, 'main.js']);
    const sha = createHash('sha256').update(await readFile(tarPath)).digest('hex');

    const map = parseChecksums(`${sha}  tui.tar.gz\n`);
    assert.equal(map.get('tui.tar.gz'), sha);
    await verifySha256(tarPath, sha);
    await assert.rejects(verifySha256(tarPath, '0'.repeat(64)), /SHA-256 mismatch/);

    const overlay = join(root, 'overlay');
    const fakeModules = join(root, 'sys_node_modules');
    const fakeSystemPackage = join(root, 'system-package.json');
    await writeFile(fakeSystemPackage, JSON.stringify({ version: '0.0.0-test' }));
    await exec('/bin/mkdir', ['-p', fakeModules]);
    assert.equal(await currentVersion(overlay), 'bundled');
    assert.equal(await bundledVersion(fakeSystemPackage), 'v0.0.0-test');
    assert.equal(await appVersion(overlay), await loadedVersion());
    // Broken overlay symlink without main.js falls back to loaded runtime version
    const brokenDir = join(overlay, 'versions', 'v9.9.9');
    await exec('/bin/mkdir', ['-p', brokenDir]);
    await exec('/bin/ln', ['-s', brokenDir, join(overlay, 'current')]);
    assert.equal(await appVersion(overlay), await loadedVersion());
    assert.equal(await selectedVersion(overlay), 'bundled');
    await rm(join(overlay, 'current'), { force: true });
    await installOverlayFromTarball('v1.0.0-preview.10', tarPath, sha, overlay, undefined, fakeModules);
    assert.equal(await currentVersion(overlay), 'v1.0.0-preview.10');
    assert.equal((await lstat(join(overlay, 'current', 'node_modules'))).isSymbolicLink(), true);
    assert.equal(await appVersion(overlay), 'v1.0.0-preview.10');
    assert.equal(await selectedVersion(overlay), 'v1.0.0-preview.10');

    const buildMetadataOverlay = join(root, 'build-metadata-overlay');
    await installOverlayFromTarball('v1.2.3+build.1', tarPath, sha, buildMetadataOverlay, undefined, fakeModules);
    assert.equal(await currentVersion(buildMetadataOverlay), 'v1.2.3+build.1');
    const customTagOverlay = join(root, 'custom-tag-overlay');
    await installOverlayFromTarball('preview_tag+build.1', tarPath, sha, customTagOverlay, undefined, fakeModules);
    assert.equal(await currentVersion(customTagOverlay), 'preview_tag+build.1');
    for (const unsafeTag of ['.', '..']) {
      await assert.rejects(
        installOverlayFromTarball(unsafeTag, tarPath, sha, join(root, 'invalid-overlay'), undefined, fakeModules),
        /Invalid release tag/,
      );
    }

    // End-to-end applyUpdate with fetch fallback when gh fails
    const tarBytes = await readFile(tarPath);
    const mockFetch = async url => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v1.0.0-preview.11',
            name: 'AgentOS Preview 11',
            html_url: 'https://github.com/chenxizhang/agentos/releases/tag/v1.0.0-preview.11',
            assets: [
              { name: 'agentos-tui.tar.gz', browser_download_url: 'https://example.invalid/agentos-tui.tar.gz' },
              { name: 'checksums.txt', browser_download_url: 'https://example.invalid/checksums.txt' },
            ],
          }),
        };
      }
      if (url.endsWith('checksums.txt')) {
        return { ok: true, arrayBuffer: async () => Buffer.from(`${sha}  agentos-tui.tar.gz\n`) };
      }
      return { ok: true, arrayBuffer: async () => tarBytes };
    };
    const mockExec = async (bin, args, opts) => {
      if (bin.endsWith('gh')) throw new Error('gh not logged in');
      return exec(bin, args, opts);
    };
    const applied = await applyUpdate({
      repo: 'chenxizhang/agentos',
      root: overlay,
      exec: mockExec,
      fetchFn: mockFetch,
      systemNodeModules: fakeModules,
    });

    assert.equal(applied.tagName, 'v1.0.0-preview.11');
    assert.equal(await currentVersion(overlay), 'v1.0.0-preview.11');

    // First rollback returns to previous overlay (v1.0.0-preview.10), second returns to bundled
    const msg1 = await rollbackOverlay(overlay);
    assert.match(msg1, /v1\.0\.0-preview\.10/);
    assert.equal(await currentVersion(overlay), 'v1.0.0-preview.10');
    const msg2 = await rollbackOverlay(overlay);
    assert.match(msg2, /bundled/);
    assert.equal(await currentVersion(overlay), 'bundled');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('update checks the installed SDK and handles an unavailable registry', async () => {
  const installed = await sdkVersion();
  assert.ok(installed);
  const result = await checkSdkVersion(async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/@microsoft%2fcopilot-sdk/latest');
    assert.ok(options.signal);
    return { ok: true, json: async () => ({ version: '99.0.0' }) };
  });
  assert.deepEqual(result, { current: installed, latest: '99.0.0' });
  assert.deepEqual(await checkSdkVersion(async () => { throw new Error('offline'); }), { current: installed, latest: '' });
  assert.deepEqual(await checkSdkVersion(async () => ({ ok: false, status: 503 })), { current: installed, latest: '' });
});

test('packed update includes its pinned SDK and rollback restores the previous SDK', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentos-packed-update-'));
  try {
    const tarball = join(root, 'agentos-tui.tar.gz');
    await exec('/bin/bash', [fileURLToPath(new URL('../build/pack-tui.sh', import.meta.url)), tarball]);
    const sha = createHash('sha256').update(await readFile(tarball)).digest('hex');
    const overlay = join(root, 'overlay');
    const previousModules = join(root, 'previous-modules');
    await exec('/bin/mkdir', ['-p', join(previousModules, '@microsoft', 'copilot-sdk')]);
    await writeFile(join(previousModules, '@microsoft', 'copilot-sdk', 'package.json'), '{"version":"1.0.0"}');
    const oldSrc = join(root, 'old');
    await exec('/bin/mkdir', ['-p', oldSrc]);
    await writeFile(join(oldSrc, 'main.js'), '');
    const oldTar = join(root, 'old.tar.gz');
    await exec('/usr/bin/tar', ['-czf', oldTar, '-C', oldSrc, 'main.js']);
    const oldSha = createHash('sha256').update(await readFile(oldTar)).digest('hex');
    await installOverlayFromTarball('v1', oldTar, oldSha, overlay, undefined, previousModules);
    await installOverlayFromTarball('v2', tarball, sha, overlay, undefined, previousModules);
    assert.equal((await lstat(join(overlay, 'current', 'node_modules'))).isSymbolicLink(), false);
    assert.equal(await sdkVersion(join(overlay, 'current', 'node_modules')), await sdkVersion());
    const installed = join(overlay, 'current');
    await rm(join(installed, 'node_modules', '@koromix'), { recursive: true, force: true });
    const fakeCli = join(installed, 'test-cli.js');
    await writeFile(fakeCli, `
      import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
      const connection = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
      connection.onRequest('connect', () => ({ protocolVersion: 4 }));
      connection.onRequest('ping', ({ message }) => ({ message, args: process.argv.slice(2) }));
      connection.onRequest('runtime.shutdown', () => ({}));
      connection.listen();
    `);
    const { createClient } = await import(pathToFileURL(join(installed, 'agent.js')).href);
    const client = createClient();
    assert.equal(client.connectionConfig.kind, 'spawned-stdio');
    assert.equal(client.connectionConfig.path, '/usr/local/bin/copilot');
    client.resolvedCliPath = fakeCli;
    try {
      await client.start();
      const response = await client.ping('overlay');
      assert.equal(response.message, 'overlay');
      assert.ok(response.args.includes('--sandbox'));
      assert.ok(response.args.includes('--stdio'));
      assert.ok(response.args.includes('--no-auto-update'));
      assert.ok(!response.args.includes('--yolo'));
    } finally {
      await client.stop();
    }
    await rollbackOverlay(overlay);
    assert.equal(await sdkVersion(join(overlay, 'current', 'node_modules')), '1.0.0');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
