/**
 * Measures how long a sandbox machine is held while a run waits for approval.
 *
 * Real: AgentSession's machine ownership, the SQL-backed engine's park and
 * resume, the DirectorySandbox provider, its files and its commands.
 * Scripted: the agent's work (no model is called), its active time, and how
 * long the approver takes. Every record therefore says `provenance: "scripted"`.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { ControlRuntime } from "@smthrs/control/ControlRuntime"
import * as EngineStore from "@smthrs/engine-store/EngineStore"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import { Action, DurableDeferred, FlowRuntime } from "@smthrs/flow"
import * as AgentEvent from "@smthrs/harness/AgentEvent"
import * as Cell from "@smthrs/harness/Cell"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Jj from "@smthrs/kernel/Jj"
import * as Model from "@smthrs/model/Model"
import { NotificationQueue } from "@smthrs/notifications"
import * as Descriptor from "@smthrs/registry/Descriptor"
import * as Registry from "@smthrs/registry/Registry"
import { Effect, Exit, FileSystem, Layer, Option, Schedule, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import * as Agent from "checkout:packages/smithers/agent/src/Agent.ts"
import * as AgentSession from "checkout:packages/smithers/agent/src/AgentSession.ts"
import * as Seat from "checkout:packages/smithers/agent/src/Seat.ts"
import * as SeatResolver from "checkout:packages/smithers/agent/src/SeatResolver.ts"
import * as Safety from "checkout:packages/smithers/agent/test/Safety.ts"
import * as DirectorySandbox from "checkout:packages/smithers/flows/sandbox/src/DirectorySandbox/index.ts"
import { platform } from "checkout:packages/smithers/flows/sandbox/test/helpers/containedPlatform.ts"

/** Fixed before the first run: 5 waits x 3 tree sizes x 2 repeats = 30 runs. */
const WAITS_MS = [500, 1_000, 2_000, 4_000, 8_000]
const FILES = [20, 200, 2_000]
const REPEATS = 2
/** Active time on each side of the approval, standing in for model and tool work. */
const ACTIVE_SECONDS = 1
/** Runs at once, below the 4 cores the study used. */
const CONCURRENCY = 3

const out = process.env.STUDY_OUT!
const scratch = realpathSync(mkdtempSync(join(process.env.STUDY_SCRATCH!, "idle-study-")))
const flowId = "agents/study"

const descriptor = new Descriptor.FlowDescriptor({
  name: flowId,
  description: "Works, waits for approval, works again.",
  body: new Descriptor.BodyRefMarkdown({
    path: "/flows/agents/study/flow.md",
    baseDirectory: "/flows/agents/study",
    contentDigest: "a".repeat(64)
  }),
  input: new Descriptor.SchemaRefNone(),
  output: new Descriptor.SchemaRefNone(),
  model: Option.some("anthropic:test-model"),
  flows: [],
  capabilities: [],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  placement: Option.none(),
  sandbox: { provider: "directory" },
  modelInvocable: false,
  path: "/flows/agents/study",
  frontmatter: {},
  provenance: new Descriptor.Provenance({ source: "test", root: "/flows" })
})

/** Path -> type, mode and content of everything under `root`. */
const manifest = (root: string) => {
  const entries = new Map<string, string>()
  const walk = (relative: string) => {
    for (const name of readdirSync(join(root, relative))) {
      const path = join(relative, name)
      const stat = lstatSync(join(root, path))
      const content = stat.isSymbolicLink()
        ? readlinkSync(join(root, path))
        : stat.isFile()
        ? createHash("sha256").update(readFileSync(join(root, path))).digest("hex")
        : ""
      entries.set(path, `${stat.mode} ${content}`)
      if (stat.isDirectory()) walk(path)
    }
  }
  walk("")
  return entries
}

