// Reads macOS process and memory state through the built-in command line tools.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function read(command, args, { timeout = 10_000 } = {}) {
  return (await exec(command, args, { env, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
}

const seconds = value => {
  const [days, clock] = value.includes('-') ? value.split('-') : [0, value];
  return Number(days) * 86400 + clock.split(':').reduce((total, part) => total * 60 + Number(part), 0);
};

const LSTART = String.raw`\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4}`;
const ROW = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(${LSTART})\s+(.*)$`);

export function parseProcesses(text) {
  return text.split('\n').flatMap(line => {
    const m = line.match(ROW);
    if (!m) return [];
    const [, pid, ppid, uid, rss, cpu, time, elapsed, state, started, command] = m;
    return [{ pid: +pid, ppid: +ppid, uid: +uid, rss: +rss * 1024, cpu: +cpu, cpuSeconds: seconds(time), age: seconds(elapsed), state, started: started.replace(/\s+/g, ' '), command }];
  });
}

export const processes = async () => parseProcesses(await read('ps', ['-axww', '-o', 'pid=,ppid=,uid=,rss=,%cpu=,time=,etime=,state=,lstart=,command=']));

/** Start times by pid. A pid with a different start time is a different process. */
export async function startTimes(pids) {
  if (!pids.length) return new Map();
  const text = await read('ps', ['-o', 'pid=,lstart=', '-p', [...new Set(pids)].join(',')]).catch(error => {
    if (error.code === 1) return error.stdout ?? ''; // ps exits 1 when none of the pids exist
    throw error;
  });
  return new Map(text.split('\n').flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    return m ? [[+m[1], m[2].replace(/\s+/g, ' ')]] : [];
  }));
}

/** A process followed by everything it started. */
export function tree(all, root) {
  const children = Map.groupBy(all, p => p.ppid);
  const found = [];
  const queue = all.filter(p => p.pid === root);
  while (queue.length) {
    const next = queue.shift();
    found.push(next);
    queue.push(...(children.get(next.pid) ?? []));
  }
  return found;
}

/** 1 normal, 2 warning, 4 critical: the kernel's own reading. */
export async function pressure() {
  // Lets tests simulate a machine that is out of memory.
  const text = process.env.JOBGATE_PRESSURE_FILE ? await readFile(process.env.JOBGATE_PRESSURE_FILE, 'utf8') : await read('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']);
  return Number(text) || 1;
}

export async function swapUsed() {
  const m = (await read('sysctl', ['-n', 'vm.swapusage'])).match(/used = ([\d.]+)([KMG])/);
  return m ? Number(m[1]) * 1024 ** ('KMG'.indexOf(m[2]) + 1) : 0;
}

export function signalAll(pids, signal) {
  for (const pid of pids) { try { process.kill(pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
}

export const bytes = n => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
export const duration = s => (s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`);
