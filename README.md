# jobgate

Run several coding agents on one Mac without them overloading it. When two agents start a test suite or build at the same time, `jobgate` makes them take turns.

![Two agents run their tests through jobgate. The second waits until the first finishes, then starts.](docs/demo.gif)

macOS only. Needs Node.js 22.13 or later. No npm dependencies, no background service.

## Does it help?

Six identical jobs started together, on an M3 Max with 14 cores and 36 GB. Each used 10 worker threads. Average of two runs:

| | First job done | Average job done | All jobs done | Peak memory |
|---|---|---|---|---|
| All at once | 10.6s | 10.6s | 10.6s | 3.3 GB |
| With jobgate | 3.8s | 7.5s | 11.2s | 1.4 GB |

Jobs finish sooner on average and use far less memory. The whole batch takes about 5% longer. These are synthetic jobs, so run `npm run bench` to try it on your Mac.

## Install

From a clone of this repository:

```sh
npm link
jobgate --help
```

## Use it with Claude Code

`jobgate hooks` prints hooks that queue heavy commands automatically. Merge them into `~/.claude/settings.json`.

- Before a Bash call that looks like a test, build, lint or install, the hook waits for a turn. It ends the turn when the call finishes.
- It never approves, blocks or rewrites a command. Your permission prompts work as before.
- If no turn comes up within 5 minutes, or anything goes wrong, the command runs anyway.

With other agents, tell them to put `jobgate run --` before heavy commands.

Limits of the hooks:

- A command run in the background gives up its turn as soon as it starts.
- A turn is held while a permission prompt is open.
- Memory pausing (below) only works with `jobgate run`.

## Commands

| Command | What it does |
|---|---|
| `jobgate run -- <command>` | Waits for a turn, then runs the command with its normal output and exit code |
| `jobgate run --priority background -- <command>` | Also keeps it on the efficiency cores. `utility` is milder |
| `jobgate run --weight 2 -- <command>` | Takes two slots |
| `jobgate status` | Shows the queue, memory pressure, and what each agent and its child processes use |
| `jobgate leftovers` | Lists dev processes that outlived whatever started them |
| `jobgate leftovers --stop <pid>` | Stops the ones you name, with their children |
| `jobgate spotlight` | Measures Spotlight's CPU use and shows which dependency folders it indexes |

`status`, `leftovers` and `spotlight` take `--json`.

## How it works

- **Turns** are first come, first served. The queue is a SQLite file, so there's no service to run. If a job crashes, its turn is freed.
- **Low memory:** when macOS reports memory pressure, no new jobs start until it clears or the running ones finish.
- **Critical memory:** every `jobgate run` job except the oldest is paused, then resumed when memory recovers. Pausing stops a job from asking for more memory. It doesn't free what the job already holds.
- **Nested jobs** run straight away, so a script that calls `jobgate` can't block itself.

If `jobgate` itself is force-killed while a job is paused, that job stays paused. Resume it with `kill -CONT <pid>`.

## Settings

Optional, in `~/.local/state/jobgate/config.json`:

```json
{
  "slots": 2,
  "heavy": ["bazel (build|test)"],
  "hookWaitSeconds": 300,
  "hookHoldSeconds": 900
}
```

- `slots`: jobs that may run at once. The default is one per six CPU cores.
- `heavy`: extra patterns the hooks should queue, matched from the start of each command.
- `hookWaitSeconds`: how long a hook waits before letting the command run anyway. Print the hooks again after changing it.
- `hookHoldSeconds`: the longest a hook can hold a turn.

## Development

```sh
npm test
npm run bench
```

## License

MIT
