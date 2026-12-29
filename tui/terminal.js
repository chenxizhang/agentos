import { emitKeypressEvents } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { clean, frame } from './render.js';
import { Canvas } from './canvas.js';
import { Graphics, paintFrame, probe } from './graphics.js';
import { normalizeWindowsPaths } from './paths.js';
import { redactProviderInput } from './prefs.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const spinner = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

export class Terminal {
  canvas = new Canvas(() => this.schedule());
  graphics = new Graphics(this.canvas);
  entries = [];
  history = [];
  actions = [];
  draft = '';
  caret = 0;
  scroll = 0;
  index = 0;
  previous = [];
  status = 'Ready';
  permission = 'YOLO';
  harness = 'freehand';
  sandbox = 'Sandbox';
  sandboxEnabled = true;
  cwd = process.cwd();
  version = '';
  mode = 'interactive';
  expanded = false;
  closed = false;

  start(cancel) {
    this.cancel = cancel;
    stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[2J');
    process.once('exit', () => this.restore());
    stdin.setRawMode(true);
    emitKeypressEvents(stdin);
    stdin.on('keypress', (value, key) => this.key(value, key));
    stdin.on('end', () => this.close());
    stdout.on('resize', () => {
      this.previous = [];
      this.graphics.cellReported = false;
      stdout.write('\x1b[16t\x1b[14t');
      this.draw();
    });
    stdout.write(probe);
    this.draw();
  }

  restore() {
    if (this.restored) return;
    this.restored = true;
    this.canvas.close();
    clearInterval(this.clock);
    clearTimeout(this.refresh);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write('\x1b[0m\x1b[?25h\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?2004l\x1b[?1049l');
  }

  close() {
    this.closed = true;
    this.cancel();
    this.answer('');
    this.restore();
  }

  get atQuery() {
    if (this.asking || this.busy || this.menu) return;
    const before = this.draft.slice(0, this.caret);
    const match = before.match(/(?:^|\s)@([^\s]*)$/);
    if (!match) return;
    return { start: this.caret - match[1].length - 1, query: match[1] };
  }

  get picker() {
    if (this.asking || this.busy) return;
    const at = this.atQuery;
    if (at) {
      if (!this.canvas.files.length && !this.discovering) {
        this.discovering = true;
        this.canvas.discoverFiles().finally(() => { this.discovering = false; });
      }
      const q = at.query.toLowerCase();
      const items = this.canvas.files
        .filter(file => !q || file.toLowerCase().includes(q))
        .map(file => ({ label: `@${file}`, detail: 'Workspace file', value: `@${file}`, atRange: [at.start, this.caret] }));
      const index = Math.min(this.index, Math.max(0, items.length - 1));
      return { items, title: `Workspace files  ${items.length ? index + 1 : 0}/${items.length}`, index, isAt: true };
    }
    const slash = !this.menu && /^\/[^\s/]*$/.test(this.draft);
    if (!slash && !this.menu) return;
    const search = this.draft.toLowerCase();
    const source = this.menu?.items ?? this.actions;
    const items = source.filter(item => !search || `${item.label} ${item.detail} ${item.aliases?.map(name => `/${name}`).join(' ') ?? ''}`.toLowerCase().includes(search));
    if (slash) items.sort((a, b) => Number(b.label.startsWith(search)) - Number(a.label.startsWith(search)));
    const title = this.menu?.title ?? 'Commands & skills';
    const index = Math.min(this.index, Math.max(0, items.length - 1));
    return { items, title: `${title}  ${items.length ? index + 1 : 0}/${items.length}`, index };
  }

  draw() {
    if (this.closed || this.restored) return;
    if (stdout.writableNeedDrain) {
      if (!this.waitingForDrain) {
        this.waitingForDrain = true;
        stdout.once('drain', () => { this.waitingForDrain = false; this.schedule(); });
      }
      return;
    }
    const cols = stdout.columns || 80, rows = stdout.rows || 24;
    this.spinner = spinner[Math.floor(performance.now() / 130) % spinner.length];
    this.elapsed = ((performance.now() - this.started) / 1000).toFixed(1);
    const view = frame(this, cols, Math.max(8, rows));
    this.scroll = view.offset;
    this.anchor = view.anchor;
    this.canvasArea = view.canvasArea;
    this.canvasScrollArea = view.canvasScrollArea;
    this.webArea = view.webArea;
    const hover = !!view.webArea && !this.asking;
    if (hover !== this.hover) {
      this.hover = hover;
      stdout.write(hover ? '\x1b[?1002l\x1b[?1003h' : '\x1b[?1003l\x1b[?1002h');
    }
    const lines = view.lines.slice(-rows).map(line => {
      if (this.theme === 'mono') return line.replace(/\x1b\[38;5;\d+m/g, '');
      if (this.theme === 'amber') return line.replaceAll('38;5;81m', '38;5;215m').replaceAll('38;5;141m', '38;5;179m');
      return line;
    });
    const output = paintFrame(this.previous, lines, this.graphic, view.graphic);
    this.graphic = view.graphic;
    this.previous = lines;
    const row = Math.max(1, view.row - (view.lines.length - lines.length));
    const cursor = this.canvas.fullscreen || this.canvas.web?.focused ? '' : `\x1b[${row};${Math.min(cols, view.col)}H\x1b[?25h`;
    stdout.write(`\x1b[?25l${output}${cursor}`);
  }

  schedule() {
    this.refresh ??= setTimeout(() => { this.refresh = undefined; this.draw(); }, 30);
  }

  add(kind, text, detail) {
    const time = new Date().toTimeString().slice(0, 5);
    this.entries.push({ kind, text: clean(text), detail, time });
    if (this.entries.length > 600) this.entries.shift();
    this.schedule();
  }

  begin(input) {
    this.busy = true;
    this.started = performance.now();
    this.status = 'Working';
    this.scroll = 0;
    this.add('user', input);
    this.clock = setInterval(() => { if (!this.asking) this.draw(); }, 150);
    this.draw();
  }

  end() {
    clearInterval(this.clock);
    this.busy = false;
    this.draw();
  }

  setDraft(text) {
    this.draft = clean(text);
    this.caret = this.draft.length;
    this.index = 0;
  }

  choose(title, items) {
    this.menu = { title, items, saved: this.draft };
    this.setDraft('');
    this.draw();
  }

  showHistory() {
    this.choose('History', [...new Set([...this.history].reverse())].map(label => ({ label, value: label, insert: true })));
  }

  read() {
    return new Promise(resolve => { this.receive = resolve; });
  }

  answer(value) {
    const receive = this.receive;
    this.receive = undefined;
    receive?.(value);
  }

  async ask(label, signal) {
    signal.throwIfAborted();
    const saved = this.draft;
    if (this.canvas.web) this.canvas.web.focused = false;
    this.canvas.fullscreen = false;
    this.asking = true;
    this.scroll = 0;
    this.add('question', label);
    this.setDraft('');
    this.draw();
    const stop = () => this.answer('');
    signal.addEventListener('abort', stop, { once: true });
    try {
      const answer = await this.read();
      signal.throwIfAborted();
      return answer;
    } finally {
      signal.removeEventListener('abort', stop);
      this.asking = false;
      this.setDraft(saved);
    }
  }

  submit() {
    if (this.asking) return this.answer(this.draft.trim());
    if (this.busy || !this.receive) return;
    let input = this.draft.trim();
    const picker = this.picker;
    if (picker?.isAt && picker.items.length) {
      const item = picker.items[picker.index];
      const [start, end] = item.atRange;
      this.edit(`${item.value} `, start, end);
      return;
    }
    if (picker && (this.menu || this.index || input === '/')) {
      const item = picker.items[picker.index];
      if (!item) return;
      this.menu = undefined;
      if (item.insert) return this.setDraft(item.value);
      input = item.value ?? item.label;
    } else if (picker?.items.length && !picker.items.some(item => item.label === input)) {
      return this.setDraft(`${picker.items[picker.index].label} `);
    }
    if (!input) return;
    const isSecret = redactProviderInput(input) !== input;
    if (!isSecret && this.history.at(-1) !== input) this.history.push(input);
    if (this.history.length > 100) this.history.shift();
    this.historyIndex = undefined;
    this.setDraft('');
    this.answer(input);
  }

  edit(text, start = this.caret, end = this.caret) {
    this.draft = this.draft.slice(0, start) + text + this.draft.slice(end);
    this.caret = start + text.length;
    this.index = 0;
    this.historyIndex = undefined;
  }

  wheel(button, x, y) {
    const direction = (button & 67) === 64 ? -1 : (button & 67) === 65 ? 1 : 0;
    if (!direction) return;
    const area = this.canvasArea;
    const picker = this.picker;
    if (area && x >= area.x && y <= area.bottom) {
      if (this.canvas.web) {
        this.canvas.web.pointer('mouseWheel', this.webArea, x, y, direction * 110);
      } else if (this.canvas.content?.html && this.canvas.content?.image) {
        this.canvas.scrollHtml(direction);
      } else if (this.canvas.content?.image) {
        this.canvas.adjust(this.canvas.zoom * (direction < 0 ? 1.25 : 0.8), this.canvas.panX, this.canvas.panY);
      } else this.canvas.offset = Math.max(0, this.canvas.offset + direction * 3);
    } else if (picker?.items.length) {
      this.index = Math.min(picker.items.length - 1, Math.max(0, picker.index + direction));
    } else {
      this.scroll = Math.max(0, this.scroll - direction * 3);
    }
    this.schedule();
  }

  scrollBarTo(y) {
    const bar = this.canvasScrollArea;
    if (!bar) return;
    const thumbSize = bar.thumbSize ?? 1;
    const maxThumbTop = Math.max(0, bar.room - thumbSize);
    const desiredTop = Math.min(maxThumbTop, Math.max(0, (y - bar.top) - (this.scrollbarGrabOffset ?? 0)));
    const ratio = maxThumbTop > 0 ? desiredTop / maxThumbTop : 0;
    this.canvas.scrollToRatio(ratio);
  }

  pointer(button, x, y, release, cols = stdout.columns || 80) {
    const { web } = this.canvas;
    if (release) {
      if (web?.pressed) web.pointer('mouseReleased', this.webArea, x, y);
      this.dragging = false;
      this.draggingScrollbar = false;
      this.scrollbarGrabOffset = 0;
      return;
    }
    if (button & 64) return this.wheel(button, x, y);
    if ((button & 35) === 35 && !this.asking) {
      web?.pointer('mouseMoved', this.webArea, x, y);
      return;
    }
    if ((button & 3) !== 0) return;
    const bar = this.canvasScrollArea;
    if (!(button & 32)) {
      this.dragging = this.canvasArea?.divider && Math.abs(x - this.canvasArea.divider) <= 1;
      this.draggingScrollbar = !this.dragging && Boolean(bar && x === bar.x && y >= bar.top && y <= bar.bottom);
      if (this.draggingScrollbar) {
        const relY = y - bar.top;
        const thumbTop = bar.thumbTop ?? 0;
        const thumbSize = bar.thumbSize ?? 1;
        const insideThumb = relY >= thumbTop && relY < thumbTop + thumbSize;
        this.scrollbarGrabOffset = insideThumb ? relY - thumbTop : Math.floor(thumbSize / 2);
        if (insideThumb) return;
      }
    }
    if (this.dragging) {
      this.canvas.ratio = Math.min(cols - 35, Math.max(26, cols - x - 1)) / cols;
      this.schedule();
    } else if (this.draggingScrollbar) {
      this.scrollBarTo(y);
      this.schedule();
    } else if (web?.picture && !this.asking) {
      if (button & 32) web.pointer('mouseMoved', this.webArea, x, y);
      else web.focused = !!web.pointer('mousePressed', this.webArea, x, y);
      this.schedule();
    }
  }

  async showFiles(requested = false) {
    if (!this.canvas.visible) await this.canvas.show();
    if ((!this.busy || requested) && this.canvas.visible && this.canvas.files.length) {
      this.choose('Preview file', this.canvas.files.map(path => ({ label: path, value: `/preview ${path}` })));
    }
  }

  key(value, key) {
    if (!key || this.closed) return;
    const { name, ctrl, meta, sequence } = key;
    if (this.paste === undefined && this.graphics.consume(sequence, stdout.columns || 80, stdout.rows || 24)) return;
    if (name === 'paste-start') { this.paste = ''; return; }
    if (this.paste !== undefined) {
      if (name !== 'paste-end') { this.paste += sequence; return; }
      const raw = clean(this.paste);
      if (this.canvas.web?.focused) this.canvas.web.send({ type: 'input_insert_text', text: raw });
      else if (!this.canvas.fullscreen) {
        const normalized = normalizeWindowsPaths(raw, this.canvas.root);
        this.edit(normalized.text);
        if (normalized.windowsDrive) {
          this.add('meta', 'Converted Windows path to /mnt/... (sandbox denies /mnt/c,d,e; copy files into ~/workspace via "open workspace").');
        }
      }
      this.paste = undefined;
      return this.draw();
    }
    // Node emits the SGR prefix and each following character as individual keys.
    if (sequence === '\x1b[<') { this.mouse = ''; return; }
    if (this.mouse !== undefined) {
      if (/^[\d;]$/.test(sequence) && this.mouse.length < 32) {
        this.mouse += sequence;
        return;
      }
      const report = this.mouse;
      this.mouse = undefined;
      if (sequence === 'M' || sequence === 'm') {
        if (/^\d+;\d+;\d+$/.test(report)) this.pointer(...report.split(';').map(Number), sequence === 'm');
        return;
      }
    }
    if (name === 'f4' && !this.asking && this.canvas.content?.html) {
      void this.canvas.interact();
      return;
    }
    if (name === 'f5' && this.canvas.web && !this.asking) {
      void this.canvas.interact(true);
      return;
    }
    if (name === 'f10' && !this.asking) {
      this.canvas.fullscreen = !this.canvas.fullscreen;
      if (!this.canvas.visible) void this.canvas.show();
      return this.draw();
    }
    if (name === 'f8') {
      if (this.canvas.visible) this.canvas.close();
      else void this.canvas.show();
      return this.draw();
    }
    if (name === 'f6' && !this.busy) {
      this.canvas.fullscreen = false;
      if (this.canvas.web) this.canvas.web.focused = false;
      return void this.showFiles();
    }
    if (this.canvas.visible && (name === 'f7' || name === 'f9')) {
      void this.canvas.move(name === 'f7' ? -1 : 1);
      return;
    }
    if (this.canvas.web?.focused) {
      if (name === 'escape' || (ctrl && name === 'c')) {
        this.canvas.web.focused = false;
        this.canvas.fullscreen = false;
        return this.draw();
      }
      this.canvas.web.key(value, key);
      return;
    }
    if (this.canvas.fullscreen && !(ctrl && ['c', 'd'].includes(name))) {
      const canvas = this.canvas;
      if (name === 'escape') canvas.fullscreen = false;
      else if (canvas.content?.html && canvas.content?.image) {
        const { zoom, panX, panY } = canvas;
        if (value === '+' || value === '=') canvas.adjust(zoom * 1.25, panX, panY);
        if (value === '-') canvas.adjust(zoom / 1.25, panX, panY);
        if (value === '0') canvas.adjust();
        if (name === 'left' || name === 'right') canvas.adjust(zoom, panX + (name === 'left' ? -0.2 : 0.2), panY);
        if (name === 'up' || name === 'down') canvas.scrollHtml(name === 'up' ? -1 : 1);
        if (name === 'pageup' || name === 'pagedown') canvas.scrollHtml(name === 'pageup' ? -5 : 5);
        if (name === 'home' || name === 'end') canvas.scrollToRatio(name === 'home' ? 0 : 1);
      } else if (canvas.content?.image) {
        const { zoom, panX, panY } = canvas;
        if (value === '+' || value === '=') canvas.adjust(zoom * 1.25, panX, panY);
        if (value === '-') canvas.adjust(zoom / 1.25, panX, panY);
        if (value === '0') canvas.adjust();
        if (value === ' ') { canvas.paused = !canvas.paused; canvas.animate(); }
        if (name === 'left' || name === 'right') canvas.adjust(zoom, panX + (name === 'left' ? -0.2 : 0.2), panY);
        if (name === 'up' || name === 'down') canvas.adjust(zoom, panX, panY + (name === 'up' ? -0.2 : 0.2));
      } else {
        const step = (stdout.rows || 24) - 5;
        const delta = { up: -1, down: 1, pageup: -step, pagedown: step }[name] || 0;
        canvas.offset = Math.max(0, canvas.offset + delta);
      }
      return this.draw();
    }
    if (this.canvas.visible && meta && (name === 'left' || name === 'right')) {
      this.canvas.ratio = Math.max(0.15, Math.min(0.85, this.canvas.ratio + (name === 'left' ? 0.05 : -0.05)));
      return this.draw();
    }
    if (this.canvas.visible && ctrl && (name === 'pageup' || name === 'pagedown')) {
      if (this.canvas.content?.html && this.canvas.content?.image && !this.canvas.web) {
        this.canvas.scrollHtml(name === 'pageup' ? -5 : 5);
      } else {
        this.canvas.offset = Math.max(0, this.canvas.offset + (name === 'pageup' ? -1 : 1) * Math.max(1, (stdout.rows || 24) - 5));
      }
      return this.draw();
    }
    const picker = this.picker;
    const row = this.draft.slice(0, this.caret);
    if ((ctrl && name === 'c') || name === 'escape') {
      if (this.menu) {
        this.setDraft(this.menu.saved);
        this.menu = undefined;
      } else if (this.busy) this.cancel();
      else this.setDraft('');
    } else if (ctrl && name === 'd' && !this.draft) return this.close();
    else if (ctrl && name === 'o') this.expanded = !this.expanded;
    else if ((name === 'f1' || ctrl && name === 'p') && !this.busy) {
      this.choose('Commands & skills', this.actions);
    } else if (ctrl && name === 'r' && !this.busy) {
      this.showHistory();
    } else if (name === 'pageup' || name === 'pagedown') {
      const delta = (name === 'pageup' ? -1 : 1);
      if (picker) this.index = Math.max(0, Math.min(picker.items.length - 1, picker.index + delta * 7));
      else this.scroll = Math.max(0, this.scroll - delta * Math.max(1, (stdout.rows || 24) - 10));
    } else if (name === 'up' || name === 'down') {
      const shift = name === 'up' ? -1 : 1;
      if (picker?.items.length) this.index = (picker.index + shift + picker.items.length) % picker.items.length;
      else if (!this.asking && !this.menu) {
        if (this.historyIndex === undefined) this.saved = this.draft;
        this.historyIndex = Math.max(0, Math.min(this.history.length, (this.historyIndex ?? this.history.length) + shift));
        this.setDraft(this.history[this.historyIndex] ?? this.saved);
      }
    } else if (name === 'tab' && picker?.items.length) {
      const item = picker.items[picker.index];
      if (picker.isAt && item.atRange) {
        this.edit(`${item.value} `, item.atRange[0], item.atRange[1]);
      } else {
        this.menu = undefined;
        this.setDraft((item.value ?? item.label) + (item.insert ? '' : ' '));
      }
    } else if (name === 'enter' || (meta && name === 'return') || sequence === '\x1b[13;2u') this.edit('\n');
    else if (name === 'return') this.submit();
    else if (name === 'home' || ctrl && name === 'a') this.caret = row.lastIndexOf('\n') + 1;
    else if (name === 'end' || ctrl && name === 'e') {
      this.scroll = 0;
      this.caret += this.draft.slice(this.caret).split('\n')[0].length;
    } else if (ctrl && name === 'u') this.edit('', 0);
    else if (ctrl && name === 'k') this.edit('', this.caret, this.draft.length);
    else if (ctrl && name === 'w') this.edit('', row.replace(/\S+\s*$/, '').length);
    else if (['left', 'right', 'backspace', 'delete'].includes(name)) {
      const parts = graphemes.segment(this.draft);
      const prev = parts.containing(this.caret - 1)?.index ?? 0;
      const next = this.caret + (parts.containing(this.caret)?.segment.length ?? 0);
      if (name === 'left') this.caret = prev;
      if (name === 'right') this.caret = next;
      if (name === 'backspace') this.edit('', prev);
      if (name === 'delete') this.edit('', this.caret, next);
    } else if (value && !ctrl && !meta) this.edit(clean(value));
    this.draw();
  }
}
