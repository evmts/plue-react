/**
 * `ci/job` on the memory engine, over a test machine that records what it was
 * asked and answers each command's exit code from a table: the only stand-in.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { describe, expect, it } from "@effect/vitest"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { CiJob } from "../src/index.ts"

const target: CiJob.Target = {
  run: "ci:delivery-1",
  repo: "acme/widgets",
  sha: "a".repeat(40),
  ref: "refs/heads/main"
}

interface Asked {
  readonly checkouts: Array<string>
  readonly runs: Array<string>
  readonly released: Array<string>
  /** Every call in order: `checkout:<job>`, `run:<job>`, `release:<job>`. */
  readonly events: Array<string>
  /** The machine each checkout asked for, by job: `default` when the job named none. */
  readonly machines: Record<string, string>
}

/** A machine whose checkout is exact unless `wrongCommit`, and whose command `run` exits with `exits[run]` (0 unless set). */
const machine = (
  options: {
    readonly exits?: Readonly<Record<string, number>>
    readonly timedOut?: ReadonlyArray<string>
    readonly output?: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean }
    readonly wrongCommit?: boolean
    readonly unavailable?: boolean
    readonly checkoutRefused?: CiJob.CheckoutRefused
  } = {}
) => {
  const plans: Array<CiJob.Job | undefined> = []
  const asked: Asked = { checkouts: [], runs: [], released: [], events: [], machines: {} }
  const layer = Layer.succeed(
    CiJob.Machine,
    CiJob.Machine.of({
      checkout: (at, job, plan) =>
        options.unavailable === true
          ? Effect.fail(new CiJob.MachineUnavailable())
          : options.checkoutRefused !== undefined
          ? Effect.fail(options.checkoutRefused)
          : Effect.sync(() => {
            plans.push(plan)
            asked.events.push(`checkout:${job.name}`)
            asked.machines[job.name] = job.machine ?? "default"
            asked.checkouts.push(`${at.run}:${job.name}@${at.sha}`)
            return options.wrongCommit !== true
          }),
      run: (at, job, index, step) =>
        Effect.sync(() => {
          asked.events.push(`run:${job.name}`)
          asked.runs.push(`${at.run}:${job.name}#${index}:${step.run}`)
          return {
            ...(options.output === undefined ? {} : { output: options.output }),
            exitCode: options.exits?.[step.run] ?? 0,
            timedOut: options.timedOut?.includes(step.run) === true
          }
        }),
      release: (at, job) =>
        Effect.sync(() => {
          asked.events.push(`release:${job.name}`)
          asked.released.push(`${at.run}:${job.name}`)
        })
    })
  )
  return { asked, layer, plans }
}

const host = <ROut>(machineLayer: Layer.Layer<CiJob.Machine>, ...flows: ReadonlyArray<Flow.Any>) =>
  Layer.mergeAll(
    CiJob.layer,
    Interpreter.layer(CiJob.CiJob),
    ...flows.map((flow) => Interpreter.layer(flow as never) as Layer.Layer<ROut>)
  ).pipe(
    Layer.provide(machineLayer),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(NodeCrypto.layer)
  )

const job = (name: string, ...runs: ReadonlyArray<string>): CiJob.Job => ({
  name,
  steps: runs.map((run, index) => ({ name: `step-${index}`, run }))
})

