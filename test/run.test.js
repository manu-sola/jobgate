import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { cli, jobs, sandbox, sleep, until } from './helpers.js';

const job = log => ['run', '--', 'sh', '-c', `echo start >> '${log}'; sleep 0.4; echo end >> '${log}'`];

test('passes through output, exit code and missing commands', async t => {
  const { env } = sandbox(t);
  assert.partialDeepStrictEqual(await cli(['run', '--', 'sh', '-c', 'echo hi; exit 7'], { env }).done, { code: 7, out: 'hi\n' });
  const missing = await cli(['run', '--', 'no-such-command-xyz'], { env }).done;
  assert.equal(missing.code, 1);
  assert.match(missing.err, /command not found: no-such-command-xyz/);
  assert.deepEqual(await jobs(env), []);
});

test('six simultaneous jobs with one slot never overlap', async t => {
  const { dir, env } = sandbox(t);
  const log = path.join(dir, 'log');
  const results = await Promise.all(Array.from({ length: 6 }, () => cli(job(log), { env }).done));
  assert.ok(results.every(r => r.code === 0));
  assert.equal(readFileSync(log, 'utf8'), 'start\nend\n'.repeat(6));
});

test('two slots run two at once, never three', async t => {
  const { dir, env } = sandbox(t);
  const log = path.join(dir, 'log');
  await Promise.all(Array.from({ length: 5 }, () => cli(job(log), { env: { ...env, JOBGATE_SLOTS: '2' } }).done));
  let running = 0, peak = 0;
  for (const line of readFileSync(log, 'utf8').trim().split('\n')) { running += line === 'start' ? 1 : -1; peak = Math.max(peak, running); }
  assert.equal(peak, 2);
});

test('a job inside a job runs straight away instead of deadlocking', async t => {
  const { env } = sandbox(t);
  assert.partialDeepStrictEqual(await cli(['run', '--', 'sh', '-c', `'${process.cwd()}/bin/jobgate.js' run -- echo nested`], { env }).done, { code: 0, out: 'nested\n' });
});

test('a job killed outright frees its slot', async t => {
  const { env } = sandbox(t);
  const first = cli(['run', '--', 'sleep', '3'], { env });
  await until(async () => (await jobs(env))[0]?.state === 'running', 'first job');
  const second = cli(['run', '--', 'echo', 'next'], { env });
  await until(() => second.err.includes('1 ahead'), 'second job to queue');
  first.child.kill('SIGKILL');
  assert.equal((await second.done).out, 'next\n');
});

test('SIGTERM reaches the command, and cancels a waiting job', async t => {
  const { env } = sandbox(t);
  const running = cli(['run', '--', 'sleep', '20'], { env });
  await until(async () => (await jobs(env))[0]?.state === 'running', 'job');
  const waiting = cli(['run', '--', 'echo', 'never'], { env });
  await until(() => waiting.err.includes('ahead'), 'queue');
  waiting.child.kill('SIGTERM');
  assert.partialDeepStrictEqual(await waiting.done, { code: 143, out: '' });
  running.child.kill('SIGTERM');
  assert.equal((await running.done).code, 143);
  assert.deepEqual(await jobs(env), []);
});

test('low memory holds new jobs; critical memory pauses all but the oldest', async t => {
  const { dir, env: base } = sandbox(t);
  const file = path.join(dir, 'pressure');
  const env = { ...base, JOBGATE_SLOTS: '2', JOBGATE_PRESSURE_FILE: file };
  writeFileSync(file, '1');
  const log = path.join(dir, 'ticks');
  const oldest = cli(['run', '--', 'sleep', '30'], { env });
  await until(async () => (await jobs(env))[0]?.state === 'running', 'oldest');
  // The ticking loop is a grandchild, so this also proves the whole tree is paused.
  const newer = cli(['run', '--', 'sh', '-c', `sh -c 'while :; do echo . >> "${log}"; sleep 0.05; done'; :`], { env });
  await until(async () => (await jobs(env))[1]?.state === 'running', 'newer');

  writeFileSync(file, '4');
  await until(() => newer.err.includes('paused'), 'pause');
  await sleep(300);
  const ticks = readFileSync(log, 'utf8').length;
  await sleep(400);
  assert.equal(readFileSync(log, 'utf8').length, ticks, 'paused job kept running');
  assert.deepEqual((await jobs(env)).map(j => j.state), ['running', 'paused']);

  writeFileSync(file, '1');
  await until(() => newer.err.includes('resumed'), 'resume');
  await until(() => readFileSync(log, 'utf8').length > ticks, 'ticks to continue');

  writeFileSync(file, '2');
  const held = cli(['run', '--', 'echo', 'later'], { env });
  await until(() => held.err.includes('memory is low'), 'hold');
  held.child.kill('SIGTERM');
  // Take down the loop's own group member first: sh forwards nothing to its child.
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('pkill', ['-f', log]); } catch { /* already gone */ }
  newer.child.kill('SIGTERM'); oldest.child.kill('SIGTERM');
  await Promise.all([held.done, newer.done, oldest.done]);
});

test('rejects bad options', async t => {
  const { env } = sandbox(t);
  for (const args of [['run'], ['run', 'ls'], ['run', '--weight', '0', '--', 'ls'], ['nope'], ['status', '--weight', '1'], ['leftovers', '--stop', 'x']]) assert.equal((await cli(args, { env }).done).code, 1, args.join(' '));
});
