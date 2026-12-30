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

export const DEFAULT_LOCAL_PROFILE = {
  type: 'ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'qwen3:1.7b',
  apiKey: '',
};

export const DEFAULT_CUSTOM_PROFILE = {
  type: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: '',
};

export const DEFAULTS = {
  permission: 'yolo',
  harness: 'freehand',
  effort: 'auto',
  theme: 'ocean',
  provider: {
    mode: 'cloud',
    ...DEFAULT_LOCAL_PROFILE,
    profiles: {
      local: { ...DEFAULT_LOCAL_PROFILE },
      custom: { ...DEFAULT_CUSTOM_PROFILE },
    },
  },
};

const defaultFile = () => `${homedir()}/.config/agentos/prefs.json`;

function defaultProviderCopy() {
  return {
    mode: DEFAULTS.provider.mode,
    ...DEFAULT_LOCAL_PROFILE,
    profiles: {
      local: { ...DEFAULT_LOCAL_PROFILE },
      custom: { ...DEFAULT_CUSTOM_PROFILE },
    },
  };
}

export function normalizePrefs(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS, permission: 'safe', provider: defaultProviderCopy() };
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
  if (!value || !/^[\w.@/:-]+$/.test(value)) {
    throw new Error('Invalid model id. Use letters, digits, ".", "_", "@", "/", ":", or "-".');
  }
  return value;
}

export function providerEndpointOrigin(baseUrl) {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '';
  }
}

export function providerBoundaryChanged(prev, next) {
  const a = normalizeProvider(prev);
  const b = normalizeProvider(next);
  if (a.mode !== b.mode) return true;
  if (a.mode === 'cloud') return false;
  return providerEndpointOrigin(a.baseUrl) !== providerEndpointOrigin(b.baseUrl);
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

function normalizeProfile(raw, fallback) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const type = PROVIDER_TYPES.includes(raw.type) ? raw.type : fallback.type;
  let model = fallback.model;
  try {
    if (raw.model !== undefined && raw.model !== '') model = parseProviderModel(raw.model);
  } catch {
    model = fallback.model;
  }
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : fallback.apiKey;
  let baseUrl = fallback.baseUrl;
  try {
    if (raw.baseUrl !== undefined && raw.baseUrl !== '') baseUrl = parseProviderBaseUrl(raw.baseUrl);
  } catch {
    baseUrl = fallback.baseUrl;
  }
  return { type, baseUrl, model, apiKey };
}

export function normalizeProvider(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultProviderCopy();
  }
  const mode = PROVIDER_MODES.includes(raw.mode) ? raw.mode : DEFAULTS.provider.mode;
  const rawProfiles = raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)
    ? raw.profiles
    : null;
  const local = normalizeProfile(
    rawProfiles?.local ?? (mode === 'local' ? raw : undefined),
    DEFAULT_LOCAL_PROFILE,
  );
  const custom = normalizeProfile(
    rawProfiles?.custom ?? (mode === 'custom' ? raw : undefined),
    DEFAULT_CUSTOM_PROFILE,
  );
  const active = mode === 'custom' ? custom : local;
  return {
    mode,
    ...active,
    profiles: { local, custom },
  };
}

export function switchProviderMode(current, targetMode) {
  if (!PROVIDER_MODES.includes(targetMode)) {
    throw new Error(`Choose one of: ${PROVIDER_MODES.join(', ')}`);
  }
  const clean = normalizeProvider(current);
  if (clean.mode === targetMode) return clean;
  return normalizeProvider({ ...clean, mode: targetMode });
}

export function updateProviderProfile(current, patch) {
  const clean = normalizeProvider(current);
  if (clean.mode === 'cloud') {
    throw new Error('Switch to /provider local or /provider custom before changing endpoint settings.');
  }
  const key = clean.mode === 'custom' ? 'custom' : 'local';
  const existing = clean.profiles[key];
  const nextProfile = { ...existing, ...patch };
  if (
    patch.baseUrl !== undefined &&
    patch.apiKey === undefined &&
    providerEndpointOrigin(existing.baseUrl) !== providerEndpointOrigin(patch.baseUrl)
  ) {
    nextProfile.apiKey = '';
  }
  return normalizeProvider({
    ...clean,
    profiles: {
      ...clean.profiles,
      [key]: nextProfile,
    },
  });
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

export function redactProviderInput(input = '', { preserveLength = false } = {}) {
  if (typeof input !== 'string') return input;
  const match = input.match(/^(\s*\/(?:(?:settings|config|footer|statusline)\s+)?provider\s+key\s+)(\S[\s\S]*)$/i);
  if (!match) return input;
  if (/^(?:clear|none|unset)\s*$/i.test(match[2].trim())) return input;
  return `${match[1]}${preserveLength ? match[2].replace(/[^\n]/g, '*') : '********'}`;
}

export async function loadPrefs(file = defaultFile()) {
  try {
    return normalizePrefs(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULTS, provider: defaultProviderCopy() };
    return { ...DEFAULTS, permission: 'safe', provider: defaultProviderCopy() };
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
