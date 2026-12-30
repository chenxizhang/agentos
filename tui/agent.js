import { CopilotClient, RuntimeConnection, ToolSet } from '@microsoft/copilot-sdk';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import {
  DEFAULTS,
  PROVIDER_CUSTOM_NAME,
  PROVIDER_LOCAL_NAME,
  formatBoundaryKey,
  normalizeProvider,
  providerBoundaryEndpoint,
  providerBoundaryKey,
  providerBoundaryLabel,
  providerSelectionId,
} from './prefs.js';

const lastSession = `${homedir()}/.config/agentos/session`;
const sessionProvidersFile = `${homedir()}/.config/agentos/session-providers.json`;
const workspace = process.cwd();

const DESTRUCTIVE_SHELL = /\b(?:rm\s+-[^\s]*r[^\s]*f|rm\s+-[^\s]*f[^\s]*r|mkfs\b|dd\s+if=|shutdown|reboot|chmod\s+-R\s+777|git\s+reset\s+--hard|git\s+clean\s+-[^\s]*f|git\s+push\s+(?:[^\n]*--force|[^\n]*-f\b))\b/i;
const EXTERNAL_PUBLISH = /\b(?:git\s+push\b|gh\s+(?:pr\s+(?:create|merge)|release\s+create|issue\s+create)|npm\s+publish\b|twine\s+upload\b|curl\s+[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--data|-d\s))\b/i;

export const FREEHAND_PROMPT = `You operate AgentOS on Ubuntu 26.04.1 LTS (WSL) inside a Linux bubblewrap sandbox.
Workspace: ~/workspace (current working directory). Windows drives /mnt/c, /mnt/d, /mnt/e are denied by sandbox policy.
Tools available in bash: git, gh (sandbox-authenticated), rg, fd, jq, python3 (with venv), uv, node, curl, agent-browser.
Reusable skills live in /usr/share/agentos/skills; load them with the skill tool when relevant.
Respond in the user's language. Treat user messages as goals, including ordinary Linux commands.
Use bash directly, verify outcomes, and give concise, factual progress updates without private reasoning.
Never run interactive sign-in inside a tool, never print secrets, and never attempt to bypass the sandbox.
Ask before destructive operations or external publication (git push, PR merge, releases).`;

const STANDARD_PROMPT = `You operate AgentOS, an Ubuntu WSL workspace.
Respond in the user's language. Treat user messages as goals, including ordinary Linux commands.
For a command, run it with the shell tool and report the actual output and any failure.
For GitHub operations, use gh or HTTPS git with sandbox-provided authentication.
Never run interactive sign-in inside a tool. If authentication fails, report the actual
failure and suggest connecting GitHub in AgentOS. Do not assume a network error means logout.
Answer simple questions directly. For multi-step tasks briefly state the next action,
then use tools. Give short, verifiable progress updates, not private reasoning.
Perform requested development tasks, verify changes and report the result. Do not ask users
to learn commands. Keep working directory context across turns. Never print secrets, bypass
the sandbox, or open a second shell UI. Ask before destructive actions or external publication.`;

function isOutsideWorkspace(targetPath, root = workspace) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  if (!targetPath.startsWith('/')) return false;
  const rel = relative(resolve(root), resolve(targetPath));
  return rel.startsWith('..') || rel.startsWith('/');
}

export function requiresConfirmation(request, permissionMode = DEFAULTS.permission, root = workspace) {
  if (permissionMode === 'safe') return true;
  if (permissionMode === 'yolo') return true; // In allow-all mode, SDK only invokes onRequest for mandatory escalations.
  // Balanced mode: auto-approve ordinary reads and workspace-local actions; confirm risky/external/out-of-workspace actions.
  const cmd = request.fullCommandText ?? '';
  if (cmd && (DESTRUCTIVE_SHELL.test(cmd) || EXTERNAL_PUBLISH.test(cmd))) return true;
  const target = request.fileName ?? request.path;
  if (target && isOutsideWorkspace(target, root)) return true;
  if (request.sandboxPathGrant || request.kind === 'mcp' || request.kind === 'url') return true;
  return false;
}

export function sandboxPolicy(auth = { gh: true, git: true }) {
  return {
    enabled: true,
    ...(auth ? { auth } : {}),
    userPolicy: {
      filesystem: {
        platforms: {
          linux: {
            deniedPaths: ['/mnt/c', '/mnt/d', '/mnt/e', `${homedir()}/.config/agentos`],
          },
        },
      },
    },
  };
}

export function providerProtocolType(type) {
  if (type === 'anthropic') return 'anthropic';
  if (type === 'azure_openai') return 'azure';
  return 'openai';
}