describe("ci/job", () => {
  it.effect("checks the commit out, runs each step in order and settles passed", () => {
    const box = machine()
    return Effect.gen(function*() {
      const exit = yield* CiJob.CiJob.execute({ target, job: job("build", "node --version", "pnpm --version") }, {
        executionId: "job-passed"
      }).pipe(Effect.exit)
      expect(exit).toEqual(Exit.succeed({
        outcome: "passed",
        steps: [
          { name: "checkout", outcome: "passed", exitCode: null },
          { name: "step-0", outcome: "passed", exitCode: 0 },
          { name: "step-1", outcome: "passed", exitCode: 0 }
        ]
      }))
      expect(box.plans).toEqual([job("build", "node --version", "pnpm --version")])
      expect(box.asked).toEqual({
        checkouts: [`ci:delivery-1:build@${"a".repeat(40)}`],
        runs: ["ci:delivery-1:build#0:node --version", "ci:delivery-1:build#1:pnpm --version"],
        released: ["ci:delivery-1:build"],
        events: ["checkout:build", "run:build", "run:build", "release:build"],
        machines: { build: "default" }
      })
    }).pipe(Effect.provide(host(box.layer)))
  })

  it.effect("fails at the first step that exits non-zero and skips the rest without running them", () => {
    const box = machine({ exits: { "pnpm lint": 2 } })
    return Effect.gen(function*() {
      const exit = yield* CiJob.CiJob.execute({ target, job: job("lint", "pnpm lint", "pnpm test") }, {
        executionId: "job-failed"
      }).pipe(Effect.exit)
      expect(exit).toEqual(Exit.succeed({
        outcome: "failed",
        steps: [
          { name: "checkout", outcome: "passed", exitCode: null },
          { name: "step-0", outcome: "failed", exitCode: 2 },
          { name: "step-1", outcome: "skipped", exitCode: null }
        ]
      }))
      expect(box.asked.runs).toEqual(["ci:delivery-1:lint#0:pnpm lint"])
      expect(box.asked.released).toEqual(["ci:delivery-1:lint"])
    }).pipe(Effect.provide(host(box.layer)))
  })

  it.effect("fails a step that ran past its time, with no exit code", () => {
    const box = machine({ timedOut: ["sleep 900"] })
    return Effect.gen(function*() {
      const exit = yield* CiJob.CiJob.execute({ target, job: job("slow", "sleep 900") }, { executionId: "job-slow" })
        .pipe(Effect.exit)
      expect(exit).toEqual(Exit.succeed({
        outcome: "failed",
        steps: [
          { name: "checkout", outcome: "passed", exitCode: null },
          { name: "step-0", outcome: "failed", exitCode: null }
        ]
      }))
    }).pipe(Effect.provide(host(box.layer)))
  })

  it.effect("runs no step when the machine holds another commit", () => {
    const box = machine({ wrongCommit: true })
    return Effect.gen(function*() {
      const exit = yield* CiJob.CiJob.execute({ target, job: job("build", "make") }, { executionId: "job-wrong" })
        .pipe(Effect.exit)
      expect(exit).toEqual(Exit.succeed({
        outcome: "failed",
        steps: [
          { name: "checkout", outcome: "failed", exitCode: null },
          { name: "step-0", outcome: "skipped", exitCode: null }
        ]
      }))
      expect(box.asked.runs).toEqual([])
    }).pipe(Effect.provide(host(box.layer)))
  })

  it.effect("persists bounded checkout transport causes across skipped steps and preserves historical decoding", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<{
        readonly refused: CiJob.CheckoutRefused
        readonly expected: CiJob.StepResult
      }> = [
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "http_status",
            checkoutHttpStatus: 502
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "http_status",
            checkoutHttpStatus: 502
          }
        },
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "dns",
            // Ignored when transport cause is not http_status.
            checkoutHttpStatus: 502
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "dns"
          }
        },
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "missing_object"
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "missing_object"
          }
        },
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "pack_storage"
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "pack_storage"
          }
        },
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "interrupted"
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "interrupted"
          }
        },
        {
          refused: new CiJob.CheckoutRefused({
            checkoutFailure: "clone",
            exitCode: 75,
            checkoutTransportCause: "unknown"
          }),
          expected: {
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "unknown"
          }
        }
      ]
      for (const [index, entry] of cases.entries()) {
        const box = machine({ checkoutRefused: entry.refused })
        const result = yield* CiJob.CiJob.execute({ target, job: job("build", "make", "test") }, {
          executionId: `job-transport-${index}`
        }).pipe(Effect.provide(host(box.layer)))
        expect(result).toEqual({
          outcome: "failed",
          steps: [
            entry.expected,
            { name: "step-0", outcome: "skipped", exitCode: null },
            { name: "step-1", outcome: "skipped", exitCode: null }
          ]
        })
        expect(box.asked.runs).toEqual([])
      }

      // Historical receipts (pre-diagnostics and stage-5 pre-transport) remain valid.
      const decodeResult = Schema.decodeUnknownExit(CiJob.Result)
      expect(Exit.isSuccess(decodeResult({
        outcome: "failed",
        steps: [{ name: "checkout", outcome: "failed", exitCode: null }]
      }))).toBe(true)
      expect(Exit.isSuccess(decodeResult({
        outcome: "failed",
        steps: [{ name: "checkout", outcome: "failed", exitCode: 75, checkoutFailure: "clone" }]
      }))).toBe(true)
      // Reject unbounded strings or out-of-range HTTP status codes.
      expect(Exit.isFailure(decodeResult({
        outcome: "failed",
        steps: [{
          name: "checkout",
          outcome: "failed",
          exitCode: 75,
          checkoutFailure: "clone",
          checkoutTransportCause: "raw-stderr-sentinel"
        }]
      }))).toBe(true)
      for (const badStatus of [99, 600, 502.5, "502"]) {
        expect(Exit.isFailure(decodeResult({
          outcome: "failed",
          steps: [{
            name: "checkout",
            outcome: "failed",
            exitCode: 75,
            checkoutFailure: "clone",
            checkoutTransportCause: "http_status",
            checkoutHttpStatus: badStatus
          }]
        }))).toBe(true)
      }
    }))

  it.effect("a machine that never answers fails the job, and the machine is still released", () => {
    const box = machine({ unavailable: true })
    return Effect.gen(function*() {
      const running = yield* Effect.forkChild(
        CiJob.CiJob.execute({ target, job: job("build", "make") }, { executionId: "job-gone" }).pipe(Effect.exit)
      )
      // Past the retry policy's 30 minutes.
      for (let minute = 0; minute < 40; minute++) yield* TestClock.adjust("1 minute")
      const exit = yield* Fiber.join(running)
      expect(exit).toEqual(Exit.succeed({
        outcome: "failed",
        steps: [{ name: "machine", outcome: "failed", exitCode: null }]
      }))
      expect(box.asked.released).toEqual(["ci:delivery-1:build"])
    }).pipe(Effect.provide(host(box.layer)))
  })

  it("refuses a job with no steps, a bad name or a target that isn't a commit", () => {
    const decode = Schema.decodeUnknownExit(Schema.Struct(CiJob.CiJob.payloadSchema.fields))
    expect(Exit.isFailure(decode({ target, job: { name: "x", steps: [] } }))).toBe(true)
    expect(Exit.isFailure(decode({ target, job: { name: "../x", steps: [{ name: "a", run: "true" }] } }))).toBe(true)
    expect(Exit.isFailure(decode({ target: { ...target, sha: "main" }, job: job("x", "true") }))).toBe(true)
    expect(Exit.isSuccess(decode({ target, job: job("x", "true") }))).toBe(true)
  })

  it.effect("two jobs run as two child runs; one exiting 1 settles failed while its sibling settles passed", () => {
    const box = machine({ exits: { "exit 1": 1 } })
    const node = CiJob.make("node", { steps: [{ name: "version", run: "node --version" }] })
    const broken = CiJob.make("broken", { steps: [{ name: "fail", run: "exit 1" }] })
    const Pipeline = Flow.make("ci/test-pipeline", {
      payload: { target: CiJob.Target },
      success: Schema.Struct({ node: CiJob.Result, broken: CiJob.Result }),
      body: Node.capture(
        {},
        ({ target }: { readonly target: CiJob.Target }) =>
          Node.all({ node: node.call(target), broken: broken.call(target) })
      )
    })
    return Effect.gen(function*() {
      const exit = yield* Pipeline.execute({ target }, { executionId: "pipeline" }).pipe(Effect.exit)
      expect(Exit.isSuccess(exit)).toBe(true)
      const settled = (exit as Exit.Success<{ node: CiJob.Result; broken: CiJob.Result }>).value
      expect(settled.node.outcome).toBe("passed")
      expect(settled.broken.outcome).toBe("failed")
      expect(box.asked.checkouts.sort()).toEqual([
        `ci:delivery-1:broken@${"a".repeat(40)}`,
        `ci:delivery-1:node@${"a".repeat(40)}`
      ])
    }).pipe(Effect.provide(host(box.layer, Pipeline)))
  })
})

