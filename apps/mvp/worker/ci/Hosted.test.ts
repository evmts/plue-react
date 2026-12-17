// Local end to end. The real QuickJS realm plans the setup output and the
// real ci/graph drives the job adapter. Only machine placement changes.
// Each trusted test checkout runs npm in a separate temporary directory.
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import wasmfile from "@jitl/quickjs-wasmfile-release-sync"
import { Engine } from "@smthrs/flows"
import { QuickJSVariant } from "@smthrs/harness"
import { NodeHost } from "@smthrs/platform-node"
import { CiJob } from "@smthrs/sandbox"
import { Deferred, Effect, Layer, Logger, Metric, Tracer } from "effect"
import type { QuickJSSyncVariant } from "quickjs-emscripten-core"
import { expect, test } from "vitest"
import { hostedFiles, hostedJobs, type HostedInput } from "../../../../packages/ci/src/live/Hosted.ts"
import { Machines } from "../branch/Machines.vibe"
import { SandboxUnavailable } from "../branch/Sandboxes.vibe"
import * as Adapter from "../flows/CiJobMachine.vibe"
import { noCommands } from "../test/commands.ts"
import * as Realm from "./Realm.vibe"
import * as Triggers from "./Triggers.vibe"

const target = { run: "ci:hosted-e2e", repo: "acme/widgets", sha: "a".repeat(40), ref: "refs/heads/main" }
const variant = QuickJSVariant.layerVariant(wasmfile as unknown as QuickJSSyncVariant)
const execute = promisify(execFile)

async function plan(input: HostedInput) {
  const files = hostedFiles(input)
  const triggers = Triggers.triggersOf(files.find(({ path }) => path === Triggers.MANIFEST_PATH)!.content)
  const source = files.find(({ path }) => path === ".smithers/workflows/ci.ts")!.content
  const described = await Effect.runPromise(Effect.provide(Realm.describe("ci", source), variant))
  expect(described).toMatchObject({ _tag: "described", inputs: { properties: {}, required: [] } })
  for (const event of ["push", "pull_request"] as const) {
    expect(Triggers.flowsFor(triggers, { event, branch: "main", tag: null, action: "synchronize" })).toEqual(["ci"])
    const planned = await Effect.runPromise(Effect.provide(Realm.plan("ci", source, { ...target, event }), variant))
    expect(planned).toEqual({ _tag: "planned", tag: "ci", jobs: hostedJobs(input) })
  }
  return hostedJobs(input)
}

test("the largest generated workspace graph fits both host budgets and declares distinct machines", async () => {
  const jobs = await plan({
    workspace: true,
    files: Array.from({ length: 100 }, (_, index) => `packages/${index}/PACKAGE.ts`),
    packageJson: '{"packageManager":"yarn@4.6.0"}',
  })
  expect(jobs).toHaveLength(8)
  expect(new Set(jobs.map(job => Adapter.machineOf(target, job).branchId)).size).toBe(jobs.length)
})

