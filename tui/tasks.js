import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function listUserTimers(exec = run) {
  try {
    const { stdout } = await exec('/usr/bin/systemctl', ['--user', 'list-timers', '--all', '--output=json'], {
      timeout: 5000,
    });
    const parsed = JSON.parse(stdout || '[]');
    return parsed.map(item => ({
      unit: item.unit || item.activates || 'unknown.timer',
      activates: item.activates || '',
      next: item.next ? new Date(item.next / 1000).toLocaleString() : 'n/a',
      last: item.last ? new Date(item.last / 1000).toLocaleString() : 'never',
    }));
  } catch {
    return [];
  }
}

export async function listAllTasks(session, exec = run) {
  const [sdkResult, timers] = await Promise.all([
    session?.rpc?.tasks?.list?.().catch(() => ({ tasks: [] })) ?? Promise.resolve({ tasks: [] }),
    listUserTimers(exec),
  ]);
  const sdkTasks = (sdkResult.tasks ?? []).map(t => ({
    kind: 'sdk',
    id: t.id ?? t.taskId ?? '',
    status: t.status ?? 'running',
    description: t.description ?? 'Background task',
  }));
  const timerTasks = timers.map(t => ({
    kind: 'timer',
    id: t.unit,
    status: 'timer',
    description: `${t.unit}  ·  next ${t.next}`,
    activates: t.activates,
  }));
  return { sdkTasks, timerTasks, all: [...sdkTasks, ...timerTasks] };
}

export async function stopUserTimer(unit, exec = run) {
  if (!/^[\w@.:-]+\.timer$/.test(unit)) throw new Error(`Invalid timer unit: ${unit}`);
  await exec('/usr/bin/systemctl', ['--user', 'stop', unit], { timeout: 5000 });
}

export async function runUserTimerNow(unit, exec = run) {
  if (!/^[\w@.:-]+\.timer$/.test(unit)) throw new Error(`Invalid timer unit: ${unit}`);
  const service = unit.replace(/\.timer$/, '.service');
  await exec('/usr/bin/systemctl', ['--user', 'start', service], { timeout: 5000 });
}