it.effect("keeps command output in the sealed step result rather than diagnostic logs", () => {
  const output = { stdout: "v26.0.0\n", stderr: "warning\n", truncated: true }
  const box = machine({ output, exits: { node: 1 } })
  return Effect.gen(function*() {
    const result = yield* CiJob.CiJob.execute({ target, job: job("version", "node") }, { executionId: "job-output" })
    expect(result.steps.at(-1)).toEqual({ name: "step-0", outcome: "failed", exitCode: 1, output })
  }).pipe(Effect.provide(host(box.layer)))
})

it.effect("verbose commands cannot clip their own or later step records", () => {
  const box = machine({
    output: { stdout: "\u0000".repeat(64 * 1024), stderr: "x".repeat(4090) + "🌍" + "y".repeat(4089), truncated: false }
  })
  const runs = Array.from({ length: 32 }, (_, i) => ({ name: `${i}`.padEnd(64, "a"), run: "verbose" }))
  return Effect.gen(function*() {
    const result = yield* CiJob.CiJob.execute({ target, job: { name: "verbose", steps: runs } }, {
      executionId: "job-bounded-output"
    })
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(16 * 1024)
    expect(result.steps.slice(0, -1).every((step) => step.output === undefined)).toBe(true)
    const output = result.steps.at(-1)!.output!
    expect(output.stdout.length).toBeGreaterThan(0)
    expect(output.stderr).toBe("x".repeat(4090) + "🌍")
    expect(output.truncated).toBe(true)
  }).pipe(Effect.provide(host(box.layer)))
})