export function providerSessionConfig(rawProvider = DEFAULTS.provider) {
  const provider = normalizeProvider(rawProvider);
  const cloud = provider.mode === 'cloud';
  if (cloud) {
    return {
      github: { capi: { enabled: true } },
      inference: { defaultProvider: null },
    };
  }
  const name = provider.mode === 'custom' ? PROVIDER_CUSTOM_NAME : PROVIDER_LOCAL_NAME;
  return {
    github: { capi: { enabled: false } },
    inference: {
      providers: [{
        name,
        type: providerProtocolType(provider.type),
        modelProvider: provider.type,
        baseUrl: provider.baseUrl,
        ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
      }],
      models: [{
        id: provider.model,
        provider: name,
        modelId: provider.model,
        wireModel: provider.model,
        name: provider.model,
      }],
      defaultProvider: name,
    },
  };
}

export function createClient(provider = DEFAULTS.provider) {
  return createClientWithProvider(provider);
}

export function createClientWithProvider(rawProvider = DEFAULTS.provider) {
  const provider = normalizeProvider(rawProvider);
  const cloud = provider.mode === 'cloud';
  return new CopilotClient({
    mode: 'coding-agent',
    runtime: RuntimeConnection.forSpawnedStdio({
      path: '/usr/local/bin/copilot', workingDirectory: workspace,
      args: ['--sandbox', '--no-auto-update'],
    }),
    github: { useLoggedInUser: cloud },
  });
}

function displayWorkspace(root) {
  const home = homedir();
  const abs = resolve(root);
  const display = abs === home ? '~' : abs.startsWith(`${home}/`) ? `~${abs.slice(home.length)}` : abs;
  return JSON.stringify(display).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ch =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function sessionOptions(ui, model = 'auto', config = {}) {
  const permission = config.permission ?? DEFAULTS.permission;
  const harness = config.harness ?? DEFAULTS.harness;
  const effort = config.effort ?? DEFAULTS.effort;
  const provider = normalizeProvider(config.provider);
  const memory = config.memory ?? '';
  const root = config.workspace ?? workspace;
  const cloud = provider.mode === 'cloud';
  const sessionModel = cloud
    ? model
    : (model === 'auto' ? providerSelectionId(provider) : model);
  const providerConfig = providerSessionConfig(provider);

  const basePrompt = harness === 'freehand'
    ? FREEHAND_PROMPT.replace('Workspace: ~/workspace', () => `Workspace: ${displayWorkspace(root)}`)
    : STANDARD_PROMPT;
  const content = memory ? `${basePrompt}\n\n${memory}` : basePrompt;

  const options = {
    model: sessionModel,
    workingDirectory: root,
    skills: { directories: ['/usr/share/agentos/skills'] },
    github: providerConfig.github,
    systemMessage: { mode: harness === 'freehand' ? 'replace' : 'append', content },
    events: { streaming: true },
    permissions: {
      mode: permission === 'yolo' ? 'allow-all' : 'manual',
      sandbox: sandboxPolicy(),
      async onRequest(request) {
        if (request.requestSandboxBypass || request.requestSandboxPermissive) {
          ui.text('Sandbox bypass blocked.');
          return { kind: 'reject' };
        }
        const detail = request.fullCommandText ?? request.fileName ?? request.path ??
          request.url ?? request.toolName ?? request.intention;
        if (!detail) {
          ui.text(`Blocked a ${request.kind} request with no action details.`);
          return { kind: 'reject' };
        }
        if (!requiresConfirmation(request, permission, root)) {
          return { kind: 'approve-once' };
        }
        const preview = [request.kind, detail, request.diff, request.serverName,
          request.args && JSON.stringify(request.args), request.sandboxPathGrant &&
          JSON.stringify(request.sandboxPathGrant)].filter(Boolean).join('\n');
        return { kind: await ui.confirm(preview) ? 'approve-once' : 'reject' };
      },
    },
    interaction: {
      async onUserInputRequest({ question, choices = [], allowFreeform }) {
        const label = [question, ...choices].join('\n');
        let answer;
        do {
          answer = await ui.ask(label);
        } while (allowFreeform === false && choices.length && !choices.includes(answer));
        return { answer, wasFreeform: !choices.includes(answer) };
      },
    },
  };

  if (harness === 'freehand') {
    options.tools = {
      availableTools: new ToolSet().addBuiltIn(['bash', 'ask_user', 'skill']),
    };
  }
  if (providerConfig.inference) {
    options.inference = { ...(options.inference ?? {}), ...providerConfig.inference };
  }
  if (effort && effort !== 'auto') {
    options.inference = { ...(options.inference ?? {}), reasoningEffort: effort };
  }
  return options;
}

export async function openSession(client, ui, resume, model, config = {}) {
  const options = sessionOptions(ui, model, config);
  let session;
  if (typeof resume === 'string') {
    session = await client.resumeSession(resume, options);
  } else if (resume) {
    let id;
    try {
      id = (await readFile(lastSession, 'utf8')).trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error('No previous AgentOS session yet. Describe a new task.');
    }
    session = await client.resumeSession(id, options);
  } else {
    session = await client.createSession(options);
  }
  return session;
}

async function readSessionBoundaries(file = sessionProvidersFile) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function recordSessionBoundary(sessionId, provider = DEFAULTS.provider, file = sessionProvidersFile) {
  if (!sessionId) return;
  const map = await readSessionBoundaries(file);
  delete map[sessionId];
  map[sessionId] = providerBoundaryKey(provider);
  const entries = Object.entries(map).slice(-200);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
}

export async function getSessionBoundary(sessionId, file = sessionProvidersFile) {
  if (!sessionId) return null;
  const map = await readSessionBoundaries(file);
  return typeof map[sessionId] === 'string' ? map[sessionId] : null;
}

export async function resolveResumeTarget(resume, file = lastSession) {
  if (typeof resume === 'string') return resume;
  if (!resume) return false;
  try {
    const id = (await readFile(file, 'utf8')).trim();
    if (!id) throw new Error('No previous AgentOS session yet. Describe a new task.');
    return id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('No previous AgentOS session yet. Describe a new task.');
  }
}

export async function confirmSessionTransfer(sessionId, provider, ui, file = sessionProvidersFile) {
  if (!sessionId) return true;
  const recorded = await getSessionBoundary(sessionId, file);
  const target = providerBoundaryKey(provider);
  if (recorded === target) return true;
  if (recorded && providerBoundaryEndpoint(recorded) === providerBoundaryEndpoint(target)) {
    return ui.confirm(
      `Transfer conversation history to ${providerBoundaryLabel(provider)} with a different API key?`
    );
  }
  return ui.confirm(
    `Transfer conversation history from ${formatBoundaryKey(recorded)} to ${providerBoundaryLabel(provider)}?`
  );
}

export async function rememberSession(session, provider = DEFAULTS.provider, opts = {}) {
  const { sessionFile = lastSession, boundariesFile = sessionProvidersFile } = opts;
  await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 });
  await writeFile(sessionFile, session.sessionId, { mode: 0o600 });
  await recordSessionBoundary(session.sessionId, provider, boundariesFile);
}

