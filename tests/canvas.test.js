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
import { Canvas, preview, decode } from '../tui/canvas.js';
import { Graphics, paintFrame } from '../tui/graphics.js';
import { Terminal } from '../tui/terminal.js';
import { frame, scrollbarLayout } from '../tui/render.js';

const require = createRequire(new URL('../tui/package.json', import.meta.url));
const sharp = require('sharp');
const { decode: readSixel } = require('sixel');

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

test('all image formats render in true color and as pixel-level Sixel rasters', async t => {
  const { root, canvas } = await workspace(t);
  const screen = new Terminal();
  screen.canvas = canvas;
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"><rect width="32" height="16" fill="red"/></svg>');
  for (const format of ['png', 'jpeg', 'gif', 'webp', 'svg']) {
    const name = `a.${format}`;
    const bytes = format === 'svg' ? svg : await sharp(svg).toFormat(format).toBuffer();
    await writeFile(join(root, name), bytes);
    await canvas.show(name);
    assert.equal(canvas.content.image.width, 32);
    const hd = await decode(bytes, undefined, { boxWidth: 480, boxHeight: 360, sixel: true });
    const stream = hd.frames[0].sixel;
    const actual = readSixel(stream.slice(stream.indexOf('q') + 1, -2));
    assert.equal(actual.width, 480);
    assert.equal(actual.height, 240);
    assert.ok((actual.data32[0] & 255) > 220);
    for (const cols of [62, 108]) {
      const view = frame(screen, cols, 24);
      assert.equal(view.lines.length, 24);
      assert.ok(view.lines.some(line => plain(line).includes(name)));
      assert.ok(view.lines.some(line => line.includes('38;2;') && line.includes('▀')));
      assert.match(plain(view.lines[view.row - 1]), /❯/);
    }
  }
});

test('terminal capability and size replies never enter a draft; dragging respects both pane minima', () => {
  const screen = new Terminal();
  screen.schedule = screen.draw = () => {};
  screen.graphics = new Graphics(screen.canvas, 'auto');
  screen.canvas.visible = true;
  screen.canvasArea = frame(screen, 80, 24).canvasArea;
  const input = new PassThrough();
  emitKeypressEvents(input);
  input.on('keypress', (value, key) => screen.key(value, key));
  input.write('draft\x1b[?61;1;');
  input.write('4;22c\x1b[6;18;9t');
  assert.equal(screen.canvas.sixel, true);
  assert.deepEqual(screen.canvas.cell, { width: 9, height: 18 });
  input.write(`\x1b[<0;${screen.canvasArea.divider};7M\x1b[<32;20;7M\x1b[<0;20;7m`);
  assert.equal(screen.dragging, false);
  assert.ok(screen.canvas.ratio > 0.42);
  const ratio = screen.canvas.ratio;
  input.write('\x1b[<32;60;7M');
  assert.equal(screen.canvas.ratio, ratio);
  input.write('\x1b[?1;2c');
  assert.equal(screen.canvas.sixel, false);
  assert.equal(screen.draft, 'draft');
  for (const cols of [76, 80, 120]) {
    const { divider } = frame(screen, cols, 24).canvasArea;
    assert.ok(divider >= 34 && divider <= cols - 26);
  }
});

test('fullscreen zoom, pan and escape preserve the conversation and cursor', () => {
  const screen = new Terminal();
  screen.schedule = screen.draw = () => {};
  screen.setDraft('keep me');
  screen.canvas.visible = true;
  screen.canvas.content = { image: {} };
  screen.key(null, { name: 'f10' });
  screen.key('+', {});
  screen.key(null, { name: 'right' });
  assert.ok(screen.canvas.zoom > 1 && screen.canvas.panX > 0);
  screen.key('0', {});
  assert.equal(screen.canvas.zoom, 1);
  screen.key(null, { name: 'escape' });
  assert.equal(screen.canvas.fullscreen, false);
  assert.equal(screen.canvas.visible, true);
  assert.equal(screen.draft, 'keep me');
});

