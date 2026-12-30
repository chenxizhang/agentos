import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';

const run = promisify(execFile);
const local = new Set(`help new clear exit quit search model models resume login logout user
  settings config footer statusline theme version copy diff pr ask tasks agent lsp instructions
  fork rewind terminal-setup diagnose subagents skills skill limits environments restart refine feedback
  collect-debug-logs ide undo permission harness effort memory update provider local`.split(/\s+/));
const extras = {
  help: 'Browse commands and skills',
  model: 'Choose the model for this workspace',
  provider: 'Switch between local/cloud/custom model providers',
  local: 'Install, start, stop, or pull models for the local Ollama server',
  effort: 'Set model reasoning effort (auto, low, medium, high, xhigh)',
  harness: 'Switch between FreeHand minimal and Standard agent harness',
  permission: 'Choose Safe, Balanced, or YOLO permission mode',
  undo: 'Restore workspace files from an automatic checkpoint',
  memory: 'View, add, search, or forget persistent AgentOS memory',
  tasks: 'View and manage SDK background tasks and systemd user timers',
  update: 'Check, apply, or roll back user-scoped AgentOS runtime updates',
  new: 'Start a fresh conversation',
  resume: 'Pick a previous workspace session',
  skills: 'Browse installed skills',
  history: 'Search your recent inputs',
  canvas: 'Toggle live workspace previews, or open a file by path',
  files: 'Choose a recent workspace file to preview',
  preview: 'Preview a workspace file in Canvas',
  interact: 'Run a trusted local HTML page with JavaScript in Canvas',
  workspace: 'Open the workspace in Windows Explorer',
  doctor: 'Check local tools and connectivity',
  github: 'Connect GitHub CLI',
  exit: 'Close AgentOS',
};

export function parseHelp(text) {
  const items = [];
  for (const line of stripVTControlCharacters(text).split('\n')) {
    const match = line.match(/^\s+\/([\w-]+)\s+(.+)$/);
    if (match) items.push({ name: match[1], description: match[2] });
  }
  return items;
}

export async function installedCatalog() {
  const options = {
    timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, COPILOT_OFFLINE: 'true' },
  };
  const [help, skills] = await Promise.all([
    run('/usr/local/bin/copilot', ['help', 'commands'], options),
    run('/usr/local/bin/copilot', ['skill', 'list', '--json'], options),
  ]);
  return { commands: parseHelp(help.stdout), skills: JSON.parse(skills.stdout) };
}

export function catalog({ commands = [], skills = [] } = {}, runtime = [], liveSkills) {
  const all = new Map();
  const add = (name, description, type, aliases = []) => {
    const label = `/${name}`;
    const summary = (description || name).replace(/\s+/g, ' ').trim();
    all.set(name, { name, label, aliases, type, summary, detail: `${type} · ${summary}` });
  };
  for (const [name, description] of Object.entries(extras)) add(name, description, 'AgentOS');
  for (const command of commands) {
    if (!all.has(command.name)) add(command.name, command.description, local.has(command.name) ? 'AgentOS' : 'CLI only');
  }
  for (const command of runtime) {
    const { name, description, kind, aliases } = command;
    add(name, extras[name] ?? description, kind === 'skill' ? 'Skill' : local.has(name) ? 'AgentOS' : 'SDK', aliases);
  }
  for (const skill of liveSkills ?? skills) {
    const name = skill.commandName || skill.name;
    if (skill.enabled === false || all.has(name)) continue;
    const hidden = skill.userInvocable === false || (skill.userInvocable == null && skill.source === 'builtin');
    add(name, skill.description, hidden ? 'Agent skill' : 'Skill');
  }
  const aliases = [];
  for (const item of all.values()) {
    for (const alias of item.aliases) {
      if (!all.has(alias)) aliases.push({ ...item, label: `/${alias}`, detail: `Alias · ${item.label}`, aliases: [] });
    }
  }
  return [...all.values(), ...aliases];
}