const study = (index: number, waitMs: number, files: number) => {
  const runId = `study-${String(index).padStart(2, "0")}`
  const planId = `plan-${runId}`
  const at: Record<string, number> = {}
  const mark = (name: string) => (at[name] = Math.round((performance.timeOrigin + performance.now()) * 1000) / 1000)
  const approval = DurableDeferred.make("study-approval")
  const ledger = join(scratch, `${runId}.ledger`)
  writeFileSync(ledger, "")
  let bodies = 0
  let machine: any
  let acquisitions = 0

  return Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner
    const provider = DirectorySandbox.make({ fs, spawner, root: join(scratch, "machines") })
    const sh = (session: any, command: string) =>
      Effect.scoped(Effect.gen(function*() {
        const process = yield* session.spawn(command, {})
        const code = yield* process.exitCode
        if (code !== 0) return yield* Effect.die(new Error(`exit ${code}: ${command}`))
      }))

    const envelope = { capabilities: [], flows: [], budget: {} }
    const plan = {
      card: {
        planId,
        flowId,
        digest: "plan-digest",
        executionDigest: Descriptor.executionDigest(descriptor),
        inputSummary: "{}",
        envelope,
        deployClass: false,
        nodes: [],
        approval: {
          target: { _tag: "Plan", planId, digest: "plan-digest", envelope },
          scope: "run",
          idempotencyKey: `approve:${planId}`
        }
      },
      decodedInput: {},
      decision: "approved"
    } as const
    let row: any = { runId, flowId, status: "running", planId, createdAt: 1, updatedAt: 1 }
    const setRow = (status: string) => Effect.sync(() => (row = { ...row, status }))
    const control = {
      pendingSignals: Effect.succeed([]),
      pageRunIds: () => Effect.succeed({ ids: [], through: 0 }),
      deliveredSignals: () => Effect.succeed([]),
      getRun: () => Effect.sync(() => row),
      recordedCode: () => Effect.succeed({}),
      getPlan: () => Effect.succeed(plan),
      registerFiber: () => Effect.void,
      pendingResumes: Effect.succeed([]),
      claimFence: () => Effect.succeed("fence-1"),
      resume: () => setRow("running"),
      writeStatus: (_run: string, _fence: string, status: string) => setRow(status)
    } as unknown as ControlRuntime["Service"]

    const agentRun = () =>
      Stream.unwrap(Effect.gen(function*() {
        // The engine re-enters the body on resume; only the first entry works before the wait.
        if (++bodies === 1) {
          yield* sh(machine, `mkdir -p src && head -c ${files * 4096} /dev/urandom | split -b 4096 -a 4 - src/f`)
          yield* sh(machine, `: > empty; echo run > 'a tool'; chmod 755 'a tool'; ln -s src/faaaa link; mkdir -p none`)
          yield* sh(machine, `sleep ${ACTIVE_SECONDS}`)
        }
        yield* DurableDeferred.await(approval)
        yield* sh(machine, `test -f src/faaaa && sleep ${ACTIVE_SECONDS} && echo applied >> '${ledger}'`)
        return Stream.make(
          new AgentEvent.TransitionApplied({
            eventType: "flows.harness.transition-applied.v1",
            transition: new Cell.Complete({ output: "done" })
          })
        )
      }).pipe(Effect.orDie))

    const engine = EngineStore.layer({
      owner: { hostId: runId },
      journalSource: runId,
      isAlive: () => Effect.succeed(false)
    }).pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(StepBoundary.layerTest()),
      Layer.provideMerge(TestStores.layerAt(":memory:")),
      Layer.provideMerge(Layer.merge(
        NodeCrypto.layer,
        Layer.succeed(Jj.Jj)(Jj.make({
          snapshot: () => Effect.succeed({ commitId: "study" as never, changeId: "study" as never }),
          restore: () => Effect.void,
          diff: () => Effect.succeed(""),
          workspaceAdd: () => Effect.void,
          workspaceForget: () => Effect.void,
          status: () => Effect.succeed("")
        }))
      ))
    )

    let checkpointMs = 0
    let restoreMs = 0
    let filesLost = 0
    yield* Effect.scoped(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const pollUntil = (tag: string) =>
          runtime.poll(AgentSession.agentFlow, runId).pipe(
            Effect.catchTag("@smthrs/flow/FlowExecutionNotFound", () => Effect.succeed(Option.none())),
            Effect.repeat({
              until: (value: any) => Option.isSome(value) && (value.value as any)._tag === tag,
              schedule: Schedule.spaced("10 millis")
            }),
            Effect.timeout("30 seconds")
          )
        const executor = yield* AgentSession.make({
          limits: { calls: 4 },
          maxFrames: 2,
          quotaPolicy: Safety.quotaPolicy,
          budget: Safety.budget,
          sandbox: () =>
            Effect.succeed((session: string) =>
              Effect.gen(function*() {
                acquisitions++
                mark("acquiredAt")
                // Registered first, so it runs after the provider's own teardown.
                yield* Effect.addFinalizer(() => Effect.sync(() => mark("releasedAt")))
                machine = yield* provider.acquire(`${runId}:${session}`)
                return { flows: [FlowBinding.source("sandbox/tools", [])] }
              })
            )
        } as any).pipe(Effect.provideService(ControlRuntime, control))

        yield* executor.launch({ plan, run: row } as any)
        yield* pollUntil("Suspended")
        mark("parkedAt")

        // The shadow cost of releasing here: save the tree, then restore it on
        // a second machine. The run's own machine is only read.
        const tar = join(scratch, `${runId}.tar`)
        const before = manifest(machine.workdir)
        let started = performance.now()
        yield* sh(machine, `tar -cf '${tar}' . && sync '${tar}'`)
        checkpointMs = performance.now() - started
        yield* Effect.scoped(Effect.gen(function*() {
          started = performance.now()
          const second = yield* provider.acquire(`${runId}:restored`)
          yield* sh(second, `tar -xpf '${tar}'`)
          restoreMs = performance.now() - started
          const after = manifest(second.workdir)
          filesLost = [...before].filter(([path, entry]) => after.get(path) !== entry).length
        }))

        const left = waitMs - (performance.timeOrigin + performance.now() - at.parkedAt!)
        // A probe longer than the wait would stretch the idle time it is measuring.
        if (left < 0) throw new Error(`${runId}: the restore probe outlasted the ${waitMs} ms wait`)
        yield* Effect.sleep(left)
        expect(at.releasedAt).toBeUndefined()
        mark("approvedAt")
        yield* runtime.deferredDone(approval, {
          flowName: AgentSession.agentFlow._tag,
          executionId: runId,
          deferredName: approval.name,
          exit: Exit.void
        })
        yield* executor.resumeRun({ runId } as any)
        yield* pollUntil("Complete")
      }).pipe(Effect.provide(Layer.mergeAll(
        Layer.succeed(Agent.Agent)(Agent.makeNoop({ run: agentRun as any })),
        SeatResolver.layer({
          resolve: (id: any) =>
            Effect.succeed(Seat.make({
              id,
              modelId: Seat.modelIdOf(id),
              model: Model.make({ stream: () => Stream.empty }),
              route: { prepare: () => Effect.die("no model is called") } as any,
              contextWindowTokens: 200_000
            }))
        }),
        Layer.succeed(Registry.Registry)(Registry.makeNoop({
          get: () => Effect.succeed(descriptor),
          getOption: () => Effect.succeed(Option.some(descriptor)),
          loadBody: () =>
            Effect.succeed(new Descriptor.FlowBodyPrompt({ text: "Study.", baseDirectory: "/flows/agents/study" })),
          visible: () => Effect.succeed([])
        })),
        NotificationQueue.layerNoop(),
        engine,
        NodeCrypto.layer
      )))
    )
    const sideEffects = readFileSync(ledger, "utf8").split("\n").filter(Boolean).length
    expect({ bodies, acquisitions }).toEqual({ bodies: 2, acquisitions: 1 })
    return {
      runId, provenance: "scripted", scriptedWaitMs: waitMs, files,
      acquiredAt: at.acquiredAt, parkedAt: at.parkedAt, approvedAt: at.approvedAt, releasedAt: at.releasedAt,
      checkpointMs, restoreMs, filesLost, sideEffects
    }
  }).pipe(Effect.provide(platform))
}

it("records 30 approval waits", async () => {
  mkdirSync(join(scratch, "machines"))
  const cells = Array.from({ length: REPEATS }, () => FILES.flatMap((files) => WAITS_MS.map((wait) => [wait, files])))
    .flat()
  const records = await Effect.runPromise(
    Effect.forEach(cells, ([wait, files], i) => study(i + 1, wait!, files!), { concurrency: CONCURRENCY }) as any
  ) as Array<unknown>
  writeFileSync(out, records.map((record) => JSON.stringify(record)).join("\n") + "\n")
  expect(records).toHaveLength(30)
})
