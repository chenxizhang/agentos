import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { DEFAULTS, providerBoundaryKey } from './prefs.js';

const MAX_PROMPT_BYTES = 8192;
const defaultDir = () => `${homedir()}/.config/agentos`;
const defaultFile = () => join(defaultDir(), 'memory.md');

export function memoryFile(provider = DEFAULTS.provider, baseDir = defaultDir()) {
  const key = providerBoundaryKey(provider);
  if (key === 'cloud') return join(baseDir, 'memory.md');
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return join(baseDir, `memory-${hash}.md`);
}

export async function loadEntries(file = defaultFile()) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\n').map(line => line.trim()).filter(line => line.startsWith('- ')).map(line => line.slice(2).trim()).filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveEntries(entries, file = defaultFile()) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const body = entries.length ? `# AgentOS Memory\n\n${entries.map(item => `- ${item}`).join('\n')}\n` : '';
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, body, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
}

export async function addMemory(fact, file = defaultFile()) {
  const clean = String(fact).replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('Provide a fact to remember, e.g. /memory add Prefer pytest.');
  const entries = await loadEntries(file);
  if (entries.some(item => item.toLowerCase() === clean.toLowerCase())) {
    return { added: false, entries };
  }
  entries.push(clean);
  await saveEntries(entries, file);
  return { added: true, entries };
}

export async function searchMemory(query, file = defaultFile()) {
  const needle = String(query ?? '').trim().toLowerCase();
  const entries = await loadEntries(file);
  return entries
    .map((text, index) => ({ index: index + 1, text }))
    .filter(item => !needle || item.text.toLowerCase().includes(needle));
}

export async function forgetMemory(target, file = defaultFile()) {
  const entries = await loadEntries(file);
  const raw = String(target ?? '').trim();
  if (!raw) throw new Error('Specify a memory number or keyword, e.g. /memory forget 1');
  let removed = [];
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    if (idx < 0 || idx >= entries.length) throw new Error(`Memory #${raw} does not exist.`);
    removed = entries.splice(idx, 1);
  } else {
    const needle = raw.toLowerCase();
    const kept = [];
    for (const item of entries) {
      if (item.toLowerCase().includes(needle)) removed.push(item);
      else kept.push(item);
    }
    if (!removed.length) throw new Error(`No memory matching "${raw}".`);
    entries.splice(0, entries.length, ...kept);
  }
  await saveEntries(entries, file);
  return { removed, remaining: entries.length };
}

export async function clearMemory(file = defaultFile()) {
  await saveEntries([], file);
}

export async function memoryPrompt(file = defaultFile()) {
  const entries = await loadEntries(file);
  if (!entries.length) return '';
  let block = '<agentos_memory>\n';
  for (const item of entries) {
    const line = `- ${item}\n`;
    if (Buffer.byteLength(block + line + '</agentos_memory>', 'utf8') > MAX_PROMPT_BYTES) break;
    block += line;
  }
  return `${block}</agentos_memory>`;
}
