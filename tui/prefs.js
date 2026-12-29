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
  permission: 'yolo',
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS, permission: 'safe', provider: { ...DEFAULTS.provider } };
  }
  const hasPermission = Object.hasOwn(raw, 'permission') && raw.permission !== undefined;
  return {
    permission: hasPermission
      ? (PERMISSIONS.includes(raw.permission) ? raw.permission : 'safe')
      : DEFAULTS.permission,
    harness: HARNESSES.includes(raw.harness) ? raw.harness : DEFAULTS.harness,
    effort: EFFORTS.includes(raw.effort) ? raw.effort : DEFAULTS.effort,
    theme: THEMES.includes(raw.theme) ? raw.theme : DEFAULTS.theme,
    provider: normalizeProvider(raw.provider),
  };
}

export function parseProviderModel(model) {
  if (typeof model !== 'string') throw new Error('Usage: /provider model <id>');
  const value = model.trim();
  if (!value || !/^[\w./:-]+$/.test(value)) {
    throw new Error('Invalid model id. Use letters, digits, ".", "_", "/", ":", or "-".');
  }
  return value;
}

export function parseProviderBaseUrl(value) {
  if (typeof value !== 'string') throw new Error('Usage: /provider endpoint <http(s)://...>');
  const text = value.trim().replace(/\/+$/, '');
  if (!text) throw new Error('Usage: /provider endpoint <http(s)://...>');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Invalid endpoint URL. Expected an http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Invalid endpoint URL. Expected an http:// or https:// URL.');
  }
  if (url.username || url.password) {
    throw new Error('Endpoint URL must not embed credentials; use /provider key <secret> instead.');
  }
  return url.toString().replace(/\/+$/, '');
}

export function normalizeProvider(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS.provider };
  }
  const mode = PROVIDER_MODES.includes(raw.mode) ? raw.mode : DEFAULTS.provider.mode;
  const type = PROVIDER_TYPES.includes(raw.type) ? raw.type : (mode === 'local' ? 'ollama' : 'openai');
  let model = DEFAULTS.provider.model;
  try {
    if (raw.model !== undefined && raw.model !== '') model = parseProviderModel(raw.model);
  } catch {
    model = DEFAULTS.provider.model;
  }
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : DEFAULTS.provider.apiKey;
  let baseUrl = DEFAULTS.provider.baseUrl;
  try {
    if (raw.baseUrl !== undefined && raw.baseUrl !== '') baseUrl = parseProviderBaseUrl(raw.baseUrl);
  } catch {
    baseUrl = DEFAULTS.provider.baseUrl;
  }
  return { mode, type, baseUrl, model, apiKey };
}

export function providerSelectionId(provider = DEFAULTS.provider) {
  const clean = normalizeProvider(provider);
  if (clean.mode === 'cloud') return 'auto';
  const name = clean.mode === 'custom' ? PROVIDER_CUSTOM_NAME : PROVIDER_LOCAL_NAME;
  return `${name}/${clean.model}`;
}

export function maskApiKey(apiKey = '') {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return '(not set)';
  if (key.length <= 6) return '*'.repeat(key.length);
  return `${'*'.repeat(key.length - 4)}${key.slice(-4)}`;
}

export function redactProviderInput(input = '') {
  if (typeof input !== 'string') return input;
  const match = input.match(/^(\s*\/(?:settings\s+|config\s+|footer\s+|statusline\s+)?provider\s+key\s+)(\S[\s\S]*)$/i);
  if (!match) return input;
  if (/^(?:clear|none|unset)\s*$/i.test(match[2].trim())) return input;
  return `${match[1]}********`;
}

export async function loadPrefs(file = defaultFile()) {
  try {
    return normalizePrefs(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULTS, provider: { ...DEFAULTS.provider } };
    return { ...DEFAULTS, permission: 'safe', provider: { ...DEFAULTS.provider } };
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
