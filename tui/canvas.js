import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { constants, watch } from 'node:fs';
import { open, opendir, realpath, stat } from 'node:fs/promises';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHtml } from './html.js';
import { WebView } from './web.js';

const decoder = fileURLToPath(new URL('./thumbnail.js', import.meta.url));
const fonts = fileURLToPath(new URL('./fonts.conf', import.meta.url));
const excluded = new Set(['node_modules', 'venv', '__pycache__', 'target', 'vendor']);
const imageTypes = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.html', '.htm']);
const textTypes = new Set('md markdown txt log csv tsv json jsonl yaml yml toml xml html css js mjs cjs ts tsx jsx py rs go sh java c h cpp cs sql diff patch'.split(' ').map(s => `.${s}`));

function allowed(path) {
  return path && !path.split('/').some(p => p.startsWith('.') || excluded.has(p)) &&
    !/[\x00-\x1f\x7f]|(?:^|\/)(?:credentials|secrets?|id_rsa)(?:\.|$)/i.test(path);
}

function unpack(image) {
  for (const frame of image.frames) {
    if (frame.rgba) frame.rgba = Buffer.from(frame.rgba, 'base64');
    else if (!/^\x1bP[0-9;]*q[\x20-\x7e\n]+\x1b\\$/.test(frame.sixel)) throw new Error('Invalid Sixel stream.');
  }
  return image;
}

function browserDecoder() {
  let worker;
  return async (data, signal, size) => {
    signal.throwIfAborted();
    if (!worker) {
      worker = fork(decoder, [], { execArgv: ['--max-old-space-size=192'], stdio: 'ignore', env: { LANG: 'C.UTF-8' } });
      signal.addEventListener('abort', () => worker.kill(), { once: true });
    }
    const result = once(worker, 'message', { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
    worker.send({ data, size });
    return unpack((await result)[0]);
  };
}

export function decode(bytes, signal, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--max-old-space-size=192', decoder, JSON.stringify(options)], {
      timeout: 10000, signal, maxBuffer: 21000000,
      env: { LANG: 'C.UTF-8', FONTCONFIG_FILE: fonts, HOME: process.env.HOME },
    }, (error, output) => {
      if (error) return reject(new Error('Cannot render image. Use PNG, JPEG, GIF, WebP or SVG up to 16 MP.'));
      try {
        resolve(unpack(JSON.parse(output)));
      } catch (error) { reject(error); }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(bytes);
  });
}

async function readLocal(root, path, binary) {
  const absolute = resolve(root, path);
  if (!allowed(relative(root, absolute)) || await realpath(absolute) !== absolute) {
    throw new Error('Choose a non-hidden workspace file, not a symbolic link.');
  }
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const { size, mtimeMs } = info;
    if (!info.isFile() || await realpath(`/proc/self/fd/${file.fd}`) !== absolute) {
      throw new Error('Preview requires a regular workspace file.');
    }
    if (binary && size > 12 * 1024 * 1024) throw new Error('Image exceeds 12 MiB.');
    const bytes = Buffer.alloc(Math.min(size, binary ? size : 64 * 1024));
    const { bytesRead } = await file.read(bytes);
    return { data: bytes.subarray(0, bytesRead), mtimeMs, truncated: size > bytesRead };
  } finally {
    await file.close();
  }
}

function assetReader(root, path, assets) {
  const directory = dirname(resolve(root, path));
  return async name => {
    const asset = resolve(directory, name);
    if (!allowed(relative(directory, asset))) throw new Error('Asset outside document folder');
    assets.add(asset);
    return (await readLocal(root, asset, true)).data;
  };
}

export async function preview(root, path, signal) {
  const ext = extname(path).toLowerCase();
  const { data, mtimeMs, truncated } = await readLocal(root, path, imageTypes.has(ext));
  if (imageTypes.has(ext)) {
    const html = ext === '.html' || ext === '.htm';
    const assets = new Set();
    const bytes = html ? await renderHtml(data, assetReader(root, path, assets), signal) : data;
    const image = await decode(bytes, signal, html ? { fitWidth: true, scrollY: 0 } : {});
    return { path, ext, mtimeMs, bytes, image, html, assets };
  }
  if (data.includes(0)) throw new Error('Binary file. Choose a supported image or text file.');
  return { path, ext, mtimeMs, text: data.toString('utf8'), truncated };
}