export function parseSlash(input, actions) {
  const match = input.match(/^\/([\w.:-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return;
  const name = match[1].toLowerCase();
  const action = actions.find(item => item.label.toLowerCase() === `/${name}`);
  return { name: action?.name ?? name, input: match[2] ?? '', action };
}

export async function refreshCommands(session, terminal) {
  const [{ commands }, { skills }] = await Promise.all([session.rpc.commands.list(), session.rpc.skills.list()]);
  terminal.runtime = commands;
  terminal.skills = skills;
  terminal.actions = catalog(terminal.installed, commands, skills);
  terminal.schedule();
}

const DISABLED_SANDBOX_SOURCES = new Set(['user_disabled', 'session_disabled', 'unsupported_host']);

export function isSandboxEnabled(sandbox) {
  if (!sandbox) return false;
  if (sandbox.disabledForSession) return false;
  if (sandbox.sessionOverride === false) return false;
  if (DISABLED_SANDBOX_SOURCES.has(sandbox.configSource)) return false;
  return Boolean(sandbox.config?.enabled);
}

export function applySandboxState(terminal, sandbox, { minSeq } = {}) {
  const currentSeq = terminal.sandboxSeq ?? 0;
  const hasVersion = typeof sandbox?.incarnation === 'number' && typeof sandbox?.revision === 'number';
  const hasCurrentVersion = typeof terminal.sandboxIncarnation === 'number' &&
    typeof terminal.sandboxRevision === 'number';
  const sameIncarnation = hasVersion && hasCurrentVersion &&
    sandbox.incarnation === terminal.sandboxIncarnation;
  if (sameIncarnation && sandbox.revision < terminal.sandboxRevision) {
    return terminal.sandboxEnabled;
  }
  if (minSeq !== undefined && currentSeq > minSeq &&
    (!sameIncarnation || sandbox.revision === terminal.sandboxRevision)) {
    return terminal.sandboxEnabled;
  }
  const enabled = isSandboxEnabled(sandbox);
  terminal.sandboxSeq = currentSeq + 1;
  terminal.sandboxIncarnation = hasVersion ? sandbox.incarnation : undefined;
  terminal.sandboxRevision = hasVersion ? sandbox.revision : undefined;
  terminal.sandboxEnabled = enabled;
  terminal.sandbox = enabled ? 'Sandbox' : 'Sandbox (disabled)';
  terminal.schedule?.();
  return enabled;
}

export async function refreshStatus(session, terminal) {
  const seq = terminal.sandboxSeq ?? 0;
  const attachment = terminal.sandboxAttachment;
  const [mode, permission, sandbox] = await Promise.all([
    session.rpc.mode.get(), session.rpc.permissions.getMode(), session.rpc.sandbox.getState(),
  ]);
  if (terminal.sandboxAttachment !== attachment) return;
  terminal.mode = mode;
  if (!terminal.prefs?.permission) {
    terminal.permission = permission.mode === 'allow-all' ? 'YOLO' : permission.mode;
  }
  applySandboxState(terminal, sandbox, { minSeq: seq });
}

// Only prompts explicitly returned by the runtime are model input.
export async function invoke(session, command, terminal, ui) {
  const { name, input, action } = command;
  if (action?.type === 'CLI only') {
    throw new Error(`/${name} requires the native CLI host. ${action.summary}`);
  }
  if (action?.type === 'Agent skill') {
    throw new Error(`/${name} is agent-invoked only. Describe your task instead.`);
  }
  const result = await session.rpc.commands.invoke({ name, input });
  if (result.runtimeSettingsChanged || ['permissions', 'allow-all', 'sandbox', 'reset-allowed-tools', 'autopilot', 'plan'].includes(name)) {
    await refreshStatus(session, terminal);
  }
  if (['skills', 'plugin'].includes(name)) await refreshCommands(session, terminal);
  switch (result.kind) {
    case 'agent-prompt':
      if (result.notice) ui.text(result.notice);
      if (result.mode) await session.rpc.mode.set({ mode: result.mode });
      return { prompt: result.prompt, displayPrompt: result.displayPrompt };
    case 'text':
      terminal.add(result.markdown ? 'agent' : 'local', result.text);
      break;
    case 'completed':
      ui.text(result.message ?? (result.mode ? `Mode: ${result.mode}` : `/${name} completed.`));
      break;
    case 'add-timeline-entry':
      ui.text(result.entry.text);
      if (result.prefillInput) terminal.setDraft(result.prefillInput);
      break;
    case 'select-subcommand':
      terminal.choose(result.title, result.options.map(option => ({
        label: option.name, detail: option.description, value: `/${result.command} ${option.name}`,
      })));
      break;
    case 'show-dialog':
      terminal.setDraft('/model');
      ui.text('Press Enter to choose a model.');
      break;
    case 'set-model':
      await session.setModel(result.model);
      terminal.model = (await session.rpc.model.getCurrent()).modelId;
      ui.text(`Model: ${terminal.model}`);
      break;
    case 'set-plan-model':
      ui.text(result.message);
      break;
    default:
      throw new Error(`Unsupported command response: ${result.kind}`);
  }
}
