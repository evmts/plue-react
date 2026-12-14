/**
 * A CI job: one machine, the commit checked out, its steps run in order, and
 * an outcome.
 *
 * `ci/job` is a flow a repository's CI calls once per job. It reserves one
 * machine for its life through the host's {@link Machine}, checks out exactly
 * the commit, then runs each step as its own durable action, so a step that
 * ran is never run again on resume and a run page can show each one.
 *
 * - **An outcome, never a failure.** The job settles `passed`, `failed`,
 *   `cancelled` or `skipped`. A step that exits non-zero fails the job and
 *   skips the steps after it; a machine that never answers fails it too,
 *   with one `machine` step, and is released all the same. So `Node.all`
 *   over many jobs reports every row, as a matrix should.
 * - **Exactly the commit.** A checkout that isn't exactly `sha` fails the job
 *   before any step runs, never a pass another commit earned.
 * - **The host owns the machine.** This module names no provider: the host
 *   provides {@link Machine} (a container per job on Cloudflare, a test's own
 *   machine in a test). A job may name the machine it runs on (`machine`),
 *   from those the host declared.
 * - **A graph runs in waves.** `ci/graph` ({@link Graph}) runs many jobs on
 *   one target: a job's `needs` name jobs declared before it, every job
 *   whose needs settled starts at once, and a job whose need didn't pass is
 *   `skipped` without a machine.
 *
 * ```ts
 * import { CiJob } from "@smthrs/sandbox"
 *
 * const lint = CiJob.make("lint", {
 *   steps: [
 *     { name: "install", run: "pnpm install --frozen-lockfile" },
 *     { name: "lint", run: "pnpm lint" }
 *   ]
 * })
 * // inside a flow's body, with the run's target:
 * // lint.call({ run, repo, sha, ref })
 * ```
 *
 * @since 1.0.0-rc.17
 */

import { Action, Flow, RetryPolicy } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { textPrefix } from "../internal/textPrefix.ts"

/**
 * Bounds on a job's declaration.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const limits = {
  steps: 32,
  jobs: 32,
  commandLength: 16 * 1024,
  defaultTimeoutSeconds: 600,
  maxTimeoutSeconds: 600
} as const

/**
 * A job's or a step's name: a letter or digit, then up to 63 letters, digits,
 * dots, dashes or underscores.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/))

/**
 * How a job or a step ended.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Outcome = Schema.Literals(["passed", "failed", "cancelled", "skipped"])

/**
 * How a job or a step ended.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Outcome = typeof Outcome.Type

/**
 * One step: a shell command run with `sh -c` at the checkout's root, for at
 * most `timeoutSeconds` (`limits.defaultTimeoutSeconds` unless set).
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Step = Schema.Struct({
  name: Name,
  run: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limits.commandLength)),
  timeoutSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: limits.maxTimeoutSeconds }))
  )
})

/**
 * One step.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Step = typeof Step.Type

/**
 * A job: its name and its steps, in order; the machine it runs on, by the
 * name the deployment declared it under (the host's default when absent);
 * and the jobs that must pass before it starts, by name (see {@link Graph}).
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Job = Schema.Struct({
  name: Name,
  steps: Schema.Array(Step).check(Schema.isMinLength(1), Schema.isMaxLength(limits.steps)),
  machine: Schema.optionalKey(Name),
  needs: Schema.optionalKey(Schema.Array(Name).check(Schema.isMaxLength(limits.jobs)))
})

/**
 * A job.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Job = typeof Job.Type

/**
 * What the host learns of a job: its name and, when it named one, its
 * machine.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export interface JobRef {
  readonly name: string
  readonly machine?: string
}

/**
 * Why a list of jobs isn't a graph, or `undefined` when it is: every name is
 * unique, and every need names a job declared earlier in the list, so a
 * graph never has a cycle.
 *
 * @category validation
 * @since 1.0.0-rc.17
 */