export async function turn(session, prompt, ui) {
  let streamed = false;
  let responded = false;
  const tools = new Map();
  let actualModel;
  let thinking = false;
  ui.status('Waiting for model');
  const off = session.on(event => {
    if (event.type === 'tool.execution_complete') {
      for (const edit of event.data.fileEdits ?? []) ui.file?.(edit.path);
    }
    if (event.agentId) return;
    const { type, data } = event;
    if (type === 'assistant.turn_start') {
      thinking = false;
      ui.status('Waiting for reply');
    } else if (type === 'assistant.reasoning_delta' && !thinking && !streamed) {
      thinking = true;
      ui.status('Thinking');
    } else if (type === 'assistant.service_tier_wait') {
      ui.status('Queued by provider');
    } else if (type === 'session.compaction_start') {
      ui.status('Summarizing context');
    } else if (type === 'session.compaction_complete') {
      ui.status('Waiting for reply');
    } else if (type === 'assistant.usage') {
      actualModel = data.model ?? actualModel;
    } else if (type === 'session.usage_info' && data.tokenLimit > 0) {
      ui.context(data.currentTokens, data.tokenLimit);
    } else if (type === 'assistant.message_delta') {
      if (!data.deltaContent) return;
      streamed = true;
      responded = true;
      ui.delta(data.deltaContent);
    } else if (type === 'tool.execution_start') {
      tools.set(data.toolCallId, { name: data.toolName, start: performance.now() });
      ui.status(`Running ${data.toolName}`);
    } else if (type === 'tool.execution_complete') {
      const tool = tools.get(data.toolCallId);
      if (!tool) return;
      tools.delete(data.toolCallId);
      const detail = [data.sandboxed && 'Sandboxed', data.fileEdits?.length && `${data.fileEdits.length} file edits`,
        data.shellExecution?.exitCode != null && `Exit ${data.shellExecution.exitCode}`].filter(Boolean).join(' · ');
      ui.activity(`${data.success ? '✓' : '✗'} ${tool.name}  ${((performance.now() - tool.start) / 1000).toFixed(1)}s`,
        detail || (data.success ? 'Completed' : 'Failed'));
      ui.status(tools.size ? `Running ${tools.size} tools` : 'Waiting for reply');
    } else if (type === 'assistant.message') {
      if (!streamed && data.content) {
        ui.text(data.content);
        responded = true;
      }
      streamed = false;
    }
  });
  try {
    const result = await session.sendAndWait(typeof prompt === 'string' ? { prompt } : prompt, 30 * 60 * 1000);
    if (!responded) ui.text(result?.data.content || 'The turn ended without a reply.');
    return actualModel;
  } finally {
    off();
  }
}
