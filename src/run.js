import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { Queue, config } from './queue.js';
import { delay, pressure, processes, signalAll, tree } from './system.js';

const say = text => process.stderr.write(`jobgate: ${text}\n`);

/** Waits for this job's turn. Resolves false if `until` passes first. */
export async function waitForTurn(queue, id, { slots, until = Infinity, onWait = () => {} }) {
  let told = false;
  for (;;) {
    await queue.reap();
    const level = await pressure();
    if (queue.admit(id, { slots, pressure: level })) return true;
    if (Date.now() >= until) return false;
    if (!told) { told = true; onWait(queue.all().filter(job => job.id < id).length, level); }
    await delay(200 + Math.random() * 100);
  }
}

export async function run(command, { weight = 1, priority = 'normal', quiet = false } = {}) {
  // A job started by another job already has a turn. Queueing it again could deadlock.
  if (process.env.JOBGATE_JOB) return finish(start(command, priority, process.env.JOBGATE_JOB));

  const { slots } = config();
  const queue = new Queue();
  let id;
  const abandon = signal => { if (id) queue.remove(id); process.exit(128 + constants.signals[signal]); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, abandon);
  id = await queue.add({ kind: 'run', weight: Math.min(weight, slots), label: command.join(' ').slice(0, 200), cwd: process.cwd() });
  try {
    await waitForTurn(queue, id, { slots, onWait: (ahead, level) => quiet || say(level > 1 ? 'waiting, memory is low' : `waiting, ${ahead} ahead`) });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, abandon);
    const child = start(command, priority, id);
    const watcher = watch(queue, id, child, quiet);
    try { return await finish(child); } finally { watcher.stop(); }
  } finally { queue.remove(id); queue.close(); }
}

function start(command, priority, id) {
  const [file, ...args] = priority === 'normal' ? command : ['taskpolicy', ...(priority === 'background' ? ['-b'] : ['-c', 'utility']), ...command];
  return spawn(file, args, { stdio: 'inherit', env: { ...process.env, JOBGATE_JOB: String(id) } });
}

function finish(child) {
  // The terminal sends Ctrl-C to the child too, so just outlive it. Other signals reach only us: pass them on.
  const ignore = () => {};
  const forward = signal => child.kill(signal);
  process.on('SIGINT', ignore); process.on('SIGTERM', forward); process.on('SIGHUP', forward);
  return new Promise((resolve, reject) => {
    child.on('error', error => reject(error.code === 'ENOENT' ? new Error(`command not found: ${child.spawnfile}`) : error));
    child.on('exit', (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
  }).finally(() => { process.off('SIGINT', ignore); process.off('SIGTERM', forward); process.off('SIGHUP', forward); });
}

/** When memory is critical, pauses every job but the oldest, then resumes once it recovers. */
function watch(queue, id, child, quiet) {
  let paused = false;
  let stopped = false;
  const signal = async name => signalAll(tree(await processes(), child.pid).map(p => p.pid), name);
  const check = async () => {
    const level = await pressure();
    const older = queue.all().some(job => job.id < id && job.kind === 'run' && job.state !== 'waiting');
    if (stopped) return;
    if (!paused && level >= 4 && older) {
      paused = true;
      queue.update(id, { state: 'paused' });
      if (!quiet) say('paused, memory is critical');
      await signal('SIGSTOP');
    } else if (paused && (level < 2 || !older)) {
      await signal('SIGCONT');
      paused = false;
      queue.update(id, { state: 'running' });
      if (!quiet) say('resumed');
    }
  };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await check(); } catch { /* a failed reading is retried on the next tick */ } finally { busy = false; }
  }, Number(process.env.JOBGATE_WATCH_MS || 2000));
  // A stopped process can't act on a signal until it is continued.
  const wake = () => { if (paused) signal('SIGCONT').catch(() => {}); };
  process.on('SIGTERM', wake); process.on('SIGHUP', wake); process.on('SIGINT', wake);
  return { stop() { stopped = true; clearInterval(timer); process.off('SIGTERM', wake); process.off('SIGHUP', wake); process.off('SIGINT', wake); } };
}
