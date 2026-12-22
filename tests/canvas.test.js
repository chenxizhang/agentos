import test from 'node:test';
import assert from 'node:assert/strict';
import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { Canvas, preview } from '../tui/canvas.js';
import { Terminal } from '../tui/terminal.js';
import { frame } from '../tui/render.js';

const require = createRequire(new URL('../tui/package.json', import.meta.url));
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'agentos-preview-'));
  const canvas = new Canvas(() => {}, root);
  t.after(async () => {
    canvas.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, canvas };
}

test('fragmented SGR wheel events route by pane without typing or recalling history', () => {
  const input = new PassThrough();
  const screen = new Terminal();
  screen.schedule = screen.draw = () => {};
  screen.history = ['old prompt'];
  screen.setDraft('正在输入');
  screen.canvasArea = { x: 61, bottom: 24 };
  emitKeypressEvents(input);
  input.on('keypress', (value, key) => screen.key(value, key));
  input.write('\x1b[<64;');
  input.write('10;20M\x1b[<64;10;20M\x1b[<65;10;20M\x1b[<65;70;20M');
  assert.equal(screen.scroll, 3);
  assert.equal(screen.canvas.offset, 3);
  assert.equal(screen.draft, '正在输入');
  input.write('\x1b[A');
  assert.equal(screen.draft, 'old prompt');
  input.write('\x1b[200~a\x1b[<64;11;12Mb\x1b[201~');
  assert.equal(screen.scroll, 3);
});

test('scroll anchor stays put while the agent appends text and tool events', () => {
  const screen = new Terminal();
  screen.schedule = () => {};
  screen.add('agent', Array.from({ length: 70 }, (_, i) => `line ${i}`).join('\n'));
  screen.scroll = 12;
  const before = frame(screen, 90, 18);
  screen.anchor = before.anchor;
  screen.entries.at(-1).text += '\nnew line';
  screen.add('tool', 'completed');
  const after = frame(screen, 90, 18);
  assert.equal(after.offset, 14);
  assert.deepEqual(before.lines.slice(2, 12), after.lines.slice(2, 12));
});

test('live updates follow files, pinning preserves selection, closing stops all watchers', async t => {
  const { root, canvas } = await workspace(t);
  await mkdir(join(root, 'report'));
  await writeFile(join(root, 'report/a.md'), '# First');
  await canvas.show();
  assert.equal(canvas.content.text, '# First');
  await wait(20);
  await writeFile(join(root, 'report/b.md'), 'Second');
  for (let attempt = 0; attempt < 40 && canvas.content.text !== 'Second'; attempt++) await wait(50);
  assert.equal(canvas.content.text, 'Second');
  await canvas.move(1);
  assert.equal(canvas.content.path, 'report/a.md');
  canvas.changed('report/b.md');
  assert.equal(canvas.content.path, 'report/a.md');
  canvas.close();
  assert.equal(canvas.watchers.size, 0);
  assert.equal(canvas.content, undefined);
});

test('preview refuses hidden files, outside paths, links, binary data and oversized images', async t => {
  const { root } = await workspace(t);
  await writeFile(join(root, '.env'), 'private');
  await symlink('.env', join(root, 'link.txt'));
  await writeFile(join(root, 'data.bin'), Buffer.from([0, 1]));
  await writeFile(join(root, 'large.png'), Buffer.alloc(12 * 1024 * 1024 + 1));
  for (const file of ['.env', '../outside', 'link.txt', 'data.bin', 'large.png']) {
    await assert.rejects(preview(root, file));
  }
});

test('PNG and JPEG render in true color, with stacked layout in narrow terminals', async t => {
  const { root, canvas } = await workspace(t);
  const screen = new Terminal();
  screen.canvas = canvas;
  const image = { width: 2, height: 2, data: Buffer.from('ff0000ffff0000ff0000ffff0000ffff', 'hex') };
  for (const [name, bytes] of [['a.png', PNG.sync.write(image)], ['b.jpg', jpeg.encode(image).data]]) {
    await writeFile(join(root, name), bytes);
    await canvas.show(name);
    assert.equal(canvas.content.image.width, 2);
    for (const cols of [62, 108]) {
      const view = frame(screen, cols, 24);
      assert.equal(view.lines.length, 24);
      assert.ok(view.lines.some(line => plain(line).includes(name)));
      assert.ok(view.lines.some(line => line.includes('38;2;') && line.includes('▀')));
      assert.match(plain(view.lines[view.row - 1]), /❯/);
    }
  }
});