it.effect("command output records mark truncation independently for each stream", () => {
  return Effect.gen(function*() {
    for (
      const [index, output] of [
        { stdout: "small", stderr: "small", truncated: false },
        { stdout: "", stderr: "x".repeat(64 * 1024), truncated: false },
        { stdout: "", stderr: "", truncated: false }
      ].entries()
    ) {
      const box = machine({ output })
      const result = yield* CiJob.CiJob.execute({ target, job: job("streams", "print") }, {
        executionId: `job-streams-${index}`
      })
        .pipe(Effect.provide(host(box.layer)))
      expect(result.steps.at(-1)!.output!.truncated).toBe(index === 1)
      expect(result.steps.at(-1)!.output!.stdout).toBe(output.stdout)
    }
  })
})

const needing = (
  name: string,
  run: string,
  options: { readonly needs?: ReadonlyArray<string>; readonly machine?: string } = {}
): CiJob.Job => CiJob.make(name, { steps: [{ name: "run", run }], ...options }).job

const graph = (box: ReturnType<typeof machine>, jobs: ReadonlyArray<CiJob.Job>, executionId: string) =>
  CiJob.Graph.execute({ target, jobs }, { executionId }).pipe(Effect.provide(host(box.layer, CiJob.Graph)))

describe("ci/graph", () => {
  it.effect("runs a wave at once and starts the next only when it has settled, keyed by position", () =>
    Effect.gen(function*() {
      const box = machine()
      const settled = yield* graph(box, [
        needing("build", "make"),
        needing("lint", "pnpm lint"),
        needing("test", "make test", { needs: ["build"] }),
        needing("coverage", "make coverage", { needs: ["build", "test"] })
      ], "graph-waves")
      expect(Object.keys(settled).sort()).toEqual(["job0", "job1", "job2", "job3"])
      expect(Object.values(settled).map((result) => result.outcome)).toEqual(["passed", "passed", "passed", "passed"])
      const at = (event: string) => box.asked.events.indexOf(event)
      // Wave 2 (test) starts after both of wave 1's jobs let their machines go, lint included.
      expect(at("checkout:test")).toBeGreaterThan(at("release:build"))
      expect(at("checkout:test")).toBeGreaterThan(at("release:lint"))
      expect(at("checkout:coverage")).toBeGreaterThan(at("release:test"))
    }))

  it.effect("a failed need skips its dependents and theirs without a machine; the rest still run", () =>
    Effect.gen(function*() {
      const box = machine({ exits: { make: 2 } })
      const settled = yield* graph(box, [
        needing("build", "make"),
        needing("lint", "pnpm lint"),
        needing("test", "make test", { needs: ["build"] }),
        needing("coverage", "make coverage", { needs: ["test"] }),
        needing("docs", "make docs", { needs: ["lint"] })
      ], "graph-skips")
      expect(settled).toMatchObject({
        job0: { outcome: "failed" },
        job1: { outcome: "passed" },
        job2: CiJob.SKIPPED,
        job3: CiJob.SKIPPED,
        job4: { outcome: "passed" }
      })
      expect(box.asked.events.filter((event) => event.startsWith("checkout:")).sort())
        .toEqual(["checkout:build", "checkout:docs", "checkout:lint"])
    }))

  it.effect("refuses a graph before anything runs: a need on a later or undeclared job, a repeated name", () =>
    Effect.gen(function*() {
      const box = machine()
      for (
        const [index, jobs] of [
          [needing("test", "make test", { needs: ["build"] }), needing("build", "make")],
          [needing("build", "make", { needs: ["nowhere"] })],
          [needing("build", "make"), needing("build", "make again")],
          [needing("loop", "make", { needs: ["loop"] })],
          [],
          Array.from({ length: CiJob.limits.jobs + 1 }, (_, index) => needing(`job-${index}`, "make"))
        ].entries()
      ) {
        const exit = yield* graph(box, jobs, `graph-refused-${index}`).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
      }
      expect(box.asked.events).toEqual([])
      expect(CiJob.graphProblem([needing("test", "make", { needs: ["build"] })])).toBe(
        "job test needs build, which isn't declared before it"
      )
      expect(CiJob.graphProblem([needing("a", "make"), needing("a", "make")])).toBe("job a is declared twice")
    }))

  it.effect("gives the host each job's machine name, and none for a job that named none", () =>
    Effect.gen(function*() {
      const box = machine()
      yield* graph(box, [
        needing("shard", "vitest", { machine: "gate" }),
        needing("lint", "pnpm lint"),
        needing("merge", "vitest --merge-reports", { machine: "gate", needs: ["shard"] })
      ], "graph-machines")
      expect(box.asked.machines).toEqual({ shard: "gate", lint: "default", merge: "gate" })
    }))
})

