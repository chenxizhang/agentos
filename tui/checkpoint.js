import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const EXCLUDES = ['.git', 'node_modules', '.venv', '__pycache__', '.cache', 'dist'];
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'AgentOS',
  GIT_AUTHOR_EMAIL: 'agentos@local',
  GIT_COMMITTER_NAME: 'AgentOS',
  GIT_COMMITTER_EMAIL: 'agentos@local',
};

function defaultStore(workspace) {
  const hash = createHash('sha256').update(resolve(workspace)).digest('hex').slice(0, 16);
  return join(homedir(), '.cache', 'agentos', 'checkpoints', hash);
}

export class CheckpointStore {
  constructor(workspace = process.cwd(), storeDir = defaultStore(workspace)) {
    this.workspace = resolve(workspace);
    this.storeDir = resolve(storeDir);
  }

  async git(args) {
    const { stdout } = await exec('/usr/bin/git', args, {
      cwd: this.workspace,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        ...GIT_ENV,
        GIT_DIR: this.storeDir,
        GIT_WORK_TREE: this.workspace,
      },
    });
    return stdout;
  }

  async ensure() {
    if (this.ready) return;
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    try {
      await stat(join(this.storeDir, 'HEAD'));
    } catch {
      await exec('/usr/bin/git', ['init', '--bare', '--quiet', this.storeDir], {
        cwd: this.workspace,
        env: { ...process.env, ...GIT_ENV },
      });
      await this.git(['config', 'core.bare', 'false']);
      await this.git(['config', 'core.worktree', this.workspace]);
      await this.git(['config', 'core.quotepath', 'false']);
    }
    this.ready = true;
  }

  pathspecs() {
    return ['--', '.', ...EXCLUDES.map(dir => `:(exclude)${dir}`)];
  }

  async stageAll() {
    await this.ensure();
    await this.git(['add', '-A', ...this.pathspecs()]);
  }

  async snapshot(label = 'Before turn') {
    await this.stageAll();
    const message = String(label).replace(/\s+/g, ' ').trim().slice(0, 120) || 'Before turn';
    await this.git(['commit', '--allow-empty', '--quiet', '-m', message]);
    const out = (await this.git(['log', '-1', '--format=%H\t%ct\t%s'])).trim();
    const [id, epoch, subject] = out.split('\t');
    return { id, shortId: id.slice(0, 7), time: new Date(Number(epoch) * 1000), label: subject };
  }

  async list(limit = 20) {
    await this.ensure();
    let out;
    try {
      out = await this.git(['log', `-${limit}`, '--format=%H\t%ct\t%s']);
    } catch {
      return [];
    }
    return out.trim().split('\n').filter(Boolean).map(line => {
      const [id, epoch, label] = line.split('\t');
      return { id, shortId: id.slice(0, 7), time: new Date(Number(epoch) * 1000), label };
    });
  }

  async previewRestore(id) {
    await this.stageAll();
    const raw = await this.git(['diff', '--cached', '--name-status', '-z', id, ...this.pathspecs()]);
    const parts = raw.split('\0').filter(Boolean);
    const modified = [], remove = [], restore = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i][0];
      const file = parts[i + 1];
      if (status === 'A') remove.push(file);
      else if (status === 'D') restore.push(file);
      else modified.push(file);
    }
    return { modified, remove, restore, total: modified.length + remove.length + restore.length };
  }

  async restore(id) {
    const plan = await this.previewRestore(id);
    if (!plan.total) return plan;
    for (const file of plan.remove) {
      await rm(join(this.workspace, file), { force: true });
    }
    if (plan.modified.length || plan.restore.length) {
      await this.git(['checkout', id, '--', ...plan.modified, ...plan.restore]);
    }
    await this.snapshot(`Undo to ${id.slice(0, 7)}`);
    return plan;
  }
}