export const graphProblem = (jobs: ReadonlyArray<Job>): string | undefined => {
  const seen = new Set<string>()
  for (const job of jobs) {
    if (seen.has(job.name)) return `job ${job.name} is declared twice`
    const unknown = job.needs?.find((need) => !seen.has(need))
    if (unknown !== undefined) return `job ${job.name} needs ${unknown}, which isn't declared before it`
    seen.add(job.name)
  }
  return undefined
}

/**
 * A job graph: 1 to `limits.jobs` jobs, each needing only jobs declared
 * before it, so the list's order is one the graph can run in.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Jobs = Schema.Array(Job).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(limits.jobs),
  Schema.makeFilter(graphProblem)
)

/**
 * What a job runs on: the run it belongs to, the repository (`owner/name`),
 * the commit, and the ref the commit was pushed to or proposed from.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Target = Schema.Struct({
  run: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  repo: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/)),
  sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
})

/**
 * What a job runs on.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Target = typeof Target.Type

/**
 * Bounded checkout diagnostics. Hosts never return checkout command output or a provider message.
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutFailure = Schema.Literals([
  "forge",
  "branch",
  "clone",
  "other",
  "verify",
  "timed_out",
  "tool_lost",
  "path",
  "not_found",
  "not_a_file",
  "not_a_directory",
  "not_a_repository",
  "too_large"
])
/**
 * Bounded checkout failure stage.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutFailure = typeof CheckoutFailure.Type

/**
 * Bounded machine-side transport cause for a failed checkout. Distinguished
 * from omitted/historical records by recording `"unknown"` when the machine ran
 * and no narrower cause matched. Never carries raw stderr, URLs, or secrets.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutTransportCause = Schema.Literals([
  "http_status",
  "dns",
  "missing_object",
  "pack_storage",
  "interrupted",
  "unknown"
])

/**
 * Bounded machine-side transport cause for a failed checkout.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutTransportCause = typeof CheckoutTransportCause.Type

/**
 * Bounded HTTP status code observed by the machine during a failed checkout (`100`–`599`).
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutHttpStatus = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))

/**
 * Bounded HTTP status code observed by the machine during a failed checkout.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutHttpStatus = typeof CheckoutHttpStatus.Type

/**
 * Bounded per-stage outcome observed at the host git forge proxy.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutForgeStageOutcome = Schema.Literals([
  "ok",
  "refused",
  "transport",
  "redirect",
  "broken",
  "1xx",
  "2xx",
  "3xx",
  "4xx",
  "5xx"
])

/**
 * Bounded per-stage outcome observed at the host git forge proxy.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutForgeStageOutcome = typeof CheckoutForgeStageOutcome.Type

/**
 * Bounded per-stage receipt for one git smart-HTTP request at the host forge
 * proxy (`info-refs`, `upload-pack`, or a refused request). Never carries URLs,
 * paths, headers, stderr, or secrets.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutForgeStageReceipt = Schema.Struct({
  source: Schema.Literals(["proxy", "upstream"]),
  status: CheckoutHttpStatus,
  outcome: CheckoutForgeStageOutcome
})

/**
 * Bounded per-stage receipt for one git smart-HTTP request at the host forge proxy.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutForgeStageReceipt = typeof CheckoutForgeStageReceipt.Type

/**
 * Where a failed checkout reached the branch machine forge proxy, or why it did not.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutForgeRouting = Schema.Literals([
  "reached",
  "unreached",
  "host_mismatch",
  "no_branch",
  "unscoped",
  "failed"
])

/**
 * Where a failed checkout reached the branch machine forge proxy, or why it did not.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutForgeRouting = typeof CheckoutForgeRouting.Type

/**
 * Which configured upstream forge the branch machine selected for checkout.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutForgeUpstream = Schema.Literals(["github", "deployment"])

/**
 * Which configured upstream forge the branch machine selected for checkout.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutForgeUpstream = typeof CheckoutForgeUpstream.Type

/**
 * Bounded host-side forge proxy observation for a failed checkout: whether the
 * branch machine received forge traffic, which upstream it selected, and the
 * per-stage status for `info-refs`, `upload-pack`, and refused requests.
 * Omitted on historical receipts; never carries URLs, paths, stderr, or secrets.
 *
 * @category schemas
 * @since 1.0.0-rc.23
 */
