/**
 * `runs why`: diagnose why a run rebuilt, what changed, where the first
 * failure was, or why a run is waiting.
 *
 * Mounted on the existing `runs` group by {@link appendWhyCommand}. Read-only.
 *
 * @since 1.0.0
 */

import { Control } from "@smthrs/control"
import { Effect } from "effect"
import { Cli, z } from "incur"
import * as CliError from "../CliError.ts"
import * as Globals from "../commands/Globals.ts"
import * as Why from "../diagnosis/Why.ts"
import * as WhyRender from "../diagnosis/WhyRender.ts"
import * as BoundedEvents from "../internal/BoundedEvents.ts"
import * as Bridge from "./ControlBridge.ts"
import * as Presentation from "./Presentation.ts"

const questions = ["why-rebuild", "what-changed", "first-failure", "why-waiting"] as const

const unknownRun = (runId: string) =>
  new CliError.Refused({ fault: "user", code: "run_not_found", message: `Unknown run ${runId}` })

const whyArgs = z.object({ run: z.string().min(1).describe("Target run ID") })

const whyOptions = Bridge.connectionOptions.extend({
  base: z.string().optional().describe("Baseline run ID (required for why-rebuild and what-changed)"),
  question: z.enum(questions).default("why-rebuild").describe(
    "why-rebuild | what-changed | first-failure | why-waiting"
  )
})

type WhyOptions = z.output<typeof whyOptions>

/**
 * Adds `why` to the `runs` command group.
 * @category constructors
 * @since 1.0.0
 */
export const appendWhyCommand = (cli: Cli.Cli, runtime: Bridge.Runtime = {}): Cli.Cli => {
  const commands = Cli.toCommands.get(cli)!
  commands.set("why", {
    description: "Diagnose why a run rebuilt, what changed, where the first failure was, or why it is waiting",
    mcp: { annotations: { readOnlyHint: true } },
    args: whyArgs,
    options: whyOptions,
    run: (c: Presentation.Failing & { args: { run: string }; options: WhyOptions }) =>
      Presentation.guard(c, async () => {
        const question = c.options.question as Why.Question
        const targetRunId = c.args.run

        if (!Bridge.hasRecords(c.options, runtime)) {
          await Bridge.project(
            Globals.guard({ environment: runtime.environment ?? process.env }),
            c.options,
            runtime
          )
          throw unknownRun(targetRunId)
        }

        if (question === "why-waiting") {
          return Bridge.read(
            Effect.gen(function*() {
              const control = yield* Control.Control
              const page = yield* control.list({ _tag: "runs", filters: { runId: targetRunId } })
              const run = page._tag === "runs" ? page.items.find((row) => row.runId === targetRunId) : undefined
              if (run === undefined) throw unknownRun(targetRunId)
              return Why.diagnoseWhyWaiting({
                runId: run.runId,
                flowId: run.flowId,
                status: run.status,
                waitingReason: run.waitingReason
              })
            }),
            c.options,
            runtime
          )
        }

        if (question === "first-failure") {
          return Bridge.read(
            Effect.gen(function*() {
              const control = yield* Control.Control
              const page = yield* control.list({ _tag: "runs", filters: { runId: targetRunId } })
              const run = page._tag === "runs" ? page.items.find((row) => row.runId === targetRunId) : undefined
              if (run === undefined) throw unknownRun(targetRunId)
              const limits = { operation: "runs why first-failure", subject: run.runId }
              const events = yield* BoundedEvents.collect(
                control.watch({ runId: run.runId, follow: false }),
                limits
              )
              return Why.diagnoseFirstFailure(events, { runId: run.runId, flowId: run.flowId })
            }),
            c.options,
            runtime
          )
        }

        const baseRunId = c.options.base
        if (baseRunId === undefined) {
          throw new CliError.Refused({
            fault: "user",
            code: "missing_base",
            message: `--base <run-id> is required for ${question}`
          })
        }

        if (baseRunId === targetRunId) {
          throw new CliError.Refused({
            fault: "user",
            code: "same_run",
            message: "Base and target must be different runs"
          })
        }

        return Bridge.read(
          Effect.gen(function*() {
            const control = yield* Control.Control
            const [basePage, targetPage] = yield* Effect.all([
              control.list({ _tag: "runs", filters: { runId: baseRunId } }),
              control.list({ _tag: "runs", filters: { runId: targetRunId } })
            ])
            const base = basePage._tag === "runs" ? basePage.items.find((row) => row.runId === baseRunId) : undefined
            const target = targetPage._tag === "runs"
              ? targetPage.items.find((row) => row.runId === targetRunId)
              : undefined
            if (base === undefined) throw unknownRun(baseRunId)
            if (target === undefined) throw unknownRun(targetRunId)

            if (base.flowId !== target.flowId) {
              throw new CliError.Refused({
                fault: "user",
                code: "flow_mismatch",
                message: `Base flow ${base.flowId} differs from target flow ${target.flowId}`
              })
            }

            const limits = { operation: "runs why", subject: `${base.runId} vs ${target.runId}` }
            const [baseEvents, targetEvents] = yield* Effect.all([
              BoundedEvents.collect(control.watch({ runId: base.runId, follow: false }), limits),
              BoundedEvents.collect(control.watch({ runId: target.runId, follow: false }), limits)
            ])

            const baseInfo = {
              runId: base.runId,
              flowId: base.flowId,
              executionDigest: base.executionDigest
            }
            const targetInfo = {
              runId: target.runId,
              flowId: target.flowId,
              executionDigest: target.executionDigest
            }

            return question === "what-changed"
              ? Why.diagnoseWhatChanged(baseEvents, targetEvents, baseInfo, targetInfo)
              : Why.diagnoseRebuild(baseEvents, targetEvents, baseInfo, targetInfo)
          }),
          c.options,
          runtime
        )
      }, {
        next: Presentation.runs(),
        render: (result: Why.Diagnosis | Why.SingleRunDiagnosis) => ({
          human: "diffs" in result ? WhyRender.render(result) : WhyRender.renderSingle(result)
        })
      })
  })
  return cli
}
