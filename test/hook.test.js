import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHeavy } from '../src/hook.js';
import { cli, jobs, sandbox, sleep } from './helpers.js';

const call = (command, tool = 'a', session = 's1') => JSON.stringify({ session_id: session, tool_use_id: tool, tool_name: 'Bash', tool_input: { command }, cwd: '/tmp' });

test('recognises heavy commands wherever they start', () => {
  for (const c of ['npm test', 'cd app && pnpm run build', 'CI=1 npx vitest run', 'pnpm --filter web test', 'pnpm exec tsc --noEmit', 'time cargo test', 'swift build | tail', '(yarn install)', 'node --test test/*.js', 'npm ci', 'npm run test:unit', 'git pull\nnpm test', 'docker build .']) assert.ok(isHeavy(c), c);
});
test('ignores commands that only mention heavy ones', () => {
  for (const c of ['ls', 'git commit -m "npm test && build"', 'cat vitest.config.ts', 'grep -r "pnpm build" .', 'npm view jest', 'echo npm test', "cat > x <<'EOF'\nnpm test\nEOF", 'npm run dev', 'makefile-lint', 'node server.js']) assert.ok(!isHeavy(c), c);
});
test('extra patterns can be added', () => assert.ok(isHeavy('bazel test //...', ['bazel (build|test)'])));

test('a second heavy call waits until the first one ends, and nothing is printed to approve it', async t => {
  const { env } = sandbox(t);
  assert.partialDeepStrictEqual(await cli(['hook', 'pre'], { env, input: call('npm test') }).done, { code: 0, out: '' });
  const second = cli(['hook', 'pre'], { env, input: call('npm test', 'b', 's2') });
  let finished = false;
  second.done.then(() => { finished = true; });
  await sleep(700);
  assert.equal(finished, false);
  await cli(['hook', 'post'], { env, input: call('npm test') }).done;
  assert.partialDeepStrictEqual(await second.done, { code: 0, out: '' });
  assert.deepEqual((await jobs(env)).map(j => j.session), ['s2']);
  await cli(['hook', 'end'], { env, input: JSON.stringify({ session_id: 's2' }) }).done;
  assert.deepEqual(await jobs(env), []);
});

test('light commands, other tools and broken input pass straight through', async t => {
  const { env } = sandbox(t);
  for (const input of [call('ls'), JSON.stringify({ tool_name: 'Read' }), 'not json', '']) assert.partialDeepStrictEqual(await cli(['hook', 'pre'], { env, input }).done, { code: 0, out: '' });
  assert.deepEqual(await jobs(env), []);
});
