// Compares six heavy jobs started together with the same six taking turns.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processes, tree } from '../src/system.js';

const JOBS = 6, WORKERS = Math.max(2, Math.round(availableParallelism() * 0.7)), MB = 40;
const bin = fileURLToPath(new URL('../bin/jobgate.js', import.meta.url));
// Each worker holds memory and does a fixed amount of hashing, like one test worker.
const code = `const {Worker}=require('node:worker_threads');const src=${JSON.stringify(`const b=Buffer.alloc(${MB}*1048576,1);const {createHash}=require('node:crypto');for(let i=0;i<60;i++)createHash('sha512').update(b).digest();`)};for(let i=0;i<${WORKERS};i++)new Worker(src,{eval:true});`;

async function round(name, prefix, env) {
  const begun = performance.now();
  const children = Array.from({ length: JOBS }, () => { const [file, ...args] = [...prefix, process.execPath, '-e', code]; return spawn(file, args, { stdio: 'ignore', env }); });
  let peak = 0, sampling = true;
  const sampler = (async () => { while (sampling) { const all = await processes(); peak = Math.max(peak, children.flatMap(c => tree(all, c.pid)).reduce((n, p) => n + p.rss, 0)); await new Promise(r => setTimeout(r, 150)); } })();
  const times = (await Promise.all(children.map(c => new Promise((resolve, reject) => c.on('exit', status => (status ? reject(new Error(`job failed: ${status}`)) : resolve((performance.now() - begun) / 1000))))))).sort((a, b) => a - b);
  sampling = false; await sampler;
  return { name, first: times[0], average: times.reduce((a, b) => a + b) / JOBS, last: times.at(-1), peakGB: peak / 1024 ** 3 };
}

const home = mkdtempSync(path.join(tmpdir(), 'jobgate-bench-'));
const env = { ...process.env, JOBGATE_HOME: home, JOBGATE_JOB: '' };
console.log(`${cpus()[0].model}, ${availableParallelism()} cores, ${Math.round(totalmem() / 1024 ** 3)} GB. ${JOBS} jobs, ${WORKERS} workers each.\n`);
try {
  const rows = [];
  for (let i = 0; i < 2; i++) { rows.push(await round('all at once', [], env)); rows.push(await round('jobgate', [bin, 'run', '--quiet', '--'], env)); }
  console.log('| | first done | average done | all done | peak memory |\n|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.name} | ${r.first.toFixed(1)}s | ${r.average.toFixed(1)}s | ${r.last.toFixed(1)}s | ${r.peakGB.toFixed(1)} GB |`);
} finally { rmSync(home, { recursive: true, force: true }); }
