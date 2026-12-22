import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Canvas } from '../tui/canvas.js';
import { Terminal } from '../tui/terminal.js';
import { frame } from '../tui/render.js';
import { WebView } from '../tui/web.js';

test('browser input is pane-relative and never submits chat or consumes the draft', () => {
  const screen = new Terminal();
  screen.schedule = screen.draw = () => {};
  screen.setDraft('unsent message');
  screen.canvas.visible = true;
  screen.canvasArea = { x: 50, bottom: 24, divider: 50 };
  screen.webArea = { x: 52, y: 4, width: 40, height: 20 };
  const web = screen.canvas.web = new WebView(() => {});
  web.picture = { width: 320, height: 320 };
  const messages = [];
  web.send = message => messages.push(message);
  screen.pointer(0, 52, 4, false);
  screen.pointer(0, 52, 4, true);
  screen.wheel(65, 91, 23);
  screen.key('你', {});
  screen.key('\r', { name: 'return' });
  screen.key(null, { name: 'paste-start' });
  screen.key('text', { sequence: 'paste me' });
  screen.key(null, { name: 'paste-end' });
  assert.deepEqual(messages.slice(0, 3).map(m => [m.eventType, m.x, m.y]),
    [['mousePressed', 4, 8], ['mouseReleased', 4, 8], ['mouseWheel', 316, 312]]);
  assert.equal(messages[3].text, '你');
  assert.equal(messages[5].key, 'Enter');
  assert.equal(messages.at(-1).text, 'paste me');
  assert.equal(screen.draft, 'unsent message');
  screen.key(null, { name: 'escape' });
  screen.key('!', {});
  assert.equal(screen.draft, 'unsent message!');
  assert.equal(web.focused, false);
  assert.equal(screen.scroll, 0);
});

test('live Chrome preserves local JS state across clicks, typing, scrolling, and resizing',
  { skip: process.env.AGENTOS_TEST_BROWSER !== '1', timeout: 45000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'agentos-web-'));
    const screen = new Terminal();
    screen.model = 'auto';
    screen.schedule = screen.draw = () => {};
    const canvas = screen.canvas = new Canvas(() => {}, root);
    t.after(async () => {
      await canvas.stopWeb();
      canvas.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(join(root, 'page.html'), `<!doctype html>
      <link rel="stylesheet" href="page.css"><input aria-label="Name">
      <button id="counter">Start</button><button id="position">Top</button>
      <script src="app.js"></script>`);
    await writeFile(join(root, 'page.css'), 'body{margin:0;height:2000px}input,button{display:block;width:180px;height:48px;box-sizing:border-box}');
    await writeFile(join(root, 'app.js'), `
      let count = 0;
      const button = document.querySelector('#counter');
      button.textContent = 'Ready';
      button.onclick = () => { button.textContent = 'Count ' + (++count); document.body.style.background = 'green'; };
      window.onscroll = () => document.querySelector('#position').textContent = 'Scrolled';`);
    await canvas.show('page.html');
    assert.equal(canvas.content.html, true);
    frame(screen, 100, 24);
    await canvas.interact();
    const web = canvas.web;
    async function until(condition) {
      for (let i = 0; i < 100; i++) {
        assert.equal(web.failed, undefined, web.status);
        if (await condition()) return;
        await wait(80);
      }
      assert.fail(`Browser did not update: ${web.status}`);
    }
    await until(() => web.picture);
    const snapshot = async () => (await web.page.browser(['snapshot', '-i'])).stdout;
    assert.match(await snapshot(), /button "Ready"/);
    const view = frame(screen, 100, 24);
    screen.webArea = view.webArea;
    screen.canvasArea = view.canvasArea;
    const { x, y } = view.webArea;
    const click = row => {
      screen.pointer(0, x + 3, y + row, false);
      screen.pointer(0, x + 3, y + row, true);
    };
    const initial = web.picture.frames[0].rgba;
    click(4);
    await until(() => !initial.equals(web.picture.frames[0].rgba));
    assert.match(await snapshot(), /Count 1/);
    click(1);
    screen.key('a', { name: 'a' });
    screen.key('b', { name: 'b' });
    screen.key(undefined, { name: 'backspace' });
    screen.key('好', {});
    await until(async () => (await snapshot()).includes('a好'));
    screen.key(undefined, { name: 'tab' });
    screen.key('\r', { name: 'return' });
    await until(async () => (await snapshot()).includes('Count 2'));
    screen.wheel(65, x + 5, y + 10);
    await until(async () => (await snapshot()).includes('Scrolled'));
    const before = web.picture.width;
    frame(screen, 128, 28);
    await until(() => web.picture.width > before);
    assert.match(await snapshot(), /Count 2/);
    await canvas.stopWeb();
    assert.equal(web.controller.signal.aborted, true);
    assert.equal(canvas.web, undefined);
  });
