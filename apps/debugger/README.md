# Smithers script debugger

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Follow a script from its source to the calls it made.</strong></p>

<p align="center">
  <a href="#start">Start</a> ·
  <a href="#connect-an-agent">Connect an agent</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#known-gaps">Known gaps</a>
</p>

## Overview

This local proof of concept lets you trace a failed call back to the script that made it. A coding agent writes Smithers scripts in VibeLang
over MCP, saves them, runs them on the durable engine and reads back real call
frames. A switch turns on an Effect UI debugger for those same runs.

```
agent ── MCP (HTTP or stdio) ─┐
shell ── smithers-debugger ───┼─▶ command catalog (flows/, @smthrs/fs + Incur)
browser ── Effect UI ─────────┘        │
                                       ▼
                         core: Store · Source · Engine · Trace
                                       │
              NodeRuntime.layerHost (SQLite) ── RunInspection
```

## Start

Run from the repository root, then open `http://127.0.0.1:4317/` to inspect runs from a connected agent.

```sh
pnpm install
node apps/debugger/bin/smithers-debugger.mjs serve --ui
```

| What | Where |
| --- | --- |
| UI | http://127.0.0.1:4317/ |
| MCP, Streamable HTTP | http://127.0.0.1:4317/mcp |
| Data | `~/.smithers/debugger` (`--data <dir>` or `SMITHERS_DEBUGGER_DATA`) |
| Port | `--port <n>` or `SMITHERS_DEBUGGER_PORT` |

`--ui` and `--no-ui` set the switch at start; `ui set --enabled true|false`
flips it while serving. The switch is saved. With the UI off, `/` answers 404
and every command behaves the same.

## Connect an agent

Claude Code, to the serving process:

```sh
claude mcp add --transport http smithers-debugger http://127.0.0.1:4317/mcp
```

Any MCP client, over stdio (`.mcp.json`; use this checkout's absolute path):

```json
{
  "mcpServers": {
    "smithers-debugger": {
      "command": "node",
      "args": ["<checkout>/apps/debugger/bin/smithers-debugger.mjs", "--mcp", "--ui"]
    }
  }
}
```

A stdio process joins the debugger already serving the port, so its runs show
in the same UI. With none serving, it hosts the engine and the UI itself.

Incur's own registration and skill commands work as they do for any Incur
program:

```sh
node apps/debugger/bin/smithers-debugger.mjs mcp add --command "node <checkout>/apps/debugger/bin/smithers-debugger.mjs --mcp"
node apps/debugger/bin/smithers-debugger.mjs skills add     # writes .agents/skills/smithers-debugger-*/SKILL.md
node apps/debugger/bin/smithers-debugger.mjs --llms         # the command manifest
```

MCP lists Incur's four discovery tools (`search_tools`, `get_tool_details`,
`call_read_tool`, `call_write_tool`). Every command is called through
`call_write_tool` with `{ "name": "script_save", "arguments": { ... } }`.

## Commands

| Command | Does |
| --- | --- |
| `script guide` | The authoring rules and a complete example. An agent reads this first. |
| `script save --id --source [--note]` | Checks and compiles; a changed text that compiles is a new revision, otherwise diagnostics with line numbers. |
| `script open --id [--revision]` | Source and revision history. |
| `script list` | Scripts, latest revision, run counts. |
| `script run --id [--revision] [--input '<json>'] [--wait true]` | Starts a durable run and returns its ID and current status. See `--wait` below. |
| `run list [--script] [--limit]` | Runs started here, newest first. |
| `run show --run` | Stack, steps with source lines, attempts, result, failure, journal. A step's `childRunId` opens the child. |
| `run cancel --run` | Asks the engine to cancel. |
| `run retry --run --step` | Runs a settled root run again from a step, as a new run. |
| `script skill save --name --description --instructions --script [--revision]` | Saves or revises a `SKILL.md` backed by a script. |
| `script skill list`, `script skill open --name [--revision]`, `script skill run --name [--input] [--wait true]`, `script skill remove --name` | The rest of a skill's life. `skills` alone is Incur's own command. |
| `ui set --enabled` | The UI switch. |
| `doctor` | URL, engine, counts, what scripts may reach. No secret. |

By default, `script run` and `script skill run` return after starting the run.
With `--wait true`, they poll for up to 120 seconds. If the run is still
pending or running, check it with `run show --run <runId>`. Starting the
script again creates a new run.

## The UI

```
┌ Scripts ──┬ release › release/build   completed ─── ↑ Out ↓ Into ↻ Rerun ┬ Stack ─────────────┐
│ audit  r1 │ 24 export const Build = Flow.make("release/build", {         │ ● release/build :48│
│ release r2│ 30 ●    Compile.call({ target }),                            │ ● release       :41│
├ Runs ─────┤ 31 ●▌   (bundle) => Test.call({ bundle })                    ├ Steps ─────────────┤
│ ● release │ 58  ▏ Test.toLayer(effect ({ bundle }) => {                  │ ● release/compile  │
│ ● audit   │                                                              │ ● release/test  ×2 │
└───────────┴──────────────────────────────────────────────────────────────┴ Step · Run · Journal┘
```

