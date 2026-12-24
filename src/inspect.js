// Read-only views of the machine, plus stopping leftovers the user names explicitly.
import path from 'node:path';
import { delay, processes, read, signalAll, startTimes, tree } from './system.js';

const AGENT = /^(\S*\/)?(claude|codex|opencode|gemini|aider|goose|amp|cursor-agent)( |$)/;
const TOOL = /(^|[\s/])(node|bun|deno|esbuild|tsserver|vite|vitest|jest|webpack|turbo|next-server|playwright|chrome-headless-shell|postgres|python[\d.]*|ruby|cargo|gopls|rust-analyzer|sourcekit-lsp)(\s|$)/;
const sum = (list, key) => list.reduce((total, p) => total + p[key], 0);

export function agents(all) {
  return all.filter(p => p.uid === process.getuid() && AGENT.test(p.command)).map(p => {
    const family = tree(all, p.pid);
    return { pid: p.pid, name: p.command.match(AGENT)[2], processes: family.length, cpu: sum(family, 'cpu'), memory: sum(family, 'rss'), age: p.age };
  }).sort((a, b) => b.memory - a.memory);
}

/** Developer processes whose parent has exited. Services run by launchd are left out: they are meant to be there. */
export function findLeftovers(all, managed, uid = process.getuid()) {
  return all.filter(p => p.ppid === 1 && p.uid === uid && p.age > 60 && !managed.has(p.pid) && !/\.app\/Contents\//.test(p.command) && TOOL.test(p.command.split(' ').slice(0, 2).join(' ')))
    .map(p => ({ ...p, family: tree(all, p.pid) })).sort((a, b) => sum(b.family, 'rss') - sum(a.family, 'rss'));
}

const managedPids = async () => new Set((await read('launchctl', ['list'])).split('\n').map(line => parseInt(line, 10)).filter(Number.isInteger));

export async function leftovers() {
  const [all, managed] = await Promise.all([processes(), managedPids()]);
  const found = findLeftovers(all, managed);
  return Promise.all(found.map(async p => ({
    pid: p.pid, age: p.age, processes: p.family.length, cpu: sum(p.family, 'cpu'), memory: sum(p.family, 'rss'), command: p.command,
    cwd: (await read('lsof', ['-a', '-p', String(p.pid), '-d', 'cwd', '-Fn']).catch(() => '')).match(/^n(.+)$/m)?.[1] ?? null,
  })));
}

export async function stopLeftovers(pids) {
  const [all, managed] = await Promise.all([processes(), managedPids()]);
  const found = new Map(findLeftovers(all, managed).map(p => [p.pid, p]));
  const unknown = pids.filter(pid => !found.has(pid));
  if (unknown.length) throw new Error(`Not a leftover process: ${unknown.join(', ')}. Nothing was stopped.`);
  const targets = pids.flatMap(pid => found.get(pid).family);
  signalAll(targets.map(p => p.pid), 'SIGTERM');
  let remaining = targets;
  for (let i = 0; i < 25 && remaining.length; i++) {
    await delay(200);
    const now = await startTimes(remaining.map(p => p.pid));
    remaining = remaining.filter(p => now.get(p.pid) === p.started);
  }
  return { stopped: targets.length - remaining.length, stillRunning: remaining.map(p => p.pid) };
}

const SPOTLIGHT = /\/(mds|mds_stores|mdworker|mdworker_shared|corespotlightd)( |$)/;

export async function spotlight(sampleSeconds) {
  const sample = async () => new Map((await processes()).filter(p => SPOTLIGHT.test(p.command)).map(p => [p.pid, p]));
  const index = await read('mdfind', ["kMDItemFSName == 'package.json'"], { timeout: 30_000 });
  await delay(2000); // let Spotlight settle, so the sample doesn't measure our own search
  const before = await sample();
  const begun = Date.now();
  await delay(sampleSeconds * 1000);
  const after = await sample();
  const wall = (Date.now() - begun) / 1000;
  const used = [...after.values()].reduce((total, p) => total + p.cpuSeconds - (before.get(p.pid)?.cpuSeconds ?? 0), 0);
  const oldest = Math.max(1, ...[...after.values()].map(p => p.age));
  const manifests = index.split('\n').filter(Boolean);
  const folders = new Map();
  for (const file of manifests) {
    const cut = file.search(/\/(node_modules|pnpm\/store|pnpm\/links)\//);
    if (cut > 0) { const folder = path.normalize(file.slice(0, cut)); folders.set(folder, (folders.get(folder) ?? 0) + 1); }
  }
  return {
    nowPercent: used / wall * 100, averagePercent: [...after.values()].reduce((total, p) => total + p.cpuSeconds, 0) / oldest * 100,
    indexed: manifests.length, inDependencies: [...folders.values()].reduce((a, b) => a + b, 0),
    folders: [...folders].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([folder, packages]) => ({ folder, packages })),
  };
}
