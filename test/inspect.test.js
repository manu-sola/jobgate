import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { agents, findLeftovers } from '../src/inspect.js';
import { parseProcesses, tree } from '../src/system.js';
import { cli, sandbox } from './helpers.js';

const uid = process.getuid();
const p = (pid, ppid, command, o = {}) => ({ pid, ppid, uid, rss: 100, cpu: 1, age: 500, command, ...o });

test('parses ps output', () => {
  const [row] = parseProcesses('  501     1   501  10240  12.5   1:02.50 02-03:04:05 S    Tue Dec 22 20:12:01 2026     node a b\nnoise');
  assert.deepEqual(row, { pid: 501, ppid: 1, uid: 501, rss: 10485760, cpu: 12.5, cpuSeconds: 62.5, age: 183845, state: 'S', started: 'Tue Dec 22 20:12:01 2026', command: 'node a b' });
});
test('adds up everything an agent started', () => {
  const all = [p(10, 5, 'claude --resume'), p(11, 10, 'zsh'), p(12, 11, 'node vitest'), p(13, 5, 'vim claude.md')];
  assert.deepEqual(tree(all, 10).map(x => x.pid), [10, 11, 12]);
  assert.partialDeepStrictEqual(agents(all), [{ pid: 10, processes: 3, memory: 300 }]);
  assert.equal(agents(all).length, 1);
});
test('leftovers exclude services, apps, other users and new processes', () => {
  const all = [p(20, 1, 'node server.js'), p(21, 20, 'esbuild'), p(22, 1, 'node managed.js'), p(23, 1, 'node new.js', { age: 5 }), p(24, 1, 'node other.js', { uid: uid + 1 }), p(25, 1, '/Applications/X.app/Contents/MacOS/node'), p(26, 1, 'ssh-agent'), p(27, 9, 'node child.js')];
  assert.deepEqual(findLeftovers(all, new Set([22]), uid).map(x => [x.pid, x.family.length]), [[20, 2]]);
});
test('refuses to stop anything that is not a leftover', async t => {
  const child = spawn('sleep', ['20']);
  t.after(() => child.kill());
  const result = await cli(['leftovers', '--stop', String(child.pid)], { env: sandbox(t).env }).done;
  assert.equal(result.code, 1);
  assert.match(result.err, /Nothing was stopped/);
  assert.equal(child.exitCode, null);
});
