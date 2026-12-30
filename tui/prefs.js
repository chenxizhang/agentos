import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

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

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host);
}

function keyFingerprint(apiKey = '') {
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!clean) return 'anon';
  return `key:${createHash('sha256').update(clean).digest('hex').slice(0, 16)}`;
}

export function sanitizeEndpointDisplay(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${path}`;
  } catch {
    return String(baseUrl || '').replace(/:\/\/[^/\s@]+@/, '://***@').replace(/[?#].*$/, '');
  }
}

export function providerBoundaryKey(provider = DEFAULTS.provider) {
  const clean = normalizeProvider(provider);
  return clean.mode === 'cloud'
    ? 'cloud'
    : `${clean.mode}:${clean.baseUrl}#${keyFingerprint(clean.apiKey)}`;
}

export function providerBoundaryEndpoint(key) {
  if (!key || key === 'cloud') return key || '';
  const hashIdx = key.indexOf('#');
  return hashIdx >= 0 ? key.slice(0, hashIdx) : key;
}

export function providerBoundaryLabel(provider = DEFAULTS.provider) {
  const clean = normalizeProvider(provider);
  return clean.mode === 'cloud'
    ? 'GitHub Copilot cloud'
    : `${clean.mode} endpoint (${sanitizeEndpointDisplay(clean.baseUrl)})`;
}

export function formatBoundaryKey(key) {
  if (!key) return 'an earlier session provider';
  if (key === 'cloud') return 'GitHub Copilot cloud';
  const base = providerBoundaryEndpoint(key);
  const sep = base.indexOf(':');
  if (sep > 0) return `${base.slice(0, sep)} endpoint (${sanitizeEndpointDisplay(base.slice(sep + 1))})`;
  return base;
}

export function providerBoundaryChanged(prev, next) {
  return providerBoundaryKey(prev) !== providerBoundaryKey(next);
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
  if (url.search || url.hash) {
    throw new Error('Endpoint URL must not include query parameters or fragments; use /provider key <secret> instead.');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new Error('Remote endpoints must use https://. Plain http:// is only allowed for loopback hosts (127.0.0.1, localhost, [::1]).');
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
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
  let baseUrl = fallback.baseUrl;
  let fallbackUsed = false;
  if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
    fallbackUsed = true;
  } else {
    try {
      baseUrl = parseProviderBaseUrl(raw.baseUrl);
    } catch {
      baseUrl = fallback.baseUrl;
      fallbackUsed = true;
    }
  }
  const apiKey = fallbackUsed
    ? ''
    : (typeof raw.apiKey === 'string' ? raw.apiKey.trim() : fallback.apiKey);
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
  if (patch.baseUrl !== undefined && patch.apiKey === undefined) {
    let nextUrl = null;
    try {
      nextUrl = parseProviderBaseUrl(patch.baseUrl);
    } catch {
      nextUrl = null;
    }
    if (!nextUrl || nextUrl !== existing.baseUrl) {
      nextProfile.apiKey = '';
    }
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
  const keyMatch = input.match(/^(\s*\/(?:(?:settings|config|footer|statusline)\s+)?provider\s+key\s+)(\S[\s\S]*)$/i);
  if (keyMatch) {
    if (/^(?:clear|none|unset)\s*$/i.test(keyMatch[2].trim())) return input;
    return `${keyMatch[1]}${preserveLength ? keyMatch[2].replace(/[^\n]/g, '*') : '********'}`;
  }
  const urlMatch = input.match(/^(\s*\/(?:(?:settings|config|footer|statusline)\s+)?provider\s+(?:endpoint|url)\s+)(\S[\s\S]*)$/i);
  if (!urlMatch) return input;
  const arg = urlMatch[2];
  // Strictly allowlist plain http(s)://host[:port][/path] prefixes without '@', '?', '#', backslashes, or non-port ':'.
  if (/^(?:h|ht|htt|https?(?::(?:\/(?:\/(?:\[[0-9a-f:.]*\]?|[a-z0-9.-]*)(?::\d*)?(?:\/[^?\s#@:\\]*)?)?)?)?)\s*$/i.test(arg)) {
    return input;
  }
  const masked = preserveLength ? arg.replace(/[^\n]/g, '*') : '********';
  return `${urlMatch[1]}${masked}`;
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
