// Claude Code hooks: hold a heavy Bash call until it has a turn, then release the turn when the call ends.
// A hook never blocks or approves a command. On any problem it stays silent and lets the call through.
import { Queue, config } from './queue.js';
import { waitForTurn } from './run.js';
import { processes } from './system.js';

const HEAVY = [
  /^(vitest|jest|mocha|playwright|cypress|tsc|turbo|nx|webpack|xcodebuild|pytest|tox|gradle|\.\/gradlew|mvn|make|cmake)\b/,
  /^(next|vite|rollup|tsup|docker|docker compose) build\b/,
  /^(cargo|go|swift|dotnet) (build|test|check|clippy|bench)\b/,
  /^node (--\S+ )*--test\b/,
  /^(npm|pnpm|yarn|bun) (-\S+( \S+)? )*(run )?(test|build|lint|typecheck|type-check|check|e2e)\b/,
  /^(npm|pnpm|yarn|bun) (install|ci|i)\b/,
];

/** Whether any command in a shell line is heavy. Quoted text is ignored, so a commit message can't match. */
export function isHeavy(line, extra = []) {
  const patterns = [...HEAVY, ...extra.map(source => new RegExp(`^(?:${source})`))];
  return line.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, '').replace(/\\\n/g, ' ').replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q').split(/&&|\|\||[;|&\n()]/).some(part => {
    const command = part.trim().replace(/\s+/g, ' ')
      .replace(/^((\w+=\S*|time|env|nice|command|npx|bunx|pnpx|(pnpm|yarn|npm) (exec|dlx)|--) )+/, '');
    return patterns.some(pattern => pattern.test(command));
  });
}

/** The Claude process above this hook. Its exit frees the turn. */
async function agentAbove() {
  const all = new Map((await processes()).map(p => [p.pid, p]));
  for (let p = all.get(process.ppid); p && p.pid > 1; p = all.get(p.ppid)) {
    if (/(^|\/)claude( |$)/.test(p.command)) return p;
  }
  return null;
}

export async function hook(event, input) {
  if (event === 'pre') {
    const settings = config();
    const command = input.tool_input?.command;
    if (input.tool_name !== 'Bash' || typeof command !== 'string' || /\bjobgate\b/.test(command) || !isHeavy(command, settings.heavy)) return;
    const queue = new Queue();
    const id = await queue.add({ kind: 'hook', label: command.replace(/\s+/g, ' ').slice(0, 200), cwd: input.cwd ?? process.cwd(), session: input.session_id ?? '', tool: input.tool_use_id ?? null });
    try {
      if (!await waitForTurn(queue, id, { slots: settings.slots, until: Date.now() + settings.hookWaitSeconds * 1000 })) { queue.remove(id); return; }
      const agent = await agentAbove();
      queue.update(id, { pid: agent?.pid ?? null, started: agent?.started ?? null, expires: Date.now() + settings.hookHoldSeconds * 1000 });
    } catch (error) { queue.remove(id); throw error; } finally { queue.close(); }
  } else {
    const queue = new Queue();
    queue.release(input.session_id ?? '', event === 'post' ? input.tool_use_id : null);
    queue.close();
  }
}

export function hookSettings(program) {
  const entry = (event, timeout) => ({ type: 'command', command: `${program} hook ${event}`, timeout });
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [entry('pre', config().hookWaitSeconds + 30)] }],
      PostToolUse: [{ matcher: 'Bash', hooks: [entry('post', 10)] }],
      PostToolUseFailure: [{ matcher: 'Bash', hooks: [entry('post', 10)] }],
      UserPromptSubmit: [{ hooks: [entry('end', 10)] }],
      Stop: [{ hooks: [entry('end', 10)] }],
      SessionEnd: [{ hooks: [entry('end', 10)] }],
    },
  };
}
