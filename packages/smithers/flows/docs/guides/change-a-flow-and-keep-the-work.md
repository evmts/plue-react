---
title: "Change a flow and keep the work"
description: "Build a three-step flow with a real node --test check, print its plan before anything runs, then add a step, edit a step, break the test, and see which steps run each time."
sidebar:
  order: 0
---

A flow you already ran keeps its finished steps. Add a step and only the new
step runs. Edit a step or a file it reads and it runs again, along with any
later step whose input changes as a result. This guide builds a three-step flow
that runs a real `node --test` check, prints its plan without running anything,
then changes the flow and test file five ways.

Reuse across runs is opt-in, per step. A step that opts in declares an input
key, the files it reads and writes, an `implementationVersion`, and a
program-level cache environment. [When a result is reused](#when-a-result-is-reused)
lists the exact rules.

## Prerequisites

Require **Node.js 22.19.0 or later** (Node strips TypeScript annotations
natively, so no compiler or loader is needed); see
[Installation](../installation.md) for platform notes.

Create a project and a small test file under `workspace/`:

```bash
mkdir fix && cd fix
npm init -y && npm pkg set type=module
npm install @smthrs/platform-node@1.0.0-rc.29 @smthrs/flows@1.0.0-rc.29 effect@4.1.1
mkdir -p workspace
cat <<'EOF' > workspace/math.test.mjs
import assert from "node:assert/strict"
import test from "node:test"

test("adds two numbers", () => {
  assert.equal(1 + 1, 2)
})
EOF
```

## Write the flow

Create `fix.ts`. It declares three steps: `fix/MakePlan` plans a fix,
`fix/RunTests` runs `node --test` on `workspace/math.test.mjs`, and
`fix/WriteReport` summarizes the result. The flow calls the first two; you
append the third later. Each step prints a line only when its code actually
executes.

```ts
import { Action, Flow, Graph, Interpreter, Plan } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workspaceRoot = resolve("workspace")
const digestOf = (file: string) => createHash("sha256").update(readFileSync(resolve(workspaceRoot, file))).digest("hex")

// A reusable step declares an input key, a file boundary, and an implementationVersion.
const noFiles = { readSet: [], writeSet: [], boundaryMode: "hard" } as const

const MakePlan = Action.make("fix/MakePlan", {
  payload: { issue: Schema.String },
  success: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: noFiles,
  implementationVersion: "v1"
})

const RunTests = Action.make("fix/RunTests", {
  payload: { plan: Schema.String, testFile: Schema.String, reporter: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: ({ testFile }) => ({
    readSet: [{ path: testFile, digest: digestOf(testFile) }],
    writeSet: [],
    boundaryMode: "hard"
  }),
  implementationVersion: "v1"
})

const WriteReport = Action.make("fix/WriteReport", {
  payload: { result: Schema.String },
  success: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: noFiles,
  implementationVersion: "v1"
})

// `then` passes one step's result to the next step.
const then = Plan.Node.bindPlanned

const Fix = Flow.make("fix/Fix", {
  payload: { issue: Schema.String },
  success: Schema.String,
  body: (input) =>
    MakePlan.call(input).pipe(
      then((plan) => RunTests.call({ plan, testFile: "math.test.mjs", reporter: "spec" }))
    )
})

const input = { issue: process.env.ISSUE ?? "#42" }

// The plan: every step the flow will run, built without running any of them.
const planned = Graph.nodes(Graph.build(Fix, input)).flatMap((node) =>
  node.ast._tag === "ActionCall" ? [node.ast.action] : []
)

if (process.argv.includes("--plan")) {
  for (const step of planned) console.log(`will run  ${step}`)
  console.log(`${planned.length} steps planned. Nothing has run.`)
  process.exit(0)
}

let ran = 0
const record = (step: string) => {
  ran++
  console.log(`ran       ${step}`)
}

const flows = Interpreter.layer(Fix).pipe(
  Layer.provideMerge(
    MakePlan.toLayer(
      ({ issue }) =>
        Effect.sync(() => {
          record("fix/MakePlan")
          return `plan for ${issue}`
        }),
      { implementationVersion: "v1" }
    )
  ),
  Layer.provideMerge(
    RunTests.toLayer(
      ({ plan, testFile, reporter }) =>
        Effect.suspend(() => {
          record("fix/RunTests")
          const run = spawnSync(
            process.execPath,
            ["--test", `--test-reporter=${reporter}`, resolve(workspaceRoot, testFile)],
            { encoding: "utf8" }
          )
          if (run.status !== 0) {
            const output = `${run.stdout}${run.stderr}`.trim()
            return Effect.fail(`node --test ${testFile} failed (exit ${run.status}):\n${output}`)
          }
          return Effect.succeed(`${testFile} passed (${reporter}): ${plan}`)
        }),
      { implementationVersion: "v1" }
    )
  ),
  Layer.provideMerge(
    WriteReport.toLayer(
      ({ result }) =>
        Effect.sync(() => {
          record("fix/WriteReport")
          return `report: ${result}`
        }),
      { implementationVersion: "v1" }
    )
  ),
  Layer.provideMerge(Action.layerImplementations),
  // The environment every result depends on. Change an entry and every step runs again.
  Layer.provideMerge(Action.layerCacheEnvironment({ layers: ["node@26", "fix@1"], capabilities: {} }))
)

const host = NodeRuntime.layerHost(
  { filename: `${workspaceRoot}/.flows/engine.db`, workspaceRoot, owner: { hostId: "fix" } },
  flows
)

const result = await Effect.runPromise(
  Fix.execute(input).pipe(
    Effect.provide(host),
    Effect.provideService(References.MinimumLogLevel, "Warning"),
    Effect.scoped
  )
)
console.log(`result    ${result}`)
console.log(`${ran} of ${planned.length} steps ran`)
```

Four declarations make a step's result reusable by a later run:

- **`idempotencyKey`** turns the step's input into its key. A later run that
  gives the step the same input finds the same key. A string key belongs to the
  step that declares it, so two steps given the same input never share a result.
- **`fileBoundary`** lists the files the step reads (`readSet`) and writes
  (`writeSet`). `MakePlan` and `WriteReport` touch no files. `RunTests` declares
  the SHA-256 digest of `math.test.mjs`, and the host re-measures that file on
  disk before serving a cache hit. With `boundaryMode: "hard"`, an undeclared
  mutation or mismatched read refuses reuse.
- **`implementationVersion`** names the version of the step's code on both
  `Action.make` and `toLayer`. The interpreter refuses any sealed action with an
  `idempotencyKey` that omits `implementationVersion`
  (`@smthrs/flow/InterpreterError`, code `missing_implementation_version`).
- **`Action.layerCacheEnvironment`**, once for the whole program, names
  everything outside the steps that can change a result: here the Node major
  version and a version for the program itself, `fix@1`. `capabilities` lists
  the permissions the program grants, and this one grants none.

Leave any of the four out and the step runs on every run (or fails closed at
registration when `idempotencyKey` is set without `implementationVersion`). That
is the safe default: a result is reused only when the program states what it
depends on. `Action.withCache` is not needed here because it only narrows how
far a result may travel or how long it stays usable.

`NodeRuntime.layerHost` emits Effect `INFO` logs (`engine-store.registration.recovered`,
`flow.run.created`, `flow.run.claimed`) at Effect's default log level. Passing
`Effect.provideService(References.MinimumLogLevel, "Warning")` keeps terminal
output focused on the flow's own lines; remove that line whenever you want the
full lifecycle trace.

The function you pass to `then` runs once while the plan is built, before any
step runs. Its argument, `plan`, stands for `MakePlan`'s future result, so pass
it into the next step's input rather than reading it.

## See the plan before anything runs

`Graph.build(Fix, input)` builds the flow's plan from the declarations alone,
and `Graph.nodes` lists what it holds. The `ActionCall` nodes are the steps, in
the order they run. With `--plan`, the program prints them and exits before
opening the database:

```bash
node fix.ts --plan
```

```text
will run  fix/MakePlan
will run  fix/RunTests
2 steps planned. Nothing has run.
```

No step ran and nothing was written: `workspace/.flows/` does not exist yet. The
same list supplies the total in each run's `N of M steps ran` line.
[Inspect the plan a body builds](../../flow/docs/guides/inspect-the-plan.md)
reads the rest of the graph: every node, its dependencies, and the edges between
them. [Diff two plans](../../plan/docs/guides/diff-two-plans.md) compiles two
versions of a flow and compares them.

## Run it

```bash
node fix.ts
```

```text
ran       fix/MakePlan
ran       fix/RunTests
result    math.test.mjs passed (spec): plan for #42
2 of 2 steps ran
```

Run it again, unchanged:

```bash
node fix.ts
```

```text
result    math.test.mjs passed (spec): plan for #42
0 of 2 steps ran
```

Each `node fix.ts` is a new run because `Fix.execute(input)` names no
`executionId`. The second run verified `math.test.mjs`'s digest on disk, found
both steps' keys already recorded, and returned their results without running
either step.

## Add a step

Append `WriteReport` to the end of `Fix`:

```ts
const Fix = Flow.make("fix/Fix", {
  payload: { issue: Schema.String },
  success: Schema.String,
  body: (input) =>
    MakePlan.call(input).pipe(
      then((plan) => RunTests.call({ plan, testFile: "math.test.mjs", reporter: "spec" })),
      then((result) => WriteReport.call({ result }))
    )
})
```

The plan now has three steps:

```bash
node fix.ts --plan
```

```text
will run  fix/MakePlan
will run  fix/RunTests
will run  fix/WriteReport
3 steps planned. Nothing has run.
```

Run it. Only the new step runs:

```bash
node fix.ts
```

```text
ran       fix/WriteReport
result    report: math.test.mjs passed (spec): plan for #42
1 of 3 steps ran
```

`MakePlan` and `RunTests` got the same inputs and file digest as before, so the
run reused their results, and `WriteReport` received `RunTests`'s recorded
result as its input.

## Edit a step in the middle

Change `reporter` from `"spec"` to `"tap"` in `Fix`:

```ts
const Fix = Flow.make("fix/Fix", {
  payload: { issue: Schema.String },
  success: Schema.String,
  body: (input) =>
    MakePlan.call(input).pipe(
      then((plan) => RunTests.call({ plan, testFile: "math.test.mjs", reporter: "tap" })),
      then((result) => WriteReport.call({ result }))
    )
})
```

Run it:

```bash
node fix.ts
```

```text
ran       fix/RunTests
ran       fix/WriteReport
result    report: math.test.mjs passed (tap): plan for #42
2 of 3 steps ran
```

`MakePlan` was reused because its input did not change. `RunTests` ran because
its input changed. `WriteReport` ran because its input is `RunTests`'s result,
and that result changed. Had `RunTests` returned the same bytes as before,
`WriteReport` would have been reused too: a step runs again only when what it
reads changes.

Put anything you expect to edit, such as a prompt, a flag, or a test target, in
the step's input. An edit there reruns only the steps it reaches.

## Break the test file and watch reuse refuse

A cache you can trust must go red when a real test breaks. Edit
`workspace/math.test.mjs` so the assertion fails:

```bash
cat <<'EOF' > workspace/math.test.mjs
import assert from "node:assert/strict"
import test from "node:test"

test("adds two numbers", () => {
  assert.equal(1 + 1, 3)
})
EOF
node fix.ts
```

`MakePlan` stays reused because it does not read `math.test.mjs`. `RunTests`
misses its file boundary digest, executes `node --test`, and fails red with a
non-zero exit code before `WriteReport` runs:

```text
ran       fix/RunTests
node --test math.test.mjs failed (exit 1):
TAP version 13
# Subtest: adds two numbers
not ok 1 - adds two numbers
...
```

Restore `workspace/math.test.mjs` to `assert.equal(1 + 1, 2)` and run
`node fix.ts` again. Its SHA-256 digest matches the earlier green run, so every
step is reused (`0 of 3 steps ran`).

## Edit a step's code

The key covers a step's input and file boundary, not the JavaScript inside
`toLayer`. Change what `RunTests`'s code returns without bumping
`implementationVersion`:

```ts
RunTests.toLayer(
  ({ plan, testFile, reporter }) =>
    Effect.suspend(() => {
      record("fix/RunTests")
      const run = spawnSync(
        process.execPath,
        ["--test", `--test-reporter=${reporter}`, resolve(workspaceRoot, testFile)],
        { encoding: "utf8" }
      )
      if (run.status !== 0) {
        const output = `${run.stdout}${run.stderr}`.trim()
        return Effect.fail(`node --test ${testFile} failed (exit ${run.status}):\n${output}`)
      }
      return Effect.succeed(`${testFile} passed, 0 failed (${reporter}): ${plan}`)
    }),
  { implementationVersion: "v1" }
)
```

```text
result    report: math.test.mjs passed (tap): plan for #42
0 of 3 steps ran
```

Nothing ran, and the result is still the old string. To tell the engine the code
changed, bump `implementationVersion` in both places, the declaration and
`toLayer`:

```ts
const RunTests = Action.make("fix/RunTests", {
  payload: { plan: Schema.String, testFile: Schema.String, reporter: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: ({ testFile }) => ({
    readSet: [{ path: testFile, digest: digestOf(testFile) }],
    writeSet: [],
    boundaryMode: "hard"
  }),
  implementationVersion: "v2"
})
```

```ts
RunTests.toLayer(
  ({ plan, testFile, reporter }) =>
    Effect.suspend(() => {
      record("fix/RunTests")
      const run = spawnSync(
        process.execPath,
        ["--test", `--test-reporter=${reporter}`, resolve(workspaceRoot, testFile)],
        { encoding: "utf8" }
      )
      if (run.status !== 0) {
        const output = `${run.stdout}${run.stderr}`.trim()
        return Effect.fail(`node --test ${testFile} failed (exit ${run.status}):\n${output}`)
      }
      return Effect.succeed(`${testFile} passed, 0 failed (${reporter}): ${plan}`)
    }),
  { implementationVersion: "v2" }
)
```

```text
ran       fix/RunTests
ran       fix/WriteReport
result    report: math.test.mjs passed, 0 failed (tap): plan for #42
2 of 3 steps ran
```

If the two values differ, the program stops before any step runs:

```text
@smthrs/flow/ImplementationVersionMismatch: Action "fix/RunTests" requires its declared implementationVersion at registration.
```

## Change the input

```bash
ISSUE="#43" node fix.ts
```

```text
ran       fix/MakePlan
ran       fix/RunTests
ran       fix/WriteReport
result    report: math.test.mjs passed, 0 failed (tap): plan for #43
3 of 3 steps ran
```

The flow's input reaches `MakePlan`, so `MakePlan` ran and returned a new plan,
and each step after it read a changed input.

## When a result is reused

A step's recorded result is reused when the step declares an `idempotencyKey`, a
`fileBoundary`, and an `implementationVersion`, the program provides
`Action.layerCacheEnvironment`, the host verifies the declared `readSet` digests
on disk, and the step's key matches a recorded entry. The key is built from:

- the string `idempotencyKey` returns, which here covers the step's whole input,
  including any earlier step's result it reads;
- the step's name and its declared result schemas;
- its `fileBoundary` and `implementationVersion`;
- every entry of the cache environment.

Anything else runs. The key does not hash the code inside `toLayer`, so bump
`implementationVersion` whenever you change a step's implementation.

### Same executionId, same result

`Fix.execute(input)` starts a new run every time, and each step is looked up by
its key. Passing an `executionId` names one run instead, as the
[Quickstart](../quickstart.md) does with `"quickstart-1"`. Ask for a run that
already finished and the engine returns that run's recorded result without
reading the flow again, so a step you added or edited since then does not run.

To see it, name the run:

```ts
const result = await Effect.runPromise(
  Fix.execute(input, { executionId: "fix-1" }).pipe(
    Effect.provide(host),
    Effect.provideService(References.MinimumLogLevel, "Warning"),
    Effect.scoped
  )
)
```

Run it, then change `reporter` to `"dot"` and run it again. Both runs print the
same output:

```text
result    report: math.test.mjs passed, 0 failed (tap): plan for #42
0 of 3 steps ran
```

The first run of `fix-1` was a new run that reused every step by key. The second
asked for `fix-1`, which had finished, so it returned the recorded result and
ignored the edit. Remove `executionId` and the edit runs:

```text
ran       fix/RunTests
ran       fix/WriteReport
result    report: math.test.mjs passed, 0 failed (dot): plan for #42
2 of 3 steps ran
```

An `executionId` that already finished cannot take a different input either.
`ISSUE="#43" node fix.ts` under `fix-1` stops with:

```text
@smthrs/engine/ExecutionIdentityConflict: execution fix-1 was started with a different input; choose a new executionId to run this input
```

Name an `executionId` when you want one run's recorded result back. After you
change the flow, leave it out or choose a new one.

### Retain a key across compatible schema changes

An additive result-schema migration can retain an existing action's cache
identity by passing `Context.make(Action.CacheDeclaration, { success: priorSuccess, error: priorError })`
in its `annotations`. Use this only when the current decoders accept every prior
result with the same meaning, such as adding an optional receipt field. The
current schemas still encode and decode results; the annotation retains only the
declaration's contribution to the key. Without the annotation, changing either
schema is a cache miss. Keep the original declaration in the annotation across
later compatible extensions.

## Next steps

- [Quickstart](../quickstart.md): one flow end to end, including the permission
  its step needs to read a file.
- [Stand up a durable Node runtime](./stand-up-a-node-runtime.md): what
  `NodeRuntime.layerHost` builds, and the other entry points.
- [Diff two plans](../../plan/docs/guides/diff-two-plans.md): compare the plans
  of two versions of a flow before running either.
- [API reference](../api.md): every export of `@smthrs/flows`.
