import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/jobgate.js', import.meta.url));
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function sandbox(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobgate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { ...process.env, JOBGATE_HOME: path.join(dir, 'home'), JOBGATE_SLOTS: '1', JOBGATE_WATCH_MS: '100', JOBGATE_JOB: '' } };
}

export function cli(args, { env, input, cwd } = {}) {
  const child = spawn(BIN, args, { env, cwd });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
  return { child, get out() { return out; }, get err() { return err; }, done: new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, out, err }))) };
}

export async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
}
export const jobs = async env => JSON.parse((await cli(['status', '--json'], { env }).done).out).jobs;