export const CheckoutForgeReceipt = Schema.Struct({
  routing: CheckoutForgeRouting,
  upstream: Schema.optionalKey(CheckoutForgeUpstream),
  infoRefs: Schema.optionalKey(CheckoutForgeStageReceipt),
  uploadPack: Schema.optionalKey(CheckoutForgeStageReceipt),
  refused: Schema.optionalKey(CheckoutForgeStageReceipt)
})

/**
 * Bounded host-side forge proxy observation for a failed checkout.
 *
 * @category models
 * @since 1.0.0-rc.23
 */
export type CheckoutForgeReceipt = typeof CheckoutForgeReceipt.Type

/**
 * A terminal checkout failure carrying bounded diagnostics. Machine checkout still answers a boolean on success.
 * @category errors
 * @since 1.0.0-rc.23
 */
export class CheckoutRefused extends Schema.TaggedError<CheckoutRefused>()("@smthrs/sandbox/CiJob/CheckoutRefused", {
  checkoutFailure: CheckoutFailure,
  exitCode: Schema.NullOr(Schema.Int),
  checkoutTransportCause: Schema.optionalKey(CheckoutTransportCause),
  checkoutHttpStatus: Schema.optionalKey(CheckoutHttpStatus),
  checkoutForge: Schema.optionalKey(CheckoutForgeReceipt)
}) {}

/**
 * How one step ended: its outcome and, when it ran to an end, its exit code.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const StepResult = Schema.Struct({
  name: Schema.String,
  outcome: Outcome,
  exitCode: Schema.NullOr(Schema.Int),
  checkoutFailure: Schema.optionalKey(CheckoutFailure),
  checkoutTransportCause: Schema.optionalKey(CheckoutTransportCause),
  checkoutHttpStatus: Schema.optionalKey(CheckoutHttpStatus),
  checkoutForge: Schema.optionalKey(CheckoutForgeReceipt),
  output: Schema.optionalKey(Schema.Struct({ stdout: Schema.String, stderr: Schema.String, truncated: Schema.Boolean }))
})

/**
 * How one step ended.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type StepResult = typeof StepResult.Type

/**
 * How a job ended: its outcome, then the checkout and each step.
 *
 * @category schemas
 * @since 1.0.0-rc.17
 */
export const Result = Schema.Struct({ outcome: Outcome, steps: Schema.Array(StepResult) })

/**
 * How a job ended.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Result = typeof Result.Type

/**
 * The name the checkout has among a job's steps.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const CHECKOUT = "checkout"

/**
 * The machine couldn't start or answer. The action retries it under
 * {@link RETRY}; past that the job fails.
 *
 * @category errors
 * @since 1.0.0-rc.17
 */
export class MachineUnavailable extends Schema.TaggedError<MachineUnavailable>()(
  "@smthrs/sandbox/CiJob/MachineUnavailable",
  {}
) {}

/**
 * A job's machine, which the host provides. One machine per `(target.run,
 * job.name)`, of the kind `job.machine` names (the host's default when absent;
 * a host that declared no such machine answers `checkout` with `false`): `checkout` puts exactly `target.sha` in its working copy and answers
 * whether it did; `run` runs one step there at most once per `(target.run,
 * job, index)`, answering its exit code; `release` lets the machine go,
 * best effort.
 *
 * @category services
 * @since 1.0.0-rc.17
 */
export class Machine extends Context.Service<
  Machine,
  {
    /** The action supplies the validated plan so a host can authorize placement before allocating compute. */
    readonly checkout: (
      target: Target,
      job: JobRef,
      plan?: Job
    ) => Effect.Effect<boolean, MachineUnavailable | CheckoutRefused>
    readonly run: (
      target: Target,
      job: JobRef,
      index: number,
      step: Step
    ) => Effect.Effect<
      {
        readonly exitCode: number
        readonly timedOut: boolean
        readonly output?: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean }
      },
      MachineUnavailable
    >
    readonly release: (target: Target, job: JobRef) => Effect.Effect<void>
  }