describe("ci/job bounded checkout forge receipts", () => {
  it.effect("preserves checkoutForge per-stage receipts through CheckoutRefused and decodes historical receipts", () =>
    Effect.gen(function*() {
      const decodeResult = Schema.decodeUnknownSync(CiJob.Result)
      const decodeForge = Schema.decodeUnknownOption(CiJob.CheckoutForgeReceipt)

      // Historical receipts without checkoutForge or checkoutTransportCause remain valid.
      expect(decodeResult({
        outcome: "failed",
        steps: [{ name: "checkout", outcome: "failed", exitCode: 75, checkoutFailure: "clone" }]
      })).toEqual({
        outcome: "failed",
        steps: [{ name: "checkout", outcome: "failed", exitCode: 75, checkoutFailure: "clone" }]
      })

      // Out-of-range status or invalid routing is rejected by the schema.
      expect(decodeForge({ routing: "reached", infoRefs: { source: "upstream", status: 99, outcome: "ok" } })._tag)
        .toBe("None")
      expect(decodeForge({ routing: "reached", infoRefs: { source: "upstream", status: 600, outcome: "5xx" } })._tag)
        .toBe("None")
      expect(decodeForge({ routing: "unknown_route" })._tag).toBe("None")

      const cases: ReadonlyArray<CiJob.CheckoutForgeReceipt | undefined> = [
        undefined,
        { routing: "unreached" },
        { routing: "host_mismatch" },
        { routing: "no_branch" },
        { routing: "unscoped", refused: { source: "proxy", status: 403, outcome: "refused" } },
        { routing: "failed" },
        { routing: "reached", upstream: "github", infoRefs: { source: "upstream", status: 404, outcome: "4xx" } },
        {
          routing: "reached",
          upstream: "github",
          infoRefs: { source: "upstream", status: 200, outcome: "ok" },
          uploadPack: { source: "upstream", status: 404, outcome: "4xx" }
        },
        {
          routing: "reached",
          upstream: "deployment",
          infoRefs: { source: "proxy", status: 502, outcome: "redirect" }
        }
      ]

      for (const [index, checkoutForge] of cases.entries()) {
        const layer = Layer.succeed(
          CiJob.Machine,
          CiJob.Machine.of({
            checkout: () =>
              Effect.fail(
                new CiJob.CheckoutRefused({
                  checkoutFailure: "clone",
                  exitCode: 75,
                  checkoutTransportCause: "http_status",
                  checkoutHttpStatus: 404,
                  ...(checkoutForge === undefined ? {} : { checkoutForge })
                })
              ),
            run: () => Effect.die(new Error("step should not run after checkout refusal")),
            release: () => Effect.void
          })
        )
        const settled = yield* CiJob.CiJob.execute(
          { target, job: CiJob.make("build", { steps: [{ name: "test", run: "echo hi" }] }).job },
          { executionId: `checkout-forge-${index}` }
        ).pipe(Effect.provide(host(layer, CiJob.CiJob)))

        expect(settled).toEqual({
          outcome: "failed",
          steps: [
            {
              name: "checkout",
              outcome: "failed",
              exitCode: 75,
              checkoutFailure: "clone",
              checkoutTransportCause: "http_status",
              checkoutHttpStatus: 404,
              ...(checkoutForge === undefined ? {} : { checkoutForge })
            },
            { name: "test", outcome: "skipped", exitCode: null }
          ]
        })
        expect(decodeResult(settled)).toEqual(settled)
      }

      // Also cover CheckoutRefused without checkoutTransportCause (e.g. branch-absent exit 71).
      const bareLayer = Layer.succeed(
        CiJob.Machine,
        CiJob.Machine.of({
          checkout: () => Effect.fail(new CiJob.CheckoutRefused({ checkoutFailure: "branch", exitCode: 71 })),
          run: () => Effect.die(new Error("step should not run")),
          release: () => Effect.void
        })
      )
      const bareSettled = yield* CiJob.CiJob.execute(
        { target, job: CiJob.make("build", { steps: [{ name: "test", run: "echo hi" }] }).job },
        { executionId: "checkout-forge-bare" }
      ).pipe(Effect.provide(host(bareLayer, CiJob.CiJob)))
      expect(bareSettled).toEqual({
        outcome: "failed",
        steps: [
          { name: "checkout", outcome: "failed", exitCode: 71, checkoutFailure: "branch" },
          { name: "test", outcome: "skipped", exitCode: null }
        ]
      })
    }))
})
