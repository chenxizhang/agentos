import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const assets = new Map(Object.entries({
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
}));

// Serve only this document and same-folder static assets, never a directory listing.
export async function renderHtml(bytes, readAsset, signal) {
  const session = `canvas-${randomUUID().slice(0, 12)}`;
  const dir = await mkdtemp(join(tmpdir(), 'agentos-html-'));
  const config = join(dir, 'browser.json');
  const screenshot = join(dir, 'page.png');
  const prefix = `/${randomUUID()}/`;
  let remaining = 24 * 1024 * 1024;
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (req.method !== 'GET' || !path.startsWith(prefix)) throw new Error('Not found');
      const name = path.slice(prefix.length);
      const type = assets.get(extname(name).toLowerCase());
      const page = name === '';
      if (!page && (!type || remaining <= 0)) throw new Error('Unsupported asset');
      const data = page ? bytes : await readAsset(name);
      remaining -= data.length;
      if (remaining < 0) throw new Error('Page size limit exceeded');
      res.writeHead(200, {
        'Content-Type': page ? 'text/html; charset=utf-8' : type,
        'Content-Security-Policy': "sandbox allow-same-origin; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  const browser = (args, abort = signal) => run('agent-browser', ['--session', session, '--config', config,
    '--allowed-domains', '127.0.0.1', ...args], {
    cwd: dir, signal: abort ?? undefined, timeout: 15000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8', XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
  });
  let launched = false;
  try {
    await writeFile(config, '{}');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    signal?.throwIfAborted();
    launched = true;
    await browser(['open', `http://127.0.0.1:${server.address().port}${prefix}`]);
    await browser(['screenshot', screenshot, '--full']);
    if ((await stat(screenshot)).size > 12 * 1024 * 1024) throw new Error('Page screenshot exceeds 12 MiB.');
    return await readFile(screenshot);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.message === 'Page screenshot exceeds 12 MiB.') throw error;
    throw new Error('HTML preview needs Chrome. Ask to "install browser" or check agent-browser diagnostics.');
  } finally {
    server.close();
    server.closeAllConnections();
    try {
      if (launched) await browser(['close'], null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