>()("@smthrs/sandbox/CiJob/Machine") {}

/**
 * How a step's action retries a machine that didn't answer: 1 s doubling to
 * a minute, for at most 30 minutes.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const RETRY = RetryPolicy.make({ initialMs: 1_000, factor: 2, maxMs: 60_000, expirationMs: 30 * 60_000 })

/**
 * Checks the commit out: the job's first result, `passed` with the checkout,
 * or `failed` when the machine has another commit.
 *
 * @category actions
 * @since 1.0.0-rc.17
 */
export const Checkout = Action.make("ci/job/Checkout", {
  payload: { target: Target, job: Job },
  success: Result,
  error: MachineUnavailable,
  retryPolicy: RETRY
})

/**
 * Runs step `index` unless the job already failed, adding its result to
 * `sofar`.
 *
 * @category actions
 * @since 1.0.0-rc.17
 */
export const RunStep = Action.make("ci/job/Step", {
  payload: { target: Target, job: Job, index: Schema.Int, sofar: Result },
  success: Result,
  error: MachineUnavailable,
  retryPolicy: RETRY
})

/**
 * Lets the job's machine go and answers the job's result.
 *
 * @category actions
 * @since 1.0.0-rc.17
 */
export const Release = Action.make("ci/job/Release", {
  payload: { target: Target, job: Job, result: Result },
  success: Result
})

/**
 * The name a job's result gives the machine when it never answered: the job failed there, and the steps it had run
 * are lost with it.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const MACHINE = "machine"

type Requires = Action.Requirement<"ci/job/Checkout" | "ci/job/Step" | "ci/job/Release">

/**
 * The `ci/job` flow: checkout, each step, release. It never fails: a machine
 * that never answers settles the job `failed`.
 *
 * @category flows
 * @since 1.0.0-rc.17
 */
export const CiJob = Flow.make("ci/job", {
  description: "Run one CI job on its own machine: check out the commit, run each step in order, and settle an " +
    "outcome, passed, failed, cancelled or skipped.",
  capabilities: ["sandbox:job"],
  modelInvocable: false,
  payload: { target: Target, job: Job },
  success: Result,
  // Captured, so the body has a stable identity wherever the run is driven, a child run on another host included.
  body: Node.capture(
    { checkout: Checkout.name, step: RunStep.name, release: Release.name, machine: MACHINE },
    ({ job, target }: { readonly target: Target; readonly job: Job }) =>
      job.steps.reduce<Node.Node<Result, MachineUnavailable, Requires>>(
        (chain, _, index) =>
          chain.pipe(Node.bindPlanned(Node.capture(
            { step: RunStep.name, index, target, job },
            function(this: { readonly index: number; readonly target: Target; readonly job: Job }, sofar) {
              return RunStep.call({ target: this.target, job: this.job, index: this.index, sofar })
            }
          ))),
        Checkout.call({ target, job })
      ).pipe(
        Node.bindPlanned(Node.capture(
          { release: Release.name, target, job },
          function(this: { readonly target: Target; readonly job: Job }, result) {
            return Release.call({ target: this.target, job: this.job, result })
          }
        )),
        // A machine that never answered fails the job, and is let go all the same.
        Node.catch({
          onFailure: Node.capture(
            { release: Release.name, target, job, machine: MACHINE },
            function(this: { readonly target: Target; readonly job: Job; readonly machine: string }) {
              const result: Result = {
                outcome: "failed",
                steps: [{ name: this.machine, outcome: "failed", exitCode: null }]
              }
              return Release.call({ target: this.target, job: this.job, result })
            }
          )
        })
      )
  )
})

