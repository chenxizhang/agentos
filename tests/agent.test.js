import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionOptions, turn } from '../tui/agent.js';
import { localCommand } from '../tui/local.js';

test('only fixed direct actions match, never compound commands or arbitrary arguments', () => {
  assert.deepEqual(localCommand('gh auth status'), ['/usr/local/bin/gh', 'auth', 'status']);
  assert.deepEqual(localCommand('我在哪个目录？'), ['/usr/bin/pwd']);
  for (const text of ['hi', 'ls; id', 'ls -l /mnt/c', 'gh auth status --show-token', '帮我写一个程序']) {
    assert.equal(localCommand(text), undefined);
  }
});

test('permission requests show the command, require consent and deny bypass', async () => {
  const prompts = [];
  const { permissions } = sessionOptions({
    confirm: async message => { prompts.push(message); return prompts.length === 1; },
    text() {},
  });
  const request = { kind: 'shell', fullCommandText: 'uname -s' };
  assert.deepEqual(await permissions.onRequest(request), { kind: 'approve-once' });
  assert.match(prompts[0], /uname -s/);
  assert.deepEqual(await permissions.onRequest(request), { kind: 'reject' });
  await permissions.onRequest({ ...request, requestSandboxBypass: true });
  assert.equal(prompts.length, 2);
});

test('one streamed answer per turn, including multi-step tool use', async () => {
  const messages = [];
  let listener;
  const session = {
    on(fn) { listener = fn; return () => { listener = null; }; },
    async sendAndWait({ prompt }) {
      assert.equal(prompt, 'hi');
      listener({ type: 'assistant.message_delta', data: { deltaContent: 'Hello' } });
      listener({ type: 'assistant.message', data: { content: 'Hello' } });
      listener({ type: 'tool.execution_start', data: { toolName: 'bash' } });
      listener({ type: 'assistant.message', data: { content: 'Done' } });
    },
  };
  const append = value => messages.push(value);
  await turn(session, 'hi', { text: append, status: append, delta: append });
  assert.deepEqual(messages, ['Hello', 'bash', 'Done']);
  assert.equal(listener, null);
});
