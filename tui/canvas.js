import { execFile } from 'node:child_process';
import { constants, watch } from 'node:fs';
import { open, opendir, realpath, stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const decoder = fileURLToPath(new URL('./thumbnail.js', import.meta.url));
const excluded = new Set(['node_modules', 'venv', '__pycache__', 'target', 'vendor']);
const imageTypes = new Set(['.jpg', '.jpeg', '.png']);
const textTypes = new Set('md markdown txt log csv tsv json jsonl yaml yml toml xml html css js mjs cjs ts tsx jsx py rs go sh java c h cpp cs sql diff patch'.split(' ').map(s => `.${s}`));

function allowed(path) {
  return path && !path.split('/').some(p => p.startsWith('.') || excluded.has(p)) &&
    !/[\x00-\x1f\x7f]|(?:^|\/)(?:credentials|secrets?|id_rsa)(?:\.|$)/i.test(path);
}

function decode(bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--max-old-space-size=192', decoder], {
      timeout: 6000, signal, env: { LANG: 'C.UTF-8' },
    }, (error, output) => {
      if (error) return reject(new Error('Cannot decode image. Use a non-interlaced PNG or JPEG up to 16 MP.'));
      try {
        const image = JSON.parse(output);
        resolve({ ...image, rgb: Buffer.from(image.rgb, 'base64') });
      } catch (error) { reject(error); }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(bytes);
  });
}

export async function preview(root, path, signal) {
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
    const ext = extname(path).toLowerCase();
    const image = imageTypes.has(ext);
    if (image && size > 12 * 1024 * 1024) throw new Error('Image exceeds 12 MiB.');
    const bytes = Buffer.alloc(Math.min(size, image ? size : 64 * 1024));
    const { bytesRead } = await file.read(bytes);
    const data = bytes.subarray(0, bytesRead);
    if (image) return { path, mtimeMs, image: await decode(data, signal) };
    if (data.includes(0)) throw new Error('Binary file. Preview supports text, PNG and JPEG.');
    return { path, ext, mtimeMs, text: data.toString('utf8'), truncated: size > bytesRead };
  } finally {
    await file.close();
  }
}

// Limit discovery in large repositories. SDK file edits and explicit paths also
// work outside the discovery budget, but never outside the workspace.
export class Canvas {
  visible = false;
  files = [];
  watchers = new Map();
  offset = 0;
  follow = true;

  constructor(redraw, root = process.cwd()) {
    this.redraw = redraw;
    this.root = root;
  }

  close() {
    this.visible = false;
    this.scanId = undefined;
    this.load?.abort();
    clearTimeout(this.debounce);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.content = undefined;
    this.redraw();
  }

  async show(path) {
    this.visible = true;
    this.follow = !path;
    this.warning = '';
    if (path) await this.select(relative(this.root, resolve(this.root, path)));
    await this.scan();
  }

  changed(path) {
    const name = relative(this.root, resolve(this.root, path));
    if (!allowed(name) || !this.visible) return;
    if (this.follow || name === this.content?.path) void this.select(name);
    else if (!this.files.includes(name)) this.files.unshift(name);
  }

  watchDirectory(dir) {
    if (this.watchers.has(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, (_, file) => {
        if (!file || !allowed(file)) return;
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => this.scan(), 180);
      });
      watcher.on('error', error => { this.warning = error.code; this.redraw(); });
      this.watchers.set(dir, watcher);
    } catch (error) {
      this.warning = error.code;
    }
  }

  async scan() {
    if (!this.visible) return;
    const version = this.scanId = Symbol();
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
    if (selected && (this.content?.path !== selected || this.content.mtimeMs !== current?.time)) {
      await this.select(selected);
    } else {
      if (!selected) this.content = undefined;
      this.redraw();
    }
  }

  move(step) {
    if (!this.files.length) return;
    this.follow = false;
    const index = this.files.indexOf(this.content?.path);
    return this.select(this.files[(index + step + this.files.length) % this.files.length]);
  }

  async select(path) {
    this.load?.abort();
    const { signal } = this.load = new AbortController();
    const sameFile = this.content?.path === path;
    if (!sameFile) {
      this.offset = 0;
      this.content = { path, message: 'Loading…' };
    }
    this.redraw();
    try {
      const content = await preview(this.root, path, signal);
      if (!signal.aborted) {
        this.content = content;
        if (!this.files.includes(path)) this.files.unshift(path);
      }
    } catch (error) {
      if (!signal.aborted) this.content = { path, message: error.message };
    }
    this.redraw();
  }
}
