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

// The interactive document runs in an opaque-origin frame. The outer page
// constrains frame navigation to this temporary origin, including redirects.
export async function openHtml(bytes, readAsset, signal, viewport) {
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
      const ext = extname(name).toLowerCase();
      const type = assets.get(ext) ?? (viewport && ['.js', '.mjs'].includes(ext) ? 'text/javascript' : null);
      const page = viewport ? name === 'document' : name === '';
      if (viewport && name === '') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; base-uri 'none'",
        });
        res.end('<!doctype html><style>body{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style>' +
          '<iframe sandbox="allow-scripts allow-forms" src="document"></iframe>');
        return;
      }
      if (!page && (!type || remaining <= 0)) throw new Error('Unsupported asset');
      const data = page ? bytes : await readAsset(name);
      remaining -= data.length;
      if (remaining < 0) throw new Error('Page size limit exceeded');
      res.writeHead(200, {
        'Content-Type': page ? 'text/html; charset=utf-8' : type,
        'Content-Security-Policy': (viewport
          ? "sandbox allow-scripts allow-forms; script-src 'self' 'unsafe-inline'; "
          : 'sandbox allow-same-origin; ') +
          "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'",
        ...(viewport && !page ? { 'Access-Control-Allow-Origin': 'null' } : {}),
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
  let launched = false, closing;
  const close = () => closing ??= (async () => {
    server.close();
    server.closeAllConnections();
    try {
      if (launched) await browser(['close'], null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  try {
    await writeFile(config, '{}');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    signal?.throwIfAborted();
    launched = true;
    const resize = (width, height) => browser(['set', 'viewport', String(width), String(height)]);
    if (viewport) await resize(viewport.width, viewport.height);
    await browser(['open', `http://127.0.0.1:${server.address().port}${prefix}`]);
    return { browser, resize, screenshot, close };
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    throw new Error('HTML preview needs Chrome. Ask to "install browser" or check agent-browser diagnostics.', { cause: error });
  }
}

export async function renderHtml(bytes, readAsset, signal) {
  const page = await openHtml(bytes, readAsset, signal);
  try {
    await page.browser(['screenshot', page.screenshot, '--full']);
    if ((await stat(page.screenshot)).size > 12 * 1024 * 1024) throw new Error('Page screenshot exceeds 12 MiB.');
    return await readFile(page.screenshot);
  } finally {
    await page.close();
  }
}
