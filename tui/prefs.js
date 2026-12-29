import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const PERMISSIONS = ['safe', 'balanced', 'yolo'];
export const HARNESSES = ['freehand', 'standard'];
export const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh'];
export const THEMES = ['ocean', 'amber', 'mono'];

export const DEFAULTS = {
  permission: 'yolo',
  harness: 'freehand',
  effort: 'auto',
  theme: 'ocean',
};

const defaultFile = () => `${homedir()}/.config/agentos/prefs.json`;

export function normalizePrefs(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS, permission: 'safe' };
  }
  const hasPermission = Object.hasOwn(raw, 'permission') && raw.permission !== undefined;
  return {
    permission: hasPermission
      ? (PERMISSIONS.includes(raw.permission) ? raw.permission : 'safe')
      : DEFAULTS.permission,
    harness: HARNESSES.includes(raw.harness) ? raw.harness : DEFAULTS.harness,
    effort: EFFORTS.includes(raw.effort) ? raw.effort : DEFAULTS.effort,
    theme: THEMES.includes(raw.theme) ? raw.theme : DEFAULTS.theme,
  };
}

export async function loadPrefs(file = defaultFile()) {
  try {
    return normalizePrefs(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULTS };
    return { ...DEFAULTS, permission: 'safe' };
  }
}

export async function savePrefs(prefs, file = defaultFile()) {
  const clean = normalizePrefs(prefs);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
  return clean;
}
