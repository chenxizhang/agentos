import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readlink, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REPO = 'arechen_microsoft/agentos';

export function overlayRoot() {
  return join(homedir(), '.local', 'share', 'agentos');
}

export async function currentVersion(root = overlayRoot()) {
  try {
    const target = await readlink(join(root, 'current'));
    return target.split('/').filter(Boolean).at(-1) || 'overlay';
  } catch {
    return 'bundled';
  }
}

export async function checkRelease(exec = run) {
  const { stdout } = await exec('/usr/local/bin/gh', [
    'release', 'view', '--repo', REPO, '--json', 'tagName,name,url,publishedAt,assets',
  ], { timeout: 15000 });
  return JSON.parse(stdout);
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

export async function installOverlayFromTarball(tag, tarballPath, expectedSha, root = overlayRoot(), exec = run) {
  if (!/^v?[\w.-]+$/.test(tag)) throw new Error(`Invalid release tag: ${tag}`);
  await verifySha256(tarballPath, expectedSha);
  const versionsDir = join(root, 'versions');
  const stageDir = join(versionsDir, `${tag}.stage-${Date.now()}`);
  const finalDir = join(versionsDir, tag);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });
  try {
    await exec('/usr/bin/tar', ['--no-same-owner', '-xzf', tarballPath, '-C', stageDir], { timeout: 60000 });
    await lstat(join(stageDir, 'main.js'));
    await rm(finalDir, { recursive: true, force: true });
    await rename(stageDir, finalDir);
    const currentLink = join(root, 'current');
    const prevLink = join(root, 'previous');
    try {
      const old = await readlink(currentLink);
      await rm(prevLink, { force: true });
      await symlink(old, prevLink);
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
