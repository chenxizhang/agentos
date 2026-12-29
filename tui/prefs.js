import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const PERMISSIONS = ['safe', 'balanced', 'yolo'];
export const HARNESSES = ['freehand', 'standard'];
export const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh'];
export const THEMES = ['ocean', 'amber', 'mono'];
export const PROVIDER_MODES = ['local', 'cloud', 'custom'];
export const PROVIDER_TYPES = ['openai', 'anthropic', 'azure_openai', 'ollama', 'lm_studio', 'foundry_local', 'llama_cpp'];
export const PROVIDER_LOCAL_NAME = 'agentos-local';
export const PROVIDER_CUSTOM_NAME = 'agentos-custom';

export const DEFAULTS = {
  permission: 'balanced',
  harness: 'freehand',
  effort: 'auto',
  theme: 'ocean',
  provider: {
    mode: 'local',
    type: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3:1.7b',
    apiKey: '',
  },
};

const defaultFile = () => `${homedir()}/.config/agentos/prefs.json`;

export function normalizePrefs(raw = {}) {
  const provider = normalizeProvider(raw.provider);
  return {
    permission: PERMISSIONS.includes(raw.permission) ? raw.permission : DEFAULTS.permission,
    harness: HARNESSES.includes(raw.harness) ? raw.harness : DEFAULTS.harness,
    effort: EFFORTS.includes(raw.effort) ? raw.effort : DEFAULTS.effort,
    theme: THEMES.includes(raw.theme) ? raw.theme : DEFAULTS.theme,
    provider,
  };
}

export function normalizeProvider(raw = {}) {
  const mode = PROVIDER_MODES.includes(raw.mode) ? raw.mode : DEFAULTS.provider.mode;
  const type = PROVIDER_TYPES.includes(raw.type) ? raw.type : (mode === 'local' ? 'ollama' : 'openai');
  const model = normalizeModel(raw.model || DEFAULTS.provider.model);
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : DEFAULTS.provider.apiKey;
  const baseUrl = normalizeBaseUrl(raw.baseUrl || DEFAULTS.provider.baseUrl);
  return { mode, type, baseUrl, model, apiKey };
}

function normalizeModel(model) {
  if (typeof model !== 'string') return DEFAULTS.provider.model;
  const value = model.trim();
  return /^[\w./:-]+$/.test(value) ? value : DEFAULTS.provider.model;
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string') return DEFAULTS.provider.baseUrl;
  const text = value.trim().replace(/\/+$/, '');
  if (!text) return DEFAULTS.provider.baseUrl;
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol)) return DEFAULTS.provider.baseUrl;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULTS.provider.baseUrl;
  }
}

export function providerSelectionId(provider = DEFAULTS.provider) {
  if (provider.mode === 'cloud') return 'auto';
  const name = provider.mode === 'custom' ? PROVIDER_CUSTOM_NAME : PROVIDER_LOCAL_NAME;
  return `${name}/${provider.model}`;
}

export function maskApiKey(apiKey = '') {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return '(not set)';
  return `${'*'.repeat(Math.max(0, key.length - 4))}${key.slice(-4)}`;
}

export async function loadPrefs(file = defaultFile()) {
  try {
    return normalizePrefs(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULTS };
    return { ...DEFAULTS };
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