test('Sixel is not erased by chat updates and is cleared when leaving the panel', () => {
  const graphic = { first: 0, last: 1, col: 60, row: 1, geometry: 'same', data: 'bitmap', left: ['reply'] };
  assert.match(paintFrame([], ['loading'], null, graphic), /bitmap/);
  const delta = paintFrame(['loading'], ['reply'], graphic, graphic);
  assert.ok(delta.includes('reply') && !delta.includes('bitmap') && !delta.includes('\x1b[2K'));
  assert.match(paintFrame(['reply'], ['reply'], graphic), /\x1b\[2J/);
});

test('animated GIF and WebP preserve distinct frames and timing', async () => {
  const pixels = Buffer.from('ff0000ffff0000ff0000ffff0000ffff', 'hex');
  for (const format of ['gif', 'webp']) {
    const bytes = await sharp(pixels, { raw: { width: 2, height: 2, pageHeight: 1, channels: 4 } })
      .toFormat(format, { delay: [100, 200], lossless: true }).toBuffer();
    const { frames } = await decode(bytes);
    assert.deepEqual(frames.map(f => f.delay), [100, 200]);
    assert.notDeepEqual(frames[0].rgba, frames[1].rgba);
  }
});

test('HTML preview scrolls vertically on mouse wheel instead of zooming and supports draggable scrollbar', async () => {
  const tallSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600">' +
    '<rect y="0" width="400" height="800" fill="#106ed2"/>' +
    '<rect y="800" width="400" height="800" fill="#20b050"/></svg>'
  );
  const topSlice = await decode(tallSvg, undefined, { boxWidth: 100, boxHeight: 100, fitWidth: true, scrollY: 0 });
  const bottomSlice = await decode(tallSvg, undefined, { boxWidth: 100, boxHeight: 100, fitWidth: true, scrollY: 1 });
  assert.equal(topSlice.top, 0);
  assert.equal(topSlice.cropW, 400);
  assert.equal(topSlice.cropH, 400);
  assert.equal(bottomSlice.top, 1200);
  assert.ok(topSlice.frames[0].rgba[2] > 180 && topSlice.frames[0].rgba[1] < 140);
  assert.ok(bottomSlice.frames[0].rgba[1] > 150 && bottomSlice.frames[0].rgba[2] < 110);

  const screen = new Terminal();
  screen.schedule = screen.draw = () => {};
  screen.model = 'auto';
  screen.canvas.visible = true;
  screen.canvas.content = { path: 'report.html', ext: '.html', html: true, bytes: tallSvg, image: topSlice };
  const view = frame(screen, 100, 20);
  screen.canvasArea = view.canvasArea;
  screen.canvasScrollArea = view.canvasScrollArea;
  assert.ok(view.canvasScrollArea, 'expected scrollbar for tall HTML preview');
  assert.equal(screen.canvas.zoom, 1);
  assert.equal(screen.canvas.scrollY, 0);

  // Mouse wheel down scrolls vertically without zooming
  screen.wheel(65, view.canvasArea.x + 2, 6);
  assert.equal(screen.canvas.zoom, 1);
  assert.ok(screen.canvas.scrollY > 0 && screen.canvas.scrollY < 0.5, `unexpected scrollY=${screen.canvas.scrollY}`);
  const afterOne = screen.canvas.scrollY;
  screen.wheel(65, view.canvasArea.x + 2, 6);
  assert.ok(screen.canvas.scrollY > afterOne);
  screen.wheel(64, view.canvasArea.x + 2, 6);
  assert.ok(Math.abs(screen.canvas.scrollY - afterOne) < 0.02);

  // Clicking inside the thumb preserves grab offset (no jump), dragging moves relative to grab, clicking track jumps
  const bar = view.canvasScrollArea;
  assert.ok(bar.thumbSize >= 2, `expected thumbSize >= 2, got ${bar.thumbSize}`);
  const beforeGrab = screen.canvas.scrollY;
  const grabY = bar.top + bar.thumbTop + 1;
  screen.pointer(0, bar.x, grabY, false);
  assert.equal(screen.draggingScrollbar, true);
  assert.equal(screen.canvas.scrollY, beforeGrab);
  screen.pointer(32, bar.x, grabY + 3, false);
  assert.ok(screen.canvas.scrollY > beforeGrab);
  screen.pointer(0, bar.x, grabY + 3, true);
  assert.equal(screen.draggingScrollbar, false);

  // Clicking outside the thumb on the track jumps directly to the bottom
  screen.pointer(0, bar.x, bar.bottom, false);
  assert.equal(screen.canvas.scrollY, 1);
  screen.pointer(0, bar.x, bar.bottom, true);

  // Scroll-only viewport updates preserve the last compatible frame until the new decode finishes
  const existing = { ...topSlice, w: 30, h: 20 };
  screen.canvas.picture = existing;
  screen.canvas.pictureKey = 'previous';
  assert.equal(screen.canvas.viewport(40, 16), existing);
  screen.canvas.stopImage();

  // Short static HTML preview that does not overflow is still top-aligned
  const shortSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="#106ed2"/></svg>');
  const shortSlice = await decode(shortSvg, undefined, { boxWidth: 40, boxHeight: 10, fitWidth: true, scrollY: 0 });
  screen.canvas.content = { path: 'short.html', ext: '.html', html: true, bytes: shortSvg, image: shortSlice };
  screen.canvas.scrollY = 0;
  const shortView = frame(screen, 100, 20);
  assert.equal(shortView.canvasScrollArea, undefined);
  assert.ok(shortView.lines[3].includes('▀'), 'expected short static HTML preview to start at top body row');

  // Text previews also expose a draggable scrollbar
  screen.canvas.content = { path: 'notes.md', ext: '.md', text: Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n') };
  screen.canvas.offset = 0;
  const textView = frame(screen, 100, 18);
  screen.canvasScrollArea = textView.canvasScrollArea;
  assert.ok(textView.canvasScrollArea);
  screen.pointer(0, textView.canvasScrollArea.x, textView.canvasScrollArea.bottom, false);
  assert.ok(screen.canvas.offset > 40);
  screen.pointer(0, textView.canvasScrollArea.x, textView.canvasScrollArea.bottom, true);

  // Slightly overflowing content must still keep thumbSize <= room - 1 so dragging can reach bottom
  const slight = scrollbarLayout(16, 325, 320, 5);
  assert.equal(slight.thumbSize, 15);
  assert.equal(slight.thumbTop, 1);

  // Sixel scrollbar updates repaint right column without erasing bitmap
  const g1 = { first: 3, last: 5, col: 60, row: 4, geometry: 'same', data: 'bitmap', left: ['', '', '', 'l1', 'l2'], right: { col: 99, cells: ['┃', '│'] } };
  const g2 = { ...g1, right: { col: 99, cells: ['│', '┃'] } };
  const delta = paintFrame(['', '', '', 'old1', 'old2'], ['', '', '', 'new1', 'new2'], g1, g2);
  assert.ok(delta.includes('\x1b[4;99H│') && delta.includes('\x1b[5;99H┃') && !delta.includes('bitmap') && !delta.includes('\x1b[2K'));
});

test('Chrome renders local CSS but not scripts, and HTML never becomes raw chat text',
  { skip: process.env.AGENTOS_TEST_BROWSER !== '1' }, async t => {
    const { root } = await workspace(t);
    await writeFile(join(root, 'style.css'), 'body {background:rgb(10,110,210)}');
    await writeFile(join(root, 'page.html'), '<link rel="stylesheet" href="style.css"><body><script>document.body.style.background="red"</script><h1>Canvas</h1>');
    const page = await preview(root, 'page.html');
    assert.equal(page.html, true);
    assert.equal(page.text, undefined);
    assert.deepEqual([...page.image.frames[0].rgba.subarray(0, 3)], [10, 110, 210]);
    const bitmap = await decode(page.bytes, undefined, { boxWidth: 860, boxHeight: 520, sixel: true });
    const data = bitmap.frames[0].sixel;
    const { data32 } = readSixel(data.slice(data.indexOf('q') + 1, -2));
    for (const index of [0, 600, data32.length - 1]) {
      const rgb = [0, 8, 16].map(shift => (data32[index] >>> shift) & 255);
      assert.ok(rgb.every((channel, i) => Math.abs(channel - [10, 110, 210][i]) < 5), rgb.join(','));
    }
  });
