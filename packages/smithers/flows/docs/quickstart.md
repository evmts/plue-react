---
title: "Quickstart"
description: "Hands-on SDK tutorial: build a durable TypeScript flow on local SQLite, enforce a capability rule, and prove journal replay by editing a file between runs."
sidebar:
  order: 2
---

In five minutes you write a single TypeScript file, run it directly on Node
(zero build step), watch it read a file through a capability-guarded step into
SQLite, and **edit the file on disk and rerun** to prove the second run answers
from the journal.

```text
+---------------------------------------------------------------+
| 1. Declaration (pure data)  Action.make + Flow.make           |
+---------------------------------------------------------------+
| 2. Implementation (Effect)  ReadNote.toLayer + Interpreter    |
+---------------------------------------------------------------+
| 3. Permission rule          allow fs:read on workspace/**     |
+---------------------------------------------------------------+
| 4. Durable host             NodeRuntime.layerHost (SQLite)    |
+---------------------------------------------------------------+
         |                                      |
   Run 1 (executionId: "quickstart-1")    Run 2 (same executionId)
   Reads workspace/note.txt -> records    Hits journal -> skips read
```

## 1. Create the project

Require **Node.js 22.19.0 or later** (Node strips TypeScript annotations
natively, so no compiler or loader flag is needed). Jujutsu is not required for
this walkthrough; see [Installation](./installation.md#requirements) when adding
compensable steps or time-travel forks.

```bash
mkdir flows-quickstart && cd flows-quickstart
npm init -y && npm pkg set type=module
npm install @smthrs/platform-node@1.0.0-rc.23 @smthrs/flows@1.0.0-rc.23 effect@4.1.1
mkdir -p workspace && echo "the note" > workspace/note.txt
```

Why these three packages?

- `@smthrs/flows`: the platform-independent engine and authoring APIs (imports
  no `node:*` code).
- `@smthrs/platform-node`: the Node host (`NodeRuntime`) and SQLite driver.
- `effect`: imported directly by your code. Smithers 1.0 declares peer
  `effect@4.1.1` in this release candidate.

> **Using pnpm 11?** Replace `npm install` with
> `pnpm add @smthrs/platform-node@1.0.0-rc.23 @smthrs/flows@1.0.0-rc.23 effect@4.1.1`
> (pnpm 11 holds dist-tags behind a 24-hour maturity window) and run
> `pnpm approve-builds esbuild`. See [Installation](./installation.md).

## 2. Declare the action and flow (pure data)

An **action** is one recorded operation described by its name, schemas, and
`implementationVersion`. A **flow** wires actions into a step graph compiled
before anything executes.

Start `quickstart.ts`:

```ts
import { Action, Capability, Flow, Interpreter } from "@smthrs/flows"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { resolve } from "node:path"

const workspaceRoot = resolve("workspace")

/** One recorded step: pure contract, no implementation yet. */
export const ReadNote = Action.make("quickstart/ReadNote", {
  payload: { path: Schema.String },
  success: Schema.String,
  implementationVersion: "v1"
})

/** The flow: compiles a graph of one action before anything runs. */
export const ReadNoteFlow = Flow.make("quickstart/ReadNoteFlow", {
  payload: { path: Schema.String },
  success: Schema.String,
  body: (payload) => ReadNote.call(payload)
})
```

## 3. Attach the implementation as an Effect layer

Separating declaration from implementation lets the engine plan, inspect, and
cache steps without running user code. Inside the layer, ask for Effect's
`FileSystem` service so the host's capability kernel mediates every read, and
attest the matching `implementationVersion`:

```ts
const implementation = ReadNote.toLayer(
  ({ path }) =>
    Effect.gen(function*() {
      const files = yield* FileSystem.FileSystem
      return yield* Effect.orDie(files.readFileString(`${workspaceRoot}/${path}`))
    }),
  { implementationVersion: "v1" }
)

/** Register implementations first, then the flow interpreter. */
const flows = Interpreter.layer(ReadNoteFlow).pipe(
  Layer.provideMerge(implementation),
  Layer.provideMerge(Action.layerImplementations)
)
```

## 4. Grant the exact capability required

An unattended host defaults to **deny all**: any capability without an explicit
allow rule is refused rather than prompted. Grant `fs:read` strictly under
`workspaceRoot`:

```ts
const allowWorkspaceReads = new Capability.Permission.Rule({
  effect: "allow",
  pattern: new Capability.Capability.CapabilityPattern({
    action: "fs:read",
    resource: `${workspaceRoot}/**`
  })
})
```

> **What does the kernel guard, and what does it not?**
> Capability rules guard the injected Effect services (`FileSystem`,
> `ChildProcessSpawner`, `HttpClient`, `Jj`). They are **not** an OS sandbox:
> code that bypasses Effect to call `node:fs` or global `fetch` escapes the
> grant store. To isolate untrusted code, execute it as a containerized child
> flow via `SandboxedFlow`; see
> [Run a child flow in a sandbox](./guides/run-a-child-flow-in-a-sandbox.md).

## 5. Stand up the host and run

`NodeRuntime.layerHost` wires the durable runtime in one call: creates
`.flows/`, runs SQLite migrations, installs the capability kernel, sets up the
artifact store and liveness probe, attaches `SIGINT`/`SIGTERM` shutdown hooks,
and registers your flows last (so no persisted run resumes before its flow is
loaded).

Append this to `quickstart.ts`:

```ts
import { NodeRuntime } from "@smthrs/platform-node"

const host = NodeRuntime.layerHost(
  {
    filename: `${workspaceRoot}/.flows/engine.db`,
    workspaceRoot,
    owner: { hostId: "quickstart" },
    rules: [allowWorkspaceReads]
  },
  flows
)

export const main = ReadNoteFlow.execute(
  { path: "note.txt" },
  { executionId: "quickstart-1" }
).pipe(
  Effect.provide(host),
  Effect.provideService(References.MinimumLogLevel, "Warning"),
  Effect.scoped
)

console.log(await Effect.runPromise(main))
```

Run it directly with Node:

```bash
node quickstart.ts
```

```text
the note
```

`References.MinimumLogLevel` set to `"Warning"` hides Effect's default `INFO`
lifecycle logs (`flow.run.created`, `flow.run.claimed`) so terminal output shows
only the flow result. Remove that line to see the full trace.

## 6. Two experiments to prove durability

### Experiment A: Mutate the file and rerun

Overwrite `workspace/note.txt` with different text, then run `node quickstart.ts`
again with the **same** `executionId` (`quickstart-1`):

```bash
echo "changed on disk" > workspace/note.txt
node quickstart.ts
```

It still prints `the note`. The action never ran a second time: `executionId`
identifies one durable execution, and a completed execution replays from the
SQLite journal. Change `executionId` to `"quickstart-2"` to read
`"changed on disk"`.

### Experiment B: Drop the permission rule

Pass `rules: []` and run under a fresh `executionId` (such as `"quickstart-3"`).
Because the implementation wrapped `readFileString` in `Effect.orDie`, the
kernel refuses the read and halts with:

```console
Error [PlatformError]: PermissionDenied: FileSystem.read (<path>): permission_required: fs:read:<path> (tier sealed, request permission-1)
```

A failed execution is recorded too. After restoring `allowWorkspaceReads`, use a
new `executionId` (or delete `workspace/.flows`) to run cleanly. If an action
should treat a denial as a normal return value rather than a defect, catch the
error inside `toLayer` instead of calling `Effect.orDie`.

> **There are no dumb questions**
>
> **Q: What happens if I press `Ctrl-C` or `kill -9` halfway through a long flow?**
> A: On `Ctrl-C` (`SIGINT`/`SIGTERM`), `layerHost` closes its scope cleanly, marks
> the run `released`, prints `Error: All fibers interrupted without error`, and
> exits `1`; the next launch reclaims and resumes it immediately. On `kill -9`,
> the next launch on the same machine inspects the process table, sees the dead
> PID behind the lease, and reclaims it immediately (a run held by another
> `hostId` waits and logs why).
>
> **Q: What if I edit the flow code before resuming an incomplete execution?**
> A: Resuming an existing execution with a modified plan refuses with
> `plan_changed`; start a new `executionId` for the new plan. Wrap callbacks with
> [`Node.capture`](../core/docs/concepts/identity.md) to give closed-over values
> stable identities across restarts, and read
> [Change a flow and keep the work](./guides/change-a-flow-and-keep-the-work.md)
> to reuse completed steps across edits.

## VibeLang version

The same flow written in VibeLang (`examples/quickstart.vibe`):

```vibe
import { Action, Capability, Flow, Interpreter } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"

/** One recorded step: read a file through the host the engine guards. */
export const ReadNote = Action.make("quickstart/ReadNote", {
  payload: { path: Schema.String },
  success: Schema.String,
  implementationVersion: "v1"
})

/** The flow: a graph of one action, planned before any of it runs. */
export const ReadNoteFlow = Flow.make("quickstart/ReadNoteFlow", {
  payload: { path: Schema.String },
  success: Schema.String,
  body: (payload) => ReadNote.call(payload)
})

/** The registration phase: the implementation, then the flow's interpreter. */
const flows = (workspaceRoot: string) =>
  Interpreter.layer(ReadNoteFlow)
    |> Layer.provideMerge(%, ReadNote.toLayer(effect ({ path }) => {
      // Under `layerHost`, FileSystem is the kernel's guarded host surface, not raw Node.
      const files = try FileSystem.FileSystem
      return try orDie(files.readFileString(`${workspaceRoot}/${path}`))
    }, { implementationVersion: "v1" }))
    |> Layer.provideMerge(%, Action.layerImplementations)

/** The one capability the body needs: `fs:read` under the workspace, and nothing else. */
const allowWorkspaceReads = (workspaceRoot: string) =>
  new Capability.Permission.Rule({
    effect: "allow",
    pattern: new Capability.Capability.CapabilityPattern({ action: "fs:read", resource: `${workspaceRoot}/**` })
  })

/** Stands the durable host up over `<workspaceRoot>/.flows/engine.db` and runs one execution. */
export effect function main(workspaceRoot: string, executionId: string) {
  const host = NodeRuntime.layerHost(
    {
      filename: `${workspaceRoot}/.flows/engine.db`,
      workspaceRoot,
      owner: { hostId: "quickstart" },
      rules: [allowWorkspaceReads(workspaceRoot)]
    },
    flows(workspaceRoot)
  )
  return try scoped(Effect.provide(ReadNoteFlow.execute({ path: "note.txt" }, { executionId }), host))
}
```

## Next steps

- Understand the plan, step keys, and safe cache reuse: [How Smithers Flows works](./concepts/how-it-works.md).
- Edit a flow and rerun only the changed steps: [Change a flow and keep the work](./guides/change-a-flow-and-keep-the-work.md).
- Pick the right Node runtime entry point and graceful shutdown policy: [Stand up a durable Node runtime](./guides/stand-up-a-node-runtime.md) and [Shut a host down](./guides/shut-a-host-down.md).
- Inspect plans, diff plans, and time-travel: [Inspect the plan](../flow/docs/guides/inspect-the-plan.md), [Diff two plans](../plan/docs/guides/diff-two-plans.md), [Rewind a run](../time-travel/docs/guides/rewind-a-run.md).
- Isolate untrusted step code: [Run a child flow in a sandbox](./guides/run-a-child-flow-in-a-sandbox.md).
- Look up every runtime refusal: [Troubleshooting](./troubleshooting.md).
