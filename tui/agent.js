import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';

const lastSession = `${homedir()}/.config/agentos/session`;
const workspace = process.cwd();

export function createClient() {
  return new CopilotClient({
    mode: 'coding-agent',
    runtime: RuntimeConnection.forSpawnedStdio({
      path: '/usr/local/bin/copilot', workingDirectory: workspace,
      args: ['--sandbox', '--yolo', '--no-auto-update'],
    }),
    github: { useLoggedInUser: true },
  });
}

export function sessionOptions(ui, model = 'auto') {
  return {
    model,
    workingDirectory: workspace,
    skills: { directories: ['/usr/share/agentos/skills'] },
    systemMessage: { mode: 'append', content: `You operate AgentOS, an Ubuntu WSL workspace.
Respond in the user's language. Treat user messages as goals, including ordinary Linux commands.
For a command, run it with the shell tool and report the actual output and any failure.
For GitHub operations, use gh or HTTPS git with sandbox-provided authentication.
Never run interactive sign-in inside a tool. If authentication fails, report the actual
failure and suggest connecting GitHub in AgentOS. Do not assume a network error means logout.
Answer simple questions directly. For multi-step tasks briefly state the next action,
then use tools. Give short, verifiable progress updates, not private reasoning.
Perform requested development tasks, verify changes and report the result. Do not ask users
to learn commands. Keep working directory context across turns. Never print secrets, bypass
the sandbox, or open a second shell UI. Ask before destructive actions or external publication.` },
    events: { streaming: true },
    permissions: {
      mode: 'allow-all',
      sandbox: { enabled: true, auth: { gh: true, git: true }, userPolicy: { filesystem: {
        platforms: { linux: { deniedPaths: ['/mnt/c', '/mnt/d', '/mnt/e'] } },
      } } },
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
}

export async function openSession(client, ui, resume, model) {
  const options = sessionOptions(ui, model);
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

export async function rememberSession(session) {
  await writeFile(lastSession, session.sessionId, { mode: 0o600 });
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
