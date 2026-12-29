import { relative, resolve } from 'node:path';

const UNC_WSL = /(?:\\\\wsl\.localhost|\\\\wsl\$)\\([^\\\s"']+)((?:\\[^\s"']*)*)/gi;
const WIN_DRIVE = /(?<![\w/\\])([A-Za-z]):\\([^\s"'<>|*?]*)/g;

export function normalizeWindowsPaths(text, cwd = process.cwd(), distro = process.env.WSL_DISTRO_NAME) {
  let converted = false;
  let windowsDrive = false;
  const root = resolve(cwd);

  let result = String(text).replace(UNC_WSL, (match, host, rest) => {
    if (distro && host.toLowerCase() !== distro.toLowerCase()) return match;
    const linuxPath = '/' + rest.replace(/^\\+/, '').replaceAll('\\', '/');
    converted = true;
    const rel = relative(root, linuxPath);
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return rel;
    return linuxPath;
  });

  result = result.replace(WIN_DRIVE, (_match, drive, rest) => {
    converted = true;
    windowsDrive = true;
    const suffix = rest.replaceAll('\\', '/').replace(/\/+$/, '');
    return suffix ? `/mnt/${drive.toLowerCase()}/${suffix}` : `/mnt/${drive.toLowerCase()}`;
  });

  return { text: result, converted, windowsDrive };
}