| Key | Does |
| --- | --- |
| `j` `k`, `↓` `↑` | Select a step; its call line is centered. |
| `i`, `l`, `→` | Step into the selected step's child run. |
| `o`, `h`, `←`, `Esc` | Step out to the caller, on the line that made the call. |
| `[` `]` | Previous and next run. |
| `r` | Run the script again with the same input. |

`Enter` and `Space` stay with the focused button.

"Into" and "out" move the view between a run and the child run it started. The
engine has no breakpoints, so nothing pauses or single-steps a run.

## What a script is

One VibeLang module whose default export is `Flow.make("<id>", ...)`. Its body
is a plan of actions and child flows; the module also exports each child flow
and a `layer` with one handler per action. `examples/release.vibe` nests two
child flows and retries a flaky action; `examples/audit.vibe` fails.

Each save that compiles writes `scripts/<id>/r<n>/flow.vibe`. A run records the
revision it ran, and the debugger always shows that revision's text.

## What a script can reach

A script is code in the debugger's process. Treat saving a script like letting
its author run a shell command.

| Layer | What it does |
| --- | --- |
| Source check (`src/core/Source.ts`) | Refuses imports outside `@smthrs/flow`, `@smthrs/plan`, `effect`; the forms that reach the process (`process.`, `console.`, `globalThis`, `eval`, `Function`, `constructor`, dynamic import, `any`, `@ts-ignore`, unicode escapes); a renamed `Flow` or `Action`; a tag outside `<id>/`. It reads text, so a key built at run time still gets past it. |
| VibeLang compiler | Refuses Node modules and globals in a `.vibe` file, and type errors. |
| Load check (`src/core/Engine.ts`) | Refuses a module whose real flow tags are outside `<id>/`, so one script cannot replace another's flows. Commands never run on the engine, so no script can replace one. |
| Host capability guard | `NodeRuntime.layerHost` with no rules: the host's `FileSystem`, process and HTTP services refuse a handler. It does not stop code that never asks them. |
| Loopback listener | Binds `127.0.0.1`, refuses a foreign `Host` or `Origin`, and runs a command only for a JSON `POST`, so no page on another site can save or run a script. |

None of this is a sandbox. Scripts from an agent you do not trust need
`SandboxedFlow` from `@smthrs/platform-node`, which this proof of concept does
not wire.

## Decisions

- **Frames are the engine's records.** `run show` is built from
  `RunInspection.inspect` (`@smthrs/engine-store`): runs, child runs, steps,
  attempts and the journal. Nothing is traced by this app.
- **Lines come from the saved source.** A plan node carries no source position,
  so `Source.outline` finds each `X.call(` and `X.child(` in the flow's body and
  matches it to the step by tag and order.
- **In-flight attempts come from the journal.** `RunInspection` lists an attempt
  once it finishes; until then the attempts the journal started and has not
  finished, matched by step key and attempt number, mark the earliest scheduled
  steps as running.
- **Commands dispatch directly.** Each command is a declared flow of one action
  in `flows/`, projected by `Incur.createCli`. The host answers the action from
  `Core` without a durable run of the command itself; only script runs are
  durable. A caller that loses a `script run` answer and sends it again starts a
  second run. This departs from "every action is a durable flow step" (DUR-1)
  and is the first thing to change when this moves into the core.
- **One body per tag.** A newer revision replaces an older one in the engine
  only when the older has no run in flight; otherwise `script run` answers
  `revision_busy`.
- **The UI is written in TypeScript.** The repository's only `@effect/ui` code
  (`apps/sh/src/ui`) is TypeScript, and no VibeLang example of it exists here or
  in the VibeLang repository.

Library catalog entries used (`docs/libraries.md`): `@smthrs/fs` (flows as
commands for a shell, HTTP and MCP), `@smthrs/flow` and `@smthrs/plan` (durable
flows), `@smthrs/platform-node` (run flows in a Node program),
`@smthrs/engine-store` (`RunInspection`), `@smthrs/ui-styleguide` (theme
tokens). `@effect/ui` is the view, as in `apps/sh`. The `vibelang` compiler
checks each saved script.

## Known gaps

- `run show` reads the first 500 journal events of a run.
- `run cancel` and `run retry` work for runs whose revision this process has
  registered; a retry registers it first.
- MCP tool discovery is Incur's progressive mode because `Incur.createCli`
  takes no Incur options.

## Test

```sh
cd apps/debugger
pnpm check
pnpm test
```

`test/Debugger.e2e.test.ts` spawns the debugger and drives it with the official
MCP client over HTTP and stdio and with Chromium on the served UI, including a
`SIGKILL` and restart.
