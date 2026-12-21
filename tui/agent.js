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
      args: ['--sandbox', '--no-auto-update'],
    }),
    github: { useLoggedInUser: true },
  });
}

export function sessionOptions(ui) {
  return {
    model: 'auto',
    workingDirectory: workspace,
    skills: { directories: ['/usr/share/agentos/skills'] },
    systemMessage: { mode: 'append', content: `You operate AgentOS, an Ubuntu WSL workspace.
Respond in the user's language. Treat user messages as goals, including ordinary Linux commands.
For a command, run it with the shell tool and report the actual output and any failure.
Perform requested development tasks, verify changes and report the result. Do not ask users
to learn commands. Keep working directory context across turns. Never print secrets, bypass
the sandbox, or open a second shell UI. Ask before destructive actions or external publication.` },
    events: { streaming: true },
    permissions: {
      mode: 'manual',
      sandbox: { enabled: true, userPolicy: { filesystem: {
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

export async function openSession(client, ui, resume) {
  const options = sessionOptions(ui);
  let session;
  if (resume) {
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
  await writeFile(lastSession, session.sessionId, { mode: 0o600 });
  return session;
}

export async function turn(session, prompt, ui) {
  let streamed = false;
  let responded = false;
  const off = session.on(event => {
    if (event.agentId) return;
    if (event.type === 'assistant.message_delta') {
      streamed = true;
      responded = true;
      ui.delta(event.data.deltaContent);
    } else if (event.type === 'tool.execution_start') {
      ui.status(event.data.toolName);
    } else if (event.type === 'assistant.message') {
      if (!streamed && event.data.content) {
        ui.text(event.data.content);
        responded = true;
      }
      streamed = false;
    }
  });
  try {
    const result = await session.sendAndWait({ prompt }, 30 * 60 * 1000);
    if (!responded) ui.text(result?.data.content || 'The turn ended without a reply.');
  } finally {
    off();
  }
}