// Limit discovery in large repositories. SDK file edits and explicit paths also
// work outside the discovery budget, but never outside the workspace.
export class Canvas {
  visible = false;
  files = [];
  watchers = new Map();
  changes = new Set();
  offset = 0;
  follow = true;
  ratio = 0.42;
  fullscreen = false;
  zoom = 1;
  panX = 0;
  panY = 0;
  scrollY = 0;
  frameIndex = 0;
  paused = false;
  sixel = false;
  cell = { width: 8, height: 16 };

  constructor(redraw, root = process.cwd()) {
    this.redraw = redraw;
    this.root = root;
  }

  showVirtual(title, text, ext = '.diff') {
    this.stopWeb();
    this.stopImage();
    this.visible = true;
    this.follow = false;
    this.warning = undefined;
    this.offset = 0;
    this.content = { path: title, ext, mtimeMs: Date.now(), text: String(text), truncated: false };
    this.redraw();
  }

  async discoverFiles() {
    const dirs = [this.root], files = [];
    let remaining = 1500;
    for (let i = 0; i < dirs.length && i < 80 && remaining > 0; i++) {
      try {
        const dir = await opendir(dirs[i]);
        for await (const entry of dir) {
          if (--remaining < 0) break;
          const full = resolve(dirs[i], entry.name);
          const rel = relative(this.root, full);
          if (!allowed(rel) || entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) dirs.push(full);
          else if (entry.isFile()) {
            const info = await stat(full).catch(() => null);
            if (info) files.push({ rel, mtimeMs: info.mtimeMs });
          }
        }
      } catch {}
    }
    this.files = files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 100).map(f => f.rel);
    this.redraw();
    return this.files;
  }

  close() {
    this.stopWeb();
    this.visible = false;
    this.fullscreen = false;
    this.stopImage();
    this.scanId = undefined;
    this.load?.abort();
    clearTimeout(this.debounce);
    this.changes.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.content = undefined;
    this.redraw();
  }

  stopWeb() {
    const web = this.web;
    this.web = undefined;
    return web?.close();
  }

  webSize(cols, rows) {
    const width = Math.max(160, Math.min(1280, cols * this.cell.width));
    const height = Math.max(64, Math.min(960, rows * this.cell.height));
    return { width, height, boxWidth: this.sixel ? Math.min(width, cols * this.cell.width) : cols,
      boxHeight: this.sixel ? Math.min(height, rows * this.cell.height) : rows * 2, sixel: this.sixel };
  }

  async interact(reload = false) {
    if (!this.content?.html) {
      this.warning = 'Preview an HTML file first.';
      this.redraw();
      return;
    }
    if (this.web) {
      const closed = this.stopWeb();
      this.redraw();
      if (!reload) {
        if (this.webDirty) await this.select(this.content.path);
        return closed;
      }
    }
    this.follow = false;
    this.webDirty = false;
    this.stopImage();
    const web = this.web = new WebView(this.redraw, browserDecoder());
    this.redraw();
    try {
      const { path, assets } = this.content;
      const { data } = await readLocal(this.root, path, true);
      if (web !== this.web) return;
      await web.start({ data, readAsset: assetReader(this.root, path, assets) },
        this.webSize(this.cols || 60, this.rows || 20));
    } catch (error) {
      web.fail(error.message);
    }
  }

  stopImage() {
    clearTimeout(this.animation);
    clearTimeout(this.resize);
    this.rendering?.abort();
    this.frameIndex = 0;
    this.pictureKey = undefined;
    this.picture = undefined;
  }

  adjust(zoom = 1, x = 0, y = 0, scrollY) {
    this.zoom = Math.max(0.25, Math.min(8, zoom));
    this.panX = this.zoom > 1 ? Math.min(1, Math.max(-1, x)) : 0;
    this.panY = this.zoom > 1 ? Math.min(1, Math.max(-1, y)) : 0;
    if (scrollY !== undefined) this.scrollY = Math.min(1, Math.max(0, scrollY));
    else if (arguments.length === 0) this.scrollY = 0;
    this.redraw();
  }

  htmlMetrics(cols = this.contentCols || this.cols || 40, rows = this.rows || 20) {
    const img = this.content?.image;
    if (!this.content?.html || !img?.width || !img?.height) return null;
    const boxWidth = Math.min(2048, Math.max(1, cols) * (this.sixel ? this.cell.width : 1));
    const boxHeight = Math.min(1440, Math.max(1, rows) * (this.sixel ? this.cell.height : 2));
    const scale = (boxWidth / img.width) * this.zoom;
    const cropH = Math.max(1, Math.min(img.height, Math.round(boxHeight / scale)));
    const maxTop = Math.max(0, img.height - cropH);
    return { width: img.width, height: img.height, cropH, maxTop };
  }

  scrollHtml(steps, fraction = 0.15) {
    const metrics = this.htmlMetrics();
    if (!metrics || metrics.maxTop <= 0) {
      this.scrollY = 0;
      return false;
    }
    const stepPx = Math.max(1, Math.round(metrics.cropH * fraction));
    const nextTop = Math.min(metrics.maxTop, Math.max(0, metrics.maxTop * this.scrollY + steps * stepPx));
    this.scrollY = nextTop / metrics.maxTop;
    this.redraw();
    return true;
  }

  scrollToRatio(ratio) {
    const clamped = Math.min(1, Math.max(0, ratio));
    if (this.content?.html && this.content?.image && !this.web) {
      const metrics = this.htmlMetrics();
      this.scrollY = metrics && metrics.maxTop > 0 ? clamped : 0;
      this.redraw();
      return;
    }
    const total = this.content?.cache?.rows?.length ?? 0;
    const maxOffset = Math.max(0, total - (this.rows || 1));
    this.offset = Math.round(maxOffset * clamped);
    this.redraw();
  }

  animate() {
    clearTimeout(this.animation);
    const frames = this.picture?.frames;
    if (this.paused || !frames || frames.length <= 1) return;
    this.animation = setTimeout(() => {
      this.frameIndex = (this.frameIndex + 1) % frames.length;
      this.redraw();
      this.animate();
    }, frames[this.frameIndex].delay);
    this.animation.unref();
  }

  viewport(cols, rows) {
    const { zoom, panX, panY, scrollY, sixel, cell, content } = this;
    const fitWidth = Boolean(content.html);
    const boxWidth = Math.min(2048, cols * (sixel ? cell.width : 1));
    const boxHeight = Math.min(1440, rows * (sixel ? cell.height : 2));
    const options = { boxWidth, boxHeight, zoom, panX, panY, scrollY: fitWidth ? scrollY : 0, fitWidth, sixel };
    const key = JSON.stringify(options);
    if (key !== this.pictureKey) {
      const keep = Boolean(
        this.picture &&
        Boolean(this.picture.frames?.[0]?.sixel) === Boolean(sixel) &&
        this.picture.w <= boxWidth &&
        this.picture.h <= boxHeight
      );
      if (keep) {
        clearTimeout(this.resize);
        this.rendering?.abort();
      } else {
        this.stopImage();
      }
      this.pictureKey = key;
      const { signal } = this.rendering = new AbortController();
      this.resize = setTimeout(async () => {
        try {
          const picture = await decode(content.bytes, signal, options);
          if (signal.aborted) return;
          clearTimeout(this.animation);
          this.frameIndex = 0;
          this.picture = picture;
          this.animate();
        } catch (error) {
          if (signal.aborted) return;
          this.warning = error.message;
        }
        this.redraw();
      }, 50);
    }
    return this.picture ?? content.image;
  }

  async show(path) {
    this.stopWeb();
    this.visible = true;
    this.follow = !path;
    this.warning = '';
    if (path) await this.select(relative(this.root, resolve(this.root, path)));
    await this.scan();
  }

  changed(path) {
    const name = relative(this.root, resolve(this.root, path));
    if (!allowed(name) || !this.visible || this.web) return;
    if (this.follow || name === this.content?.path) void this.select(name);
    else if (!this.files.includes(name)) this.files.unshift(name);
  }

  watchDirectory(dir) {
    if (this.watchers.has(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, (_, file) => {
        if (!file || !allowed(file)) return;
        this.changes.add(resolve(dir, file));
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          const changes = this.changes;
          this.changes = new Set();
          void this.scan(changes);
        }, 180);
      });
      watcher.on('error', error => { this.warning = error.code; this.redraw(); });
      this.watchers.set(dir, watcher);
    } catch (error) {
      this.warning = error.code;
    }
  }

  async scan(changes) {
    if (!this.visible) return;
    const version = this.scanId = Symbol();
    // A file write can trigger both the SDK and the watcher. Do not cancel
    // a requested preview just because its creation notification arrived late.
    if (this.loading) await this.loading;
    if (!this.visible || version !== this.scanId) return;
    const dirs = [this.root], files = [];
    let remaining = 1500;
    for (const dir of dirs) {
      if (!this.visible || version !== this.scanId || remaining <= 0) return;
      try {
        if (await realpath(dir) !== dir || !this.visible) continue;
        this.watchDirectory(dir);
        for await (const entry of await opendir(dir)) {
          if (!this.visible || version !== this.scanId) return;
          const path = resolve(dir, entry.name);
          if (!allowed(entry.name)) continue;
          if (entry.isDirectory() && dirs.length < 80) dirs.push(path);
          const ext = extname(path).toLowerCase();
          if (entry.isFile() && (textTypes.has(ext) || imageTypes.has(ext))) {
            const info = await stat(path);
            files.push({ path: relative(this.root, path), time: info.mtimeMs });
          }
          if (--remaining <= 0) break;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') this.warning = error.code;
      }
      if (remaining <= 0) break;
    }
    if (!this.visible || version !== this.scanId) return;
    for (const [dir, watcher] of this.watchers) {
      if (!dirs.includes(dir)) {
        watcher.close();
        this.watchers.delete(dir);
      }
    }
    files.sort((a, b) => b.time - a.time);
    this.files = files.slice(0, 100).map(f => f.path);
    const selected = this.follow ? files[0]?.path : this.content?.path;
    if (selected && !this.files.includes(selected)) this.files.unshift(selected);
    const current = files.find(f => f.path === selected);
    const dependencyChanged = changes && this.content?.assets && [...this.content.assets].some(asset => changes.has(asset));
    if (this.web) {
      if (dependencyChanged || changes?.has(resolve(this.root, selected))) {
        this.webDirty = true;
        this.redraw();
      }
      return;
    }
    if (selected && (this.content?.path !== selected || dependencyChanged ||
        (changes && this.content.mtimeMs !== current?.time))) {
      await this.select(selected);
    } else {
      if (!selected) { this.stopImage(); this.content = undefined; }
      this.redraw();
    }
  }

  move(step) {
    if (!this.files.length) return;
    this.follow = false;
    const index = this.files.indexOf(this.content?.path);
    return this.select(this.files[(index + step + this.files.length) % this.files.length]);
  }

  select(path) {
    this.stopWeb();
    if (this.loading && this.content?.path === path) return this.loading;
    const work = this.readPreview(path).finally(() => {
      if (this.loading === work) this.loading = undefined;
    });
    this.loading = work;
    return work;
  }

  async readPreview(path) {
    this.load?.abort();
    const { signal } = this.load = new AbortController();
    const sameFile = this.content?.path === path;
    if (!sameFile) {
      this.stopImage();
      this.adjust();
      this.paused = false;
      this.offset = 0;
      this.content = { path, message: 'Loading…' };
    }
    this.redraw();
    try {
      const content = await preview(this.root, path, signal);
      if (!signal.aborted) {
        this.stopImage();
        this.content = content;
        if (!this.files.includes(path)) this.files.unshift(path);
      }
    } catch (error) {
      if (!signal.aborted) {
        this.stopImage();
        this.content = { path, message: error.message };
      }
    }
    this.redraw();
  }
}