test("independent hosted jobs overlap, keep their files separate, report failure, and release both machines", async () => {
  const packageJson = JSON.stringify({
    name: "fixture", private: true, version: "1.0.0",
    scripts: {
      test: "test \"$CI\" = true && test ! -f lint && echo fixture-secret > test",
      lint: "test ! -f test && echo fixture-secret > lint && exit 17",
    },
  })
  const jobs = await plan({ workspace: false, packageJson, files: ["package.json"] })
  const root = mkdtempSync(join(tmpdir(), "hosted-ci-"))
  const released = new Set<string>()
  const ready = new Set<string>()
  const barrier = Effect.runSync(Deferred.make<void>())
  const spans: Array<Tracer.NativeSpan> = []
  const registry: Metric.MetricRegistry = new Map()
  const logs: Array<unknown> = []
  const allowed = new Set(jobs.flatMap(job => job.steps.map(step => step.run)))
  const machines = Layer.succeed(Machines, Machines.of({
    commands: () => noCommands,
    tool: (machine, owner, _id, call) => Effect.gen(function* () {
      if (call.tool !== "run" || machine.branch !== target.sha || owner !== "ci") return yield* Effect.die("bad operation")
      const cwd = join(root, machine.branchId)
      let exitCode = 0
      if (call.command === `test "$(git rev-parse HEAD)" = ${target.sha}`) {
        mkdirSync(cwd)
        writeFileSync(join(cwd, "package.json"), packageJson)
        ready.add(machine.branchId)
        if (ready.size === jobs.length) yield* Deferred.succeed(barrier, undefined)
        yield* Deferred.await(barrier).pipe(Effect.timeout("10 seconds"), Effect.orDie)
      } else if (call.command !== Adapter.STOP_LEFTOVERS) {
        const command = call.command
        if (!allowed.has(command)) return yield* Effect.die("unexpected command")
        exitCode = yield* Effect.promise(async () => {
          try {
            await execute("sh", ["-c", command], {
              cwd, timeout: 20_000, env: { PATH: process.env.PATH, HOME: cwd, npm_config_offline: "true" },
            })
            return 0
          } catch (cause) {
            if (typeof cause !== "object" || cause === null || !("code" in cause) || cause.code !== 17) throw cause
            return cause.code
          }
        })
      }
      return { generation: 1, result: {
        tool: "run" as const, exitCode, timedOut: false, stdout: "", stderr: "",
        stdoutBytes: 0, stderrBytes: 0, truncated: false,
      } }
    }),
    sleepIfIdle: id => Effect.sync(() => {
      released.add(id)
      return "slept" as const
    }),
  }))
  try {
    const service = Adapter.registration(machines).pipe(
      Layer.provideMerge(Engine.FlowEngine.layerMemory),
      Layer.provideMerge(NodeHost.NodeCrypto.layer),
    )
    const results = await Effect.runPromise(CiJob.Graph.execute({ target, jobs }, { executionId: target.run }).pipe(
      Effect.provide(service),
      Effect.provideService(Metric.MetricRegistry, registry),
      Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(line => { logs.push(Logger.formatStructured.log(line)) })])),
      Effect.provideService(Tracer.Tracer, Tracer.make({ span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      } })),
    ))
    expect(ready.size).toBe(2)
    expect(released).toEqual(ready)
    expect(results).toMatchObject({ job0: { outcome: "passed" }, job1: { outcome: "failed" } })
    for (const job of jobs) {
      const file = join(root, Adapter.machineOf(target, job).branchId, job.name)
      expect(readFileSync(file, "utf8")).toBe("fixture-secret\n")
    }
    const requests = spans.filter(span => span.name === "ci.machine.request")
    expect(requests).toHaveLength(8)
    expect(new Set(requests.map(span => span.attributes.get("ci.machine.call"))).size).toBe(8)
    expect(new Set(requests.map(span => span.attributes.get("ci.machine.id")))).toEqual(ready)
    expect(JSON.stringify([logs, requests.map(span => [...span.attributes])])).not.toMatch(/fixture-secret|npm install/)
    const steps = Metric.withAttributes(Adapter.machineMs, { operation: "step", outcome: "answered" })
    expect(Effect.runSync(Effect.provideService(Metric.value(steps), Metric.MetricRegistry, registry)).count).toBe(4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)

test("machine transport faults remain retryable and are accounted independently", async () => {
  const registry: Metric.MetricRegistry = new Map()
  const broken = Layer.succeed(Machines, Machines.of({
    commands: () => noCommands,
    tool: () => Effect.fail(new SandboxUnavailable({ reason: "start" })),
    sleepIfIdle: () => Effect.die("machine never started"),
  }))
  const failed = await Effect.runPromise(Effect.gen(function* () {
    const machine = yield* CiJob.Machine
    return yield* Effect.result(machine.checkout(target, { name: "test" }))
  }).pipe(
    Effect.provide(Adapter.layer.pipe(Layer.provide(broken))),
    Effect.provideService(Metric.MetricRegistry, registry),
  ))
  expect(failed).toMatchObject({ _tag: "Failure", failure: new CiJob.MachineUnavailable() })
  const attempts = Metric.withAttributes(Adapter.machineMs, { operation: "checkout", outcome: "unavailable" })
  expect(Effect.runSync(Effect.provideService(Metric.value(attempts), Metric.MetricRegistry, registry)).count).toBe(1)
})