// Reserve room for all 32 outcome rows inside RunInspection's 16 KiB value.
// Bound encoded JSON bytes, including escapes, instead of raw string length.
const outputText = (text: string) => {
  const bytes = (length: number) => new TextEncoder().encode(JSON.stringify(textPrefix(text, length))).length
  let low = 0, high = Math.min(text.length, 4096)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (bytes(mid) <= 4096) low = mid
    else high = mid - 1
  }
  return textPrefix(text, low)
}

const refOf = ({ machine, name }: Job): JobRef => machine === undefined ? { name } : { name, machine }

const machine = Effect.gen(function*() {
  return yield* Machine
})

/**
 * The implementations of `ci/job`'s actions over the host's {@link Machine}.
 *
 * @category layers
 * @since 1.0.0-rc.17
 */
export const layer = Layer.mergeAll(
  Checkout.toLayer(({ job, target }) =>
    Effect.flatMap(machine, (m) => m.checkout(target, refOf(job), job)).pipe(
      Effect.map((exact): Result => {
        const outcome = exact ? "passed" : "failed"
        return { outcome, steps: [{ name: CHECKOUT, outcome, exitCode: null }] }
      }),
      Effect.catchTag(
        "@smthrs/sandbox/CiJob/CheckoutRefused",
        ({ checkoutFailure, checkoutForge, checkoutHttpStatus, checkoutTransportCause, exitCode }) =>
          Effect.succeed<Result>({
            outcome: "failed",
            steps: [{
              name: CHECKOUT,
              outcome: "failed",
              exitCode,
              checkoutFailure,
              ...(checkoutTransportCause === undefined ? {} : { checkoutTransportCause }),
              ...(checkoutTransportCause === "http_status" && checkoutHttpStatus !== undefined
                ? { checkoutHttpStatus }
                : {}),
              ...(checkoutForge === undefined ? {} : { checkoutForge })
            }]
          })
      )
    )
  ),
  RunStep.toLayer(({ index, job, sofar, target }) => {
    const step = job.steps[index]!
    // Each action's own sealed outcome owns its output. Carry only outcome
    // metadata forward so earlier verbose commands cannot clip later records.
    const prior = sofar.steps.map(({ output: _, ...row }) => row)
    if (sofar.outcome !== "passed") {
      return Effect.succeed<Result>({
        outcome: sofar.outcome,
        steps: [...prior, { name: step.name, outcome: "skipped", exitCode: null }]
      })
    }
    return Effect.flatMap(machine, (m) => m.run(target, refOf(job), index, step)).pipe(
      Effect.map(({ exitCode, timedOut, output }): Result => {
        const outcome = exitCode === 0 && !timedOut ? "passed" : "failed"
        const stdout = output === undefined ? "" : outputText(output.stdout)
        const stderr = output === undefined ? "" : outputText(output.stderr)
        return {
          outcome,
          steps: [...prior, {
            name: step.name,
            outcome,
            exitCode: timedOut ? null : exitCode,
            ...(output === undefined
              ? {}
              : {
                output: {
                  stdout,
                  stderr,
                  truncated: output.truncated || stdout !== output.stdout || stderr !== output.stderr
                }
              })
          }]
        }
      })
    )
  }),
  Release.toLayer(({ job, result, target }) =>
    Effect.flatMap(machine, (m) => m.release(target, refOf(job))).pipe(Effect.as(result))
  )
)

/**
 * The key job `index`'s result has in {@link Graph}'s success: its position,
 * since a job's name may hold a dot.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const key = (index: number): string => `job${index}`

/**
 * What a job settles when a job it needs didn't pass: `skipped`, with no
 * machine and no step.
 *
 * @category constants
 * @since 1.0.0-rc.17
 */
export const SKIPPED: Result = { outcome: "skipped", steps: [] }

/**
 * Each job's wave: 0 for a job with no needs, else one past its latest need's.
 * {@link Jobs} has every need before its job, so one pass settles every wave.
 */
