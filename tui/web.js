import { openHtml } from './html.js';

const specialKeys = {
  return: 'Enter', enter: 'Enter', backspace: 'Backspace', delete: 'Delete', tab: 'Tab',
  left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', space: ' ',
};
const virtualKey = {
  Backspace: 8, Tab: 9, Enter: 13, Space: 32, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};

// Each page owns a private browser session. Acknowledge a frame only after
// decoding it so a busy page cannot build up a queue of stale bitmaps.
export class WebView {
  controller = new AbortController();
  focused = true;
  status = 'Starting Chrome…';

  constructor(redraw, decode) {
    this.redraw = redraw;
    this.decode = decode;
  }

  async start(document, viewport) {
    const { signal } = this.controller;
    this.size = viewport;
    this.page = await openHtml(document.data, document.readAsset, signal, viewport);
    if (signal.aborted) return this.page.close();
    const { stdout } = await this.page.browser(['stream', 'status', '--json']);
    signal.throwIfAborted();
    const { port, enabled } = JSON.parse(stdout).data;
    if (!enabled || !Number.isInteger(port)) throw new Error('Chrome stream unavailable.');
    const ws = this.socket = new WebSocket(`ws://127.0.0.1:${port}/?pacing=ack&maxFps=8`);
    this.status = 'Waiting for page…';
    this.timeout = setTimeout(() => this.fail('No frames from Chrome. Press F5 to retry.'), 12000);
    ws.onerror = () => this.fail('Could not connect to the local Chrome stream.');
    ws.onclose = () => this.fail('Browser disconnected. Press F5 to retry.');
    ws.onmessage = async event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type !== 'frame' || signal.aborted) return;
        const { deviceWidth: width, deviceHeight: height } = msg.metadata;
        const size = this.size;
        if (width === size.width && height === size.height) {
          const image = await this.decode(msg.data, signal, size);
          if (signal.aborted) return;
          if (size === this.size) {
            clearTimeout(this.timeout);
            this.picture = image;
            this.status = '';
            this.redraw();
          }
        }
        this.send({ type: 'ack', seq: msg.seq });
      } catch (error) {
        this.fail(error.message);
      }
    };
  }

  resize(size) {
    if (!this.picture || this.failed) return;
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(async () => {
      try {
        await this.page.resize(size.width, size.height);
      } catch {
        this.fail('Unable to resize the browser. Press F5 to retry.');
      }
    }, 140);
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  pointer(eventType, area, x, y, deltaY = 0) {
    if (!area) return;
    const horizontal = (x - area.x + 0.5) / area.width;
    const vertical = (y - area.y + 0.5) / area.height;
    const inside = horizontal >= 0 && horizontal < 1 && vertical >= 0 && vertical < 1;
    if (!inside && !this.pressed) return;
    if (eventType === 'mousePressed') this.pressed = this.focused = true;
    if (eventType === 'mouseReleased') this.pressed = false;
    const pixel = (fraction, size) => Math.min(size - 1, Math.max(0, Math.floor(fraction * size)));
    const click = eventType === 'mousePressed' || eventType === 'mouseReleased';
    this.send({ type: 'input_mouse', eventType, x: pixel(horizontal, this.picture.width),
      y: pixel(vertical, this.picture.height), deltaY, deltaX: 0,
      button: click || this.pressed ? 'left' : 'none', buttons: this.pressed ? 1 : 0, clickCount: click ? 1 : 0 });
    return true;
  }

  key(value, { name, ctrl, shift, meta }) {
    const key = specialKeys[name] ?? (ctrl || meta ? name : value);
    if (!key) return;
    const text = ctrl || meta ? undefined : key === 'Enter' ? '\r' : value && !specialKeys[name] ? value : key === ' ' ? ' ' : undefined;
    const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0) | (meta ? 1 : 0);
    const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key === ' ' ? 'Space' : key;
    const windowsVirtualKeyCode = virtualKey[code] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
    const fields = { type: 'input_keyboard', key, code, modifiers, windowsVirtualKeyCode };
    this.send({ ...fields, eventType: text ? 'keyDown' : 'rawKeyDown', text });
    this.send({ ...fields, eventType: 'keyUp' });
  }

  fail(message) {
    if (this.controller.signal.aborted) return;
    this.failed = true;
    this.focused = false;
    this.picture = undefined;
    this.status = message;
    this.redraw();
    this.close();
  }

  close() {
    if (this.closing) return this.closing;
    clearTimeout(this.timeout);
    clearTimeout(this.resizeTimer);
    this.controller.abort();
    this.socket?.close();
    this.closing = this.page?.close().catch(() => {
      this.status = 'Failed to close the isolated browser session.';
      this.redraw();
    });
    return this.closing;
  }
}
