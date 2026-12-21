import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters as plain } from 'node:util';
import { catalog, invoke, parseHelp, parseSlash } from '../tui/commands.js';
import { frame, layoutInput, markdown } from '../tui/render.js';
import { Terminal } from '../tui/terminal.js';

test('command palette merges CLI help, session aliases and skill visibility without duplicates', () => {
  const commands = parseHelp('  Help:\n    /mode  switch mode\n    /client-only   host action\n');
  const actions = catalog({ commands }, [
    { name: 'mode', aliases: ['go'], kind: 'builtin', description: 'Mode' },
    { name: 'local-test', kind: 'skill', description: 'Test' },
  ], [
    { name: 'local-test', enabled: true, userInvocable: true },
    { name: 'disabled', enabled: false },
    { name: 'private', enabled: true, userInvocable: false },
  ]);
  const find = text => parseSlash(text, actions);
  assert.equal(find('/go now').name, 'mode');
  assert.equal(find('/client-only').action.type, 'CLI only');
  assert.equal(find('/private').action.type, 'Agent skill');
  assert.equal(find('/disabled').action, undefined);
  assert.equal(actions.filter(a => a.name === 'local-test').length, 1);
  assert.equal(find('/local-test first\nsecond').input, 'first\nsecond');
  assert.equal(find('/home/agent/workspace'), undefined);
});

test('runtime text is displayed locally; only SDK agent prompts become turns', async () => {
  const session = { rpc: { commands: { invoke: async ({ name, input }) =>
    name === 'usage' ? { kind: 'text', text: 'usage report' } :
      { kind: 'agent-prompt', prompt: 'resolved skill', displayPrompt: input } } } };
  const seen = [];
  const display = { add: (...args) => seen.push(args) };
  assert.equal(await invoke(session, { name: 'usage' }, display), undefined);
  assert.deepEqual(seen, [['local', 'usage report']]);
  assert.deepEqual(await invoke(session, { name: 'test', input: 'task' }, display),
    { prompt: 'resolved skill', displayPrompt: 'task' });
  await assert.rejects(invoke(session, { name: 'voice', action: { type: 'CLI only' } }, display), /native CLI/);
});

test('wide characters wrap at cell boundaries and pasted lines do not submit', () => {
  assert.deepEqual(layoutInput('ab你好', 3, 5), { rows: ['ab你', '好'], cursorX: 0, cursorY: 1 });
  const screen = new Terminal();
  screen.draw = () => {};
  screen.key(undefined, { name: 'paste-start' });
  screen.key('text', { sequence: '你好\r\nworld' });
  screen.key(undefined, { name: 'paste-end' });
  assert.equal(screen.draft, '你好\nworld');
  assert.deepEqual(screen.history, []);
  screen.setDraft('hello👩‍💻');
  screen.key(undefined, { name: 'backspace' });
  assert.equal(screen.draft, 'hello');
});

test('rendering strips terminal escapes and formats Markdown, keeping input on screen', () => {
  const lines = markdown('## **Title**\n```js\nconst x = 1;\n```\n\x1b[2J', 40);
  assert.ok(!lines.join('').includes('\x1b[2J'));
  assert.equal(plain(lines[0]), 'Title');
  assert.ok(plain(lines[2]).includes('const x = 1'));
  const screen = new Terminal();
  screen.model = 'auto';
  screen.actions = catalog({});
  screen.setDraft('/mo');
  const view = frame(screen, 45, 14);
  assert.equal(view.lines.length, 14);
  assert.ok(view.lines.some(line => line.includes('/model')));
  assert.match(plain(view.lines[view.row - 1]), /❯ \/mo/);
});
