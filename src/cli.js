import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hook, hookSettings } from './hook.js';
import { agents, leftovers, spotlight, stopLeftovers } from './inspect.js';
import { Queue, config } from './queue.js';
import { run } from './run.js';
import { bytes, duration, pressure, processes, swapUsed } from './system.js';

const HELP = `jobgate: heavy jobs from parallel coding agents take turns

  jobgate run [options] -- <command>   Run a command when it has a turn
      --weight <n>                     Slots to take (default 1)
      --priority utility|background    Yield to your other work; background uses efficiency cores
      --quiet                          Hide waiting and pausing messages
  jobgate status [--json]              Queue, memory and running agents
  jobgate leftovers [--json]           Dev processes whose parent has exited
  jobgate leftovers --stop <pid>...    Stop the ones you name
  jobgate spotlight [--json]           What Spotlight costs, and which code it indexes
  jobgate hooks                        Print Claude Code hooks that queue heavy commands

Settings: config.json in ~/.local/state/jobgate, or JOBGATE_SLOTS.
`;

const options = { help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }, json: { type: 'boolean' }, quiet: { type: 'boolean' }, weight: { type: 'string' }, priority: { type: 'string' }, stop: { type: 'boolean' }, seconds: { type: 'string' } };
const ALLOWED = { run: ['quiet', 'weight', 'priority'], status: ['json'], leftovers: ['json', 'stop'], spotlight: ['json', 'seconds'], hooks: [], hook: [] };
const LEVEL = { 1: 'normal', 2: 'low', 4: 'critical' };
const show = (value, json, format) => console.log(json ? JSON.stringify(value, null, 2) : format(value));

export async function main(args) {
  const split = args.indexOf('--');
  const { values, positionals: [command, ...rest] } = parseArgs({ args: split < 0 ? args : args.slice(0, split), options, allowPositionals: true });
  const trailing = split < 0 ? [] : args.slice(split + 1);
  if (values.version) { console.log('0.1.0'); return 0; }
  if (values.help || !command) { console.log(HELP); return 0; }
  if (!Object.hasOwn(ALLOWED, command)) throw new Error(`unknown command "${command}". Try jobgate --help.`);
  for (const flag of Object.keys(values)) if (!ALLOWED[command].includes(flag)) throw new Error(`--${flag} doesn't work with ${command}.`);
  if (split >= 0 && command !== 'run') throw new Error('-- only works with run.');

  switch (command) {
    case 'run': {
      if (rest.length || !trailing.length) throw new Error('put the command after --, for example: jobgate run -- npm test');
      const weight = Number(values.weight ?? 1);
      if (!Number.isInteger(weight) || weight < 1) throw new Error('--weight must be a whole number of at least 1.');
      if (values.priority && !['normal', 'utility', 'background'].includes(values.priority)) throw new Error('--priority must be normal, utility or background.');
      return run(trailing, { weight, priority: values.priority, quiet: values.quiet });
    }
    case 'status': {
      const queue = new Queue();
      await queue.reap();
      const jobs = queue.all();
      queue.close();
      const [level, swap, all] = await Promise.all([pressure(), swapUsed(), processes()]);
      show({ slots: config().slots, memory: LEVEL[level] ?? String(level), swapUsed: swap, jobs, agents: agents(all) }, values.json, s => [
        `Memory pressure ${s.memory}, swap ${bytes(s.swapUsed)}, ${s.slots} ${s.slots === 1 ? 'slot' : 'slots'}`, '',
        s.jobs.length ? 'Jobs' : 'No jobs running or waiting.',
        ...s.jobs.map(job => `  ${job.state.padEnd(8)} ${duration((Date.now() - job.since) / 1000).padStart(4)}  ${job.label}`),
        ...(s.agents.length ? ['', 'Agents, with everything they started'] : []),
        ...s.agents.map(a => `  ${a.name.padEnd(9)} pid ${String(a.pid).padEnd(6)} ${bytes(a.memory).padStart(8)}  ${a.cpu.toFixed(0).padStart(4)}% CPU  ${a.processes} processes`),
      ].join('\n'));
      return 0;
    }
    case 'leftovers': {
      if (values.stop) {
        const pids = rest.map(Number);
        if (!pids.length || !pids.every(pid => Number.isInteger(pid) && pid > 1)) throw new Error('name the pids to stop, for example: jobgate leftovers --stop 1234');
        const result = await stopLeftovers(pids);
        show(result, values.json, r => `Stopped ${r.stopped} processes.${r.stillRunning.length ? ` Still running: ${r.stillRunning.join(', ')}.` : ''}`);
        return result.stillRunning.length ? 1 : 0;
      }
      if (rest.length) throw new Error('add --stop to stop processes.');
      show(await leftovers(), values.json, items => items.length ? [
        'These outlived whatever started them. Some may be meant to keep running, so check before stopping any.', '',
        ...items.map(p => `  pid ${String(p.pid).padEnd(6)} ${duration(p.age).padStart(4)} ${bytes(p.memory).padStart(8)} ${p.cpu.toFixed(0).padStart(4)}% CPU  ${p.command.slice(0, 90)}\n             ${p.cwd ?? 'folder unknown'}`),
      ].join('\n') : 'No leftover dev processes.');
      return 0;
    }
    case 'spotlight': {
      const seconds = Number(values.seconds ?? 5);
      if (!(seconds > 0 && seconds <= 60)) throw new Error('--seconds must be between 1 and 60.');
      show(await spotlight(seconds), values.json, s => [
        `Spotlight is using ${s.nowPercent.toFixed(1)}% of one core now and has averaged ${s.averagePercent.toFixed(2)}% since it started.`,
        'The average misses short-lived workers that have already exited.', '',
        `${s.inDependencies} of ${s.indexed} indexed package.json files are installed dependencies.`,
        ...s.folders.map(f => `  ${String(f.packages).padStart(6)}  ${f.folder}`),
        ...(s.folders.length ? ['', 'To exclude a folder: System Settings > Spotlight > Search Privacy.'] : []),
      ].join('\n'));
      return 0;
    }
    case 'hooks': {
      const program = fileURLToPath(new URL('../bin/jobgate.js', import.meta.url));
      console.log(JSON.stringify(hookSettings(`'${program.replaceAll("'", "'\\''")}'`), null, 2));
      return 0;
    }
    case 'hook': {
      try {
        if (!['pre', 'post', 'end'].includes(rest[0])) throw new Error(`unknown hook "${rest[0]}"`);
        let text = '';
        for await (const chunk of process.stdin) text += chunk;
        await hook(rest[0], JSON.parse(text));
      } catch (error) { console.error(`jobgate: ${error.message}`); }
      return 0; // never get in the way of the agent
    }
  }
}
