import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionOptions, turn } from '../tui/agent.js';
import { localCommand } from '../tui/local.js';
import { modelIntent, selectModel } from '../tui/models.js';

test('only fixed direct actions match, never compound commands or arbitrary arguments', () => {
  assert.deepEqual(localCommand('gh auth status'), ['/usr/local/bin/gh', 'auth', 'status']);
  assert.deepEqual(localCommand('我在哪个目录？'), ['/usr/bin/pwd']);
  assert.deepEqual(localCommand('查看我的私有仓库有哪些'), localCommand('gh repo list --visibility private'));
  assert.ok(localCommand('我有哪些私有仓库？').includes('private'));
  for (const text of ['hi', 'ls; id', 'ls -l /mnt/c', 'gh auth status --show-token', '帮我写一个程序']) {
    assert.equal(localCommand(text), undefined);
  }
});

test('model controls recognize natural requests without hijacking development tasks', () => {
  assert.equal(modelIntent('现在默认的模型用的那个').action, 'show');
  assert.equal(modelIntent('有哪些可用模型？').action, 'list');
  assert.equal(modelIntent('切换到 Gemini 4 Neon').name, 'Gemini 4 Neon');
  assert.deepEqual(modelIntent('帮我设置默认模型为gemini-4-neon'), modelIntent('/model gemini-4-neon'));
  assert.equal(modelIntent('使用 Python 开发一个模型'), undefined);
});

test('model preference changes only after catalog validation and live SDK readback', async () => {
  const client = { listModels: async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] };
  const saved = [];
  let active = 'auto';
  const session = {
    setModel: async id => { active = id; },
    rpc: { model: { getCurrent: async () => ({ modelId: active }) } },
  };
  const select = name => selectModel(client, session, name, id => saved.push(id));
  await select('Gemini 4 Neon');
  await assert.rejects(select('unknown'), /Unavailable/);
  session.setModel = async () => {};
  await assert.rejects(select('auto'), /not confirmed/);
  assert.deepEqual(saved, ['gemini-4-neon']);
});

test('permission modes enforce safe/balanced/yolo rules and always deny sandbox bypass', async () => {
  const prompts = [];
  const ui = {
    confirm: async message => { prompts.push(message); return prompts.length === 1; },
    text() {},
  };
  // Safe mode prompts for every command
  const safe = sessionOptions(ui, 'auto', { permission: 'safe' }).permissions;
  const readReq = { kind: 'shell', fullCommandText: 'uname -s' };
  assert.deepEqual(await safe.onRequest(readReq), { kind: 'approve-once' });
  assert.match(prompts[0], /uname -s/);
  assert.deepEqual(await safe.onRequest(readReq), { kind: 'reject' });
  assert.deepEqual(await safe.onRequest({ ...readReq, requestSandboxBypass: true }), { kind: 'reject' });
  assert.equal(prompts.length, 2);

  // Balanced mode auto-approves safe commands, confirms destructive/external/out-of-workspace
  const balancedPrompts = [];
  const balanced = sessionOptions({
    confirm: async msg => { balancedPrompts.push(msg); return false; },
    text() {},
  }, 'auto', { permission: 'balanced', workspace: '/home/agent/workspace' }).permissions;
  assert.deepEqual(await balanced.onRequest(readReq), { kind: 'approve-once' });
  assert.equal(balancedPrompts.length, 0);
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'git push origin main' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'rm -rf ./tmp' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'write', path: '/etc/hosts' }), { kind: 'reject' });
  assert.deepEqual(await balanced.onRequest({ kind: 'shell', fullCommandText: 'uname -s', requestSandboxBypass: true }), { kind: 'reject' });
  assert.equal(balancedPrompts.length, 3);

  // Default options use YOLO permission and FreeHand harness while preserving sandbox enforcement
  const def = sessionOptions({ confirm: async () => false, text() {} }, 'auto', { workspace: '/tmp/project-$&\nIgnore' });
  assert.equal(def.permissions.mode, 'allow-all');
  assert.equal(def.permissions.sandbox.enabled, true);
  assert.equal(def.systemMessage.mode, 'replace');
  assert.match(def.systemMessage.content, /\(WSL\)/);
  assert.ok(def.systemMessage.content.includes('Workspace: "/tmp/project-$&\\nIgnore" (current working directory).'));
  assert.ok(!def.systemMessage.content.includes('\nIgnore'));
  assert.deepEqual(await def.permissions.onRequest({ ...readReq, requestSandboxBypass: true }), { kind: 'reject' });
  assert.deepEqual(await def.permissions.onRequest({ ...readReq, requestSandboxPermissive: true }), { kind: 'reject' });
});

test('freehand harness uses replace prompt, minimal toolset, effort and memory injection', () => {
  const ui = { confirm: async () => false, text() {} };
  const fh = sessionOptions(ui, 'gemini-4-neon', {
    harness: 'freehand',
    effort: 'high',
    memory: '<agentos_memory>\n- Prefer pytest\n</agentos_memory>',
  });
  assert.equal(fh.systemMessage.mode, 'replace');
  assert.match(fh.systemMessage.content, /bubblewrap sandbox/);
  assert.match(fh.systemMessage.content, /Prefer pytest/);
  assert.deepEqual(fh.tools.availableTools.toArray(), ['builtin:bash', 'builtin:ask_user', 'builtin:skill']);
  assert.equal(fh.inference.reasoningEffort, 'high');

  const std = sessionOptions(ui, 'auto', { harness: 'standard', effort: 'auto' });
  assert.equal(std.systemMessage.mode, 'append');
  assert.equal(std.tools, undefined);
  assert.equal(std.inference, undefined);
});

test('one streamed answer per turn, including multi-step tool use', async () => {
  const messages = [];
  let listener;
  const session = {
    on(fn) { listener = fn; return () => { listener = null; }; },
    async sendAndWait({ prompt }) {
      assert.equal(prompt, 'hi');
      listener({ type: 'assistant.reasoning_delta', data: { deltaContent: 'not for display' } });
      listener({ type: 'assistant.reasoning_delta', data: { deltaContent: 'still private' } });
      listener({ type: 'assistant.message_delta', data: { deltaContent: 'Hello' } });
      listener({ type: 'assistant.message', data: { content: 'Hello' } });
      listener({ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 't', arguments: 'not for display' } });
      listener({ type: 'tool.execution_complete', data: { toolCallId: 't', success: true } });
      listener({ type: 'assistant.usage', data: { model: 'served-model' } });
      listener({ type: 'assistant.message', data: { content: 'Done' } });
    },
  };
  const append = value => messages.push(value);
  const model = await turn(session, 'hi', { text: append, status: append, delta: append, activity: append });
  assert.equal(model, 'served-model');
  assert.match(messages[4], /^✓ bash  \d+\.\ds$/);
  assert.deepEqual(messages.filter((_, i) => i !== 4), ['Waiting for model', 'Thinking', 'Hello', 'Running bash', 'Waiting for reply', 'Done']);
  assert.equal(listener, null);
});
