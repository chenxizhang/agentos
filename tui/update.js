import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, readlink, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const DEFAULT_REPO = 'chenxizhang/agentos';
export const TUI_ASSET = 'agentos-tui.tar.gz';
export const CHECKSUMS_ASSET = 'checksums.txt';
const SYSTEM_NODE_MODULES = '/usr/lib/agentos/tui/node_modules';
const SYSTEM_PACKAGE_JSON = '/usr/lib/agentos/tui/package.json';

export async function sdkVersion(modulesDir = new URL('./node_modules/', import.meta.url)) {
  try {
    const file = modulesDir instanceof URL
      ? new URL('@microsoft/copilot-sdk/package.json', modulesDir)
      : join(modulesDir, '@microsoft', 'copilot-sdk', 'package.json');
    return JSON.parse(await readFile(file, 'utf8')).version || '';
  } catch {
    return '';
  }
}

export async function checkSdkVersion(fetchFn = globalThis.fetch) {
  const current = await sdkVersion();
  try {
    const res = await fetchFn('https://registry.npmjs.org/@microsoft%2fcopilot-sdk/latest', {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Registry lookup failed (${res.status})`);
    const { version } = await res.json();
    return { current, latest: typeof version === 'string' ? version : '' };
  } catch {
    return { current, latest: '' };
  }
}

export function updateRepo() {
  return process.env.AGENTOS_UPDATE_REPO || DEFAULT_REPO;
}

export function overlayRoot() {
  return join(homedir(), '.local', 'share', 'agentos');
}

async function resolveGh() {
  if (process.env.AGENTOS_GH_BIN) return process.env.AGENTOS_GH_BIN;
  for (const candidate of ['/usr/local/bin/gh', '/usr/bin/gh']) {
    try { await access(candidate); return candidate; } catch {}
  }
  return 'gh';
}

export async function currentVersion(root = overlayRoot()) {
  try {
    const target = await readlink(join(root, 'current'));
    return target.split('/').filter(Boolean).at(-1) || 'overlay';
  } catch {
    return 'bundled';
  }
}

async function readPackageVersion(pkgPathOrUrl) {
  try {
    const pkg = JSON.parse(await readFile(pkgPathOrUrl, 'utf8'));
    const raw = String(pkg.version || '').trim();
    if (!raw) return null;
    return raw.startsWith('v') ? raw : `v${raw}`;
  } catch {
    return null;
  }
}

export async function loadedVersion(pkgUrl = new URL('./package.json', import.meta.url)) {
  const fromPkg = await readPackageVersion(pkgUrl);
  if (fromPkg) return fromPkg;
  const parts = (pkgUrl instanceof URL ? pkgUrl.pathname : String(pkgUrl)).split('/').filter(Boolean);
  const versionsIdx = parts.lastIndexOf('versions');
  if (versionsIdx >= 0 && parts[versionsIdx + 1]) return parts[versionsIdx + 1];
  return 'dev';
}

export async function bundledVersion(
  systemPkgPath = SYSTEM_PACKAGE_JSON,
  fallbackPkgUrl = new URL('./package.json', import.meta.url),
) {
  return (await readPackageVersion(systemPkgPath)) ?? (await readPackageVersion(fallbackPkgUrl)) ?? 'dev';
}

export async function appVersion(root = overlayRoot(), pkgUrl = new URL('./package.json', import.meta.url)) {
  const active = await currentVersion(root);
  if (active && active !== 'bundled' && active !== 'overlay') {
    try {
      await access(join(root, 'current', 'main.js'), constants.R_OK);
      return active;
    } catch {}
  }
  return loadedVersion(pkgUrl);
}

export async function selectedVersion(root = overlayRoot()) {
  const selected = await currentVersion(root);
  if (selected !== 'bundled' && selected !== 'overlay') {
    try {
      await access(join(root, 'current', 'main.js'), constants.R_OK);
      return selected;
    } catch {}
  }
  return 'bundled';
}

function normalizeRelease(raw) {
  return {
    tagName: raw.tagName || raw.tag_name,
    name: raw.name || raw.tagName || raw.tag_name,
    url: raw.url || raw.html_url,
    publishedAt: raw.publishedAt || raw.published_at || '',
    assets: (raw.assets || []).map(a => ({
      name: a.name,
      url: a.url || a.browser_download_url || '',
    })),
  };
}

export async function checkRelease(opts = {}) {
  const { repo = updateRepo(), tag = '', exec = run, fetchFn = globalThis.fetch } = opts;
  const ghArgs = ['release', 'view', ...(tag ? [tag] : []), '--repo', repo, '--json', 'tagName,name,url,publishedAt,assets'];
  try {
    const gh = await resolveGh();
    const { stdout } = await exec(gh, ghArgs, { timeout: 20000 });
    return normalizeRelease(JSON.parse(stdout));
  } catch (ghErr) {
    if (typeof fetchFn !== 'function') throw ghErr;
    const endpoint = tag
      ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
      : `https://api.github.com/repos/${repo}/releases/latest`;
    const res = await fetchFn(endpoint, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agentos-tui' } });
    if (!res.ok) throw new Error(`Release lookup failed (${res.status}): ${ghErr.message}`);
    return normalizeRelease(await res.json());
  }
}

export async function downloadReleaseAssets(release, destDir, opts = {}) {
  const { repo = updateRepo(), exec = run, fetchFn = globalThis.fetch } = opts;
  try {
    const gh = await resolveGh();
    await exec(gh, [
      'release', 'download', release.tagName,
      '--repo', repo,
      '-p', TUI_ASSET,
      '-p', CHECKSUMS_ASSET,
      '-D', destDir,
      '--clobber',
    ], { timeout: 60000 });
    return { tarball: join(destDir, TUI_ASSET), checksums: join(destDir, CHECKSUMS_ASSET) };
  } catch (ghErr) {
    if (typeof fetchFn !== 'function') throw ghErr;
    for (const name of [TUI_ASSET, CHECKSUMS_ASSET]) {
      const asset = release.assets.find(a => a.name === name && a.url);
      if (!asset) throw new Error(`Release ${release.tagName} is missing asset ${name}`);
      const res = await fetchFn(asset.url, { headers: { 'User-Agent': 'agentos-tui' }, redirect: 'follow' });
      if (!res.ok) throw new Error(`Download failed for ${name} (${res.status}): ${ghErr.message}`);
      await writeFile(join(destDir, name), Buffer.from(await res.arrayBuffer()));
    }
    return { tarball: join(destDir, TUI_ASSET), checksums: join(destDir, CHECKSUMS_ASSET) };
  }
}

export function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text).split('\n')) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (match) map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

export async function verifySha256(filePath, expectedHex) {
  const data = await readFile(filePath);
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${filePath}: expected ${expectedHex}, got ${actual}`);
  }
  return actual;
}

export async function installOverlayFromTarball(
  tag,
  tarballPath,
  expectedSha,
  root = overlayRoot(),
  exec = run,
  systemNodeModules = SYSTEM_NODE_MODULES,
) {
  if (!/^v?[\w.+-]+$/.test(tag) || tag === '.' || tag === '..') {
    throw new Error(`Invalid release tag: ${tag}`);
  }
  await verifySha256(tarballPath, expectedSha);
  const versionsDir = join(root, 'versions');
  const stageDir = join(versionsDir, `${tag}.stage-${Date.now()}`);
  const finalDir = join(versionsDir, tag);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });
  try {
    await exec('/usr/bin/tar', ['--no-same-owner', '-xzf', tarballPath, '-C', stageDir], { timeout: 60000 });
    await lstat(join(stageDir, 'main.js'));
    // Link bundled node_modules when the lightweight TUI tarball omits dependencies.
    try {
      await lstat(join(stageDir, 'node_modules'));
    } catch {
      try {
        await access(systemNodeModules);
        await symlink(systemNodeModules, join(stageDir, 'node_modules'));
      } catch {}
    }
    await rm(finalDir, { recursive: true, force: true });
    await rename(stageDir, finalDir);
    const currentLink = join(root, 'current');
    const prevLink = join(root, 'previous');
    try {
      const old = await readlink(currentLink);
      if (resolve(root, old) !== resolve(finalDir)) {
        await rm(prevLink, { force: true });
        await symlink(old, prevLink);
      }
    } catch {}
    const tempLink = join(root, `.current-${Date.now()}`);
    await symlink(finalDir, tempLink);
    await rename(tempLink, currentLink);
    return finalDir;
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true });
    throw error;
  }
}

export async function applyUpdate(opts = {}) {
  const { repo = updateRepo(), tag = '', root = overlayRoot(), exec = run, fetchFn = globalThis.fetch, systemNodeModules = SYSTEM_NODE_MODULES } = opts;
  const release = await checkRelease({ repo, tag, exec, fetchFn });
  const hasTui = release.assets.some(a => a.name === TUI_ASSET);
  const hasChecksums = release.assets.some(a => a.name === CHECKSUMS_ASSET);
  if (!hasTui || !hasChecksums) {
    throw new Error(`Release ${release.tagName} does not include ${TUI_ASSET} and ${CHECKSUMS_ASSET}.`);
  }
  const workDir = await mkdtemp(join(tmpdir(), 'agentos-update-'));
  try {
    const { tarball, checksums } = await downloadReleaseAssets(release, workDir, { repo, exec, fetchFn });
    const map = parseChecksums(await readFile(checksums, 'utf8'));
    const expectedSha = map.get(TUI_ASSET);
    if (!expectedSha) throw new Error(`${CHECKSUMS_ASSET} does not contain an entry for ${TUI_ASSET}`);
    const installedDir = await installOverlayFromTarball(release.tagName, tarball, expectedSha, root, exec, systemNodeModules);
    const sdk = await sdkVersion(join(installedDir, 'node_modules'));
    return { tagName: release.tagName, name: release.name, url: release.url, installedDir, sha256: expectedSha, sdkVersion: sdk };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function rollbackOverlay(root = overlayRoot()) {
  const currentLink = join(root, 'current');
  const prevLink = join(root, 'previous');
  try {
    const prev = await readlink(prevLink);
    const tempLink = join(root, `.current-${Date.now()}`);
    await symlink(resolve(root, prev), tempLink);
    await rename(tempLink, currentLink);
    await rm(prevLink, { force: true });
    return `Rolled back runtime to ${prev.split('/').filter(Boolean).at(-1)}. Restart AgentOS to apply.`;
  } catch {
    try {
      await lstat(currentLink);
      await rm(currentLink, { force: true });
      return 'Removed user runtime overlay. Restart AgentOS to use the bundled system runtime.';
    } catch {
      return 'Already using the bundled system runtime; nothing to roll back.';
    }
  }
}

export async function listInstalledOverlays(root = overlayRoot()) {
  try {
    return (await readdir(join(root, 'versions'))).filter(name => !name.includes('.stage-')).sort();
  } catch {
    return [];
  }
}