const wavesOf = (jobs: ReadonlyArray<Job>): ReadonlyArray<ReadonlyArray<number>> => {
  const wave = new Map<string, number>()
  const waves: Array<Array<number>> = []
  jobs.forEach((job, index) => {
    const at = Math.max(-1, ...(job.needs ?? []).map((need) => wave.get(need)!)) + 1
    wave.set(job.name, at)
    ;(waves[at] ??= []).push(index)
  })
  return waves
}

/**
 * The `ci/graph` flow: a whole job graph on one target, in waves. Every job of
 * a wave starts at once as a `ci/job` child; the next wave starts when this
 * one has settled. A job whose need didn't pass settles {@link SKIPPED}
 * without a machine, and so do its own dependents. It settles each job's
 * result under {@link key}, and never fails: a job's failure is its result.
 *
 * @category flows
 * @since 1.0.0-rc.17
 */
export const Graph = Flow.make("ci/graph", {
  description: "Run a CI job graph on one commit in waves: every job whose needs settled starts at once on its own " +
    "machine, and a job whose need didn't pass is skipped.",
  capabilities: ["sandbox:job"],
  modelInvocable: false,
  payload: { target: Target, jobs: Jobs },
  success: Schema.Record(Schema.String, Result),
  body: Node.capture(
    { job: CiJob.name, skipped: SKIPPED },
    ({ jobs, target }: { readonly target: Target; readonly jobs: ReadonlyArray<Job> }) => {
      const waves = wavesOf(jobs)
      return waves.slice(1).reduce<Node.Node<Readonly<Record<string, Result>>>>(
        (settled, wave) =>
          settled.pipe(Node.bindPlanned(Node.capture(
            {
              job: CiJob.name,
              target,
              wave: wave.map((index) => ({
                key: key(index),
                job: jobs[index]!,
                // A job past the first wave has needs: that's what put it there.
                needs: jobs[index]!.needs!.map((need) => key(jobs.findIndex((job) => job.name === need)))
              }))
            },
            function(this: {
              readonly target: Target
              readonly wave: ReadonlyArray<
                { readonly key: string; readonly job: Job; readonly needs: ReadonlyArray<string> }
              >
            }, results) {
              const members: Record<string, Node.Node<Result>> = { prior: Node.succeed(results) as never }
              for (const { job, key, needs } of this.wave) {
                members[key] = Node.succeed(results).pipe(Node.branch({
                  if: Node.capture({ needs }, function(this: { readonly needs: ReadonlyArray<string> }, done) {
                    return this.needs.every((need) => done[need]!.outcome === "passed")
                  }),
                  then: Node.capture({ job: CiJob.name, target: this.target, run: job }, function(this: {
                    readonly target: Target
                    readonly run: Job
                  }) {
                    return CiJob.child({ target: this.target, job: this.run })
                  }),
                  else: Node.capture({ skipped: SKIPPED }, function(this: { readonly skipped: Result }) {
                    return Node.succeed(this.skipped)
                  })
                }))
              }
              return Node.all(members).pipe(Node.map(({ prior, ...wave }) => ({ ...prior, ...wave }) as never))
            }
          ))),
        Node.all(
          Object.fromEntries(waves[0]!.map((index) => [key(index), CiJob.child({ target, job: jobs[index]! })]))
        ) as never
      )
    }
  )
})

/**
 * A job a repository's flow declares: `make(name, { steps, machine?, needs? })`,
 * then `.call(target)` inside the flow's body starts it alone as a `ci/job`
 * child run; {@link Graph} runs many with their needs.
 *
 * @category constructors
 * @since 1.0.0-rc.17
 */
export const make = (
  name: string,
  options: {
    readonly steps: ReadonlyArray<Step>
    readonly machine?: string
    readonly needs?: ReadonlyArray<string>
  }
) => {
  const job: Job = {
    name,
    steps: options.steps,
    ...(options.machine === undefined ? {} : { machine: options.machine }),
    ...(options.needs === undefined ? {} : { needs: options.needs })
  }
  return {
    job,
    call: (target: Target) => CiJob.child({ target, job })
  }
}
