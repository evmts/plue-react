/**
 * Headless build sessions for trusted workspaces. Every call re-plans the
 * current tree. A plan is a read-only explanation, never execution authority.
 * @since 1.0.0
 */

import * as Execution from "@smthrs/targets/Execution"
import * as Data from "effect/Data"
import { constVoid } from "effect/Function"
import * as Schema from "effect/Schema"
import { resolve } from "node:path"
import { type CiFlags, type CiPlan, judgeExecution, receiptOf, runCi, type RuntimeConfig } from "./Cli.ts"
import * as Parts from "./internal/Parts.ts"
import * as Reporter from "./Reporter.ts"

export { withRequestTiming } from "./internal/Parts.ts"

/**
 * Progress from one headless build request.
 *
 * @category models
 * @since 1.0.0
 */
export type Event =
  | { readonly type: "begin"; readonly run: Reporter.RunStart }
  | { readonly type: "started"; readonly label: string }
  | {
    readonly type: "finished"
    readonly label: string
    readonly status: Execution.TargetStatus
    readonly durationMs: number
  }
  | { readonly type: "summary"; readonly receipt: Execution.Receipt }

/**
 * Targets and options for a fresh plan or execution.
 *
 * @category models
 * @since 1.0.0
 */
export interface Request extends Omit<CiFlags, "plan" | "workspace" | "cache"> {
  readonly targets: ReadonlyArray<string>
  readonly cache?: boolean
  readonly signal?: AbortSignal
  readonly onEvent?: (event: Event) => void
}

/**
 * Portable plan with placement details for remote execution.
 *
 * @category models
 * @since 1.0.0
 */
export type Plan = Execution.Plan & Pick<CiPlan, "remote">

/**
 * One trusted checkout with at most one active request.
 *
 * @category models
 * @since 1.0.0
 */
export interface Session {
  readonly plan: (request: Request) => Promise<Plan>
  readonly run: (request: Request) => Promise<Execution.Receipt>
  readonly close: () => Promise<void>
}

class BuildRequestRefused
  extends Data.TaggedError("smithers-build/BuildRequestRefused")<{ readonly message: string }>
{}

const quiet: Reporter.Terminal = { isTTY: false, columns: undefined, write: constVoid }

/**
 * Reuse host configuration without sharing mutable request data. A session has
 * one active request. Closing aborts it and waits for the executor's cleanup.
 * @category constructors
 * @since 1.0.0
 */
export const open = ({ workspace, ...host }: RuntimeConfig & { readonly workspace: string }): Session => {
  const root = resolve(workspace)
  const lifetime = new AbortController()
  const environment = { ...(host.environment ?? process.env) }
  let active: Promise<void> | undefined
  function invoke(request: Request, plan: true): Promise<Plan>
  function invoke(request: Request, plan: false): Promise<Execution.Receipt>
  async function invoke(request: Request, plan: boolean): Promise<Plan | Execution.Receipt> {
    lifetime.signal.throwIfAborted()
    if (active !== undefined) throw new BuildRequestRefused({ message: "Build session already has an active request" })
    const { targets, onEvent, signal, cache = true, ...flags } = request
    if (!targets.length) throw new BuildRequestRefused({ message: "Specify at least one build target" })
    const combined = AbortSignal.any([lifetime.signal, ...host.signal ? [host.signal] : [], ...signal ? [signal] : []])
    combined.throwIfAborted()
    const reporter: Reporter.Reporter = {
      ...Reporter.silent(host.stderr ?? quiet),
      begin: (run) => onEvent?.({ type: "begin", run }),
      targetStarted: (label) => onEvent?.({ type: "started", label }),
      targetFinished: ({ label, status, durationMs }) => onEvent?.({ type: "finished", label, status, durationMs })
    }
    const pending = Promise.withResolvers<void>()
    active = pending.promise
    try {
      Parts.commandBegan()
      const outcome = await runCi([...targets], { ...flags, workspace: root, plan, cache }, {
        stdout: quiet,
        stderr: quiet,
        ...host,
        environment: { ...environment },
        signal: combined
      }, reporter)
      combined.throwIfAborted()
      if ("ok" in outcome) {
        const receipt = Schema.decodeUnknownSync(Execution.Receipt)(
          receiptOf(judgeExecution(outcome, request.knownRed))
        )
        onEvent?.({ type: "summary", receipt })
        return receipt
      }
      const explanation = Execution.planOfPrinted(outcome)
      return outcome.remote === undefined ? explanation : { ...explanation, remote: outcome.remote }
    } finally {
      reporter.close()
      active = undefined
      pending.resolve()
    }
  }
  return {
    plan: (request) => Parts.withRequestTiming(() => invoke(request, true)),
    run: (request) => Parts.withRequestTiming(() => invoke(request, false)),
    close: async () => {
      lifetime.abort()
      await active
    }
  }
}
