// The browser host compiles the same outline as skill export to a Smithers
// plan. The engine owns dependencies, execution, fan-out and branch selection.
import { isFork } from "./site/blocks.mjs"
import { controlPlan, controlSize } from "./site/control-plan.mjs"
import { isControl } from "./site/controls.mjs"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Run = Action.make("patterns/Step", {
  payload: { id: Schema.Number, phase: Schema.String, state: Schema.String,
    parts: Schema.Record(Schema.String, Schema.String) },
  success: Schema.String,
  error: Schema.String
})

export function plan(steps, input, initialValues = {}) {
  const scope = { run: crypto.randomUUID(), implementationVersion: "play/v1" }
  let position = 0
  const bind = (source, body) => Node.bindPlanned(source, Node.capture({ ...scope, position: ++position }, body))
  const order = []
  let size = 0
  function visit(list, times = 1) {
    for (const step of list) {
      const control = isControl(step.kind) ? controlSize(step) : undefined
      const count = control?.times ?? (step.kind === "repeat" ? Number(step.limit) : 1)
      size += times * (control?.own ?? (step.lists.length ? 2 + (step.kind === "repeat" ? count : 0) : 1))
      if (size > 512) throw new Error("This run expands to more than 512 actions. Reduce the repeat limits or run a smaller section.")
      order.push(step)
      for (const child of step.lists) visit(child, times * count)
    }
  }
  visit(steps)
  function call(step, state, phase = "run", parts = {}) {
    return Run.call({ id: order.indexOf(step) + 1, phase, state, parts })
  }
  const control = controlPlan({ Node, bind, call, sequence,
    capture: (label, body) => Node.capture({ ...scope, ...label, position: ++position }, body) })
  function sequence(list, prior) {
    let result = prior
    for (const step of list) {
      const start = bind(result, state => call(step, state))
      if (isControl(step.kind)) {
        result = control(step, start)
      } else if (isFork(step.kind)) {
        result = bind(start, state => {
          const lanes = step.lists.map((items, i) => [String(i), sequence(items, Node.succeed(state))])
          return bind(Node.all(Object.fromEntries(lanes)), parts => call(step, state, "join", parts))
        })
      } else if (step.kind === "branch") {
        function choose(source, i) {
          if (i === step.lists.length - 1) return sequence(step.lists[i], source)
          return Node.branch(source, {
            if: Node.capture({ route: i }, state => JSON.parse(state).choice === i),
            then: state => sequence(step.lists[i], Node.succeed(state)),
            else: state => choose(Node.succeed(state), i + 1)
          })
        }
        result = bind(choose(start, 0), state => call(step, state, "finish"))
      } else if (step.kind === "repeat") {
        function iterate(source, remaining) {
          const body = sequence(step.lists[0], source)
          const test = bind(body, state => call(step, state, "test"))
          if (remaining <= 1) return test
          return Node.branch(test, {
            if: Node.capture({ stop: 0 }, state => JSON.parse(state).choice === 0),
            then: state => Node.succeed(state),
            else: state => iterate(Node.succeed(state), remaining - 1)
          })
        }
        result = bind(iterate(start, Number(step.limit)), state => call(step, state, "finish"))
      } else result = start
    }
    return result
  }
  const body = sequence(steps, Node.succeed(JSON.stringify({ value: input, values: { ...initialValues, input } })))
  return { body, steps: order }
}

export async function execute(steps, input, action, signal, initialValues = {}, services = Layer.empty) {
  signal.throwIfAborted()
  const compiled = plan(steps, input, initialValues)
  const program = Flow.make("patterns/Play", {
    payload: { id: Schema.String }, success: Schema.String, error: Schema.String,
    idempotencyKey: ({ id }) => id,
    body: Node.capture({ version: "v1", run: crypto.randomUUID() }, () => compiled.body)
  })
  const impl = Run.toLayer(({ id, phase, state, parts }) => Effect.contextWith(context => Effect.tryPromise({
    try: async interrupted => {
      const active = AbortSignal.any([signal, interrupted])
      active.throwIfAborted()
      const value = await action(compiled.steps[id - 1], phase, JSON.parse(state),
        parts.error === undefined ? Object.values(parts).map(part => JSON.parse(part).value) : [], active,
        effect => Effect.runPromiseWith(context)(effect, { signal: active }), parts)
      active.throwIfAborted()
      return JSON.stringify(value)
    },
    catch: e => e.message || "Step failed."
  })))
  const layer = Interpreter.layerWithImplementations(program, impl).pipe(
    Layer.provide(services),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const result = await Effect.runPromise(program.execute({ id: crypto.randomUUID() }).pipe(Effect.provide(layer)), { signal })
  return JSON.parse(result).value
}

// Both the browser and a Smithers Cloud workspace import this bundle.
import { liveRequest, definitions } from "./site/live-request.mjs"
import { run as runHumanApproval } from "./live/human-approval.ts"
import { run as runWait } from "./live/wait-for-signal.ts"
import { run as runHumanTask } from "./live/human-task.ts"
export { taskSchema, validateTriage } from "./live/human-task.ts"
import { run as runSequence } from "./live/sequence.ts"
import { run as runParallel } from "./live/parallel.ts"
import { run as runBranch } from "./live/branch.ts"
import { run as runLoop } from "./live/loop.ts"
import { run as runTask } from "./live/task.ts"
import { run as runOptionalStep } from "./live/optional-step.ts"
import { run as runTryCatchFinally } from "./live/try-catch-finally.ts"
import { run as runRetryWithBackoff } from "./live/retry-with-backoff.ts"
import { run as runTimeoutAndFallback } from "./live/timeout-and-fallback.ts"
import { run as runSubflow } from "./live/subflow.ts"
import { run as runContinueAsNew } from "./live/continue-as-new.ts"
import { run as runDurableTimer } from "./live/durable-timer.ts"
import { run as runDurableMemory } from "./live/durable-memory.ts"
import { run as runIdempotentSideEffects } from "./live/idempotent-side-effects.ts"
import { run as quorum } from "./live/quorum-k-of-n-join.ts"
import { run as hedge } from "./live/hedging-first-to-succeed.ts"
import { run as race } from "./live/race-first-to-settle.ts"
import { run as greet } from "./live/simple-workflow.ts"

import { run as runSidecarShadow } from "./live/sidecar-shadow.ts"
import { run as runLaunchReadiness } from "./live/launch-readiness.ts"
import { run as runWorkOverlap } from "./live/work-overlap.ts"
import { run as runActiveProjects } from "./live/active-projects.ts"
import { run as runVibelangDialect } from "./live/vibelang-dialect.ts"
import { run as runMeetingCommitments } from "./live/meeting-commitments.ts"
import { run as runSupportAssignment } from "./live/support-assignment.ts"
import { run as runInvoiceMatch } from "./live/invoice-match.ts"
import { run as runProspectRouting } from "./live/prospect-routing.ts"
import { run as runForecastRisk } from "./live/forecast-risk.ts"
import { run as runFlakeQuarantine } from "./live/flake-quarantine.ts"
import { run as runCanaryHealth } from "./live/canary-health.ts"
import { run as runVisualRegressions } from "./live/visual-regressions.ts"
import { run as runFlakeRepair } from "./live/flake-repair.ts"
import { run as runLocalizedScreenshots } from "./live/localized-screenshots.ts"

import { videoFlow } from "./live/video.ts"
const films = new Map(definitions.filter(d => d.film).map(d => [d.id, videoFlow(d.id, d.name)]))

export async function runCatalog(id, input, signal) {
  const request = liveRequest(id, input)
  signal?.throwIfAborted()
  const film = films.get(request.id)
  if (film) return film.run(request.input, signal)
  switch (request.id) {
    case "sidecar-shadow": return runSidecarShadow(request.input, signal)
    case "launch-readiness": return runLaunchReadiness(request.input, signal)
    case "work-overlap": return runWorkOverlap(request.input, signal)
    case "active-projects": return runActiveProjects(request.input, signal)
    case "vibelang-dialect": return runVibelangDialect(request.input, signal)
    case "meeting-commitments": return runMeetingCommitments(request.input, signal)
    case "support-assignment": return runSupportAssignment(request.input, signal)
    case "invoice-match": return runInvoiceMatch(request.input, signal)
    case "prospect-routing": return runProspectRouting(request.input, signal)
    case "forecast-risk": return runForecastRisk(request.input, signal)
    case "flake-quarantine": return runFlakeQuarantine(request.input, signal)
    case "canary-health": return runCanaryHealth(request.input, signal)
    case "visual-regressions": return runVisualRegressions(request.input, signal)
    case "flake-repair": return runFlakeRepair(request.input, signal)
    case "localized-screenshots": return runLocalizedScreenshots(request.input, signal)
    case "idempotent-side-effects": return runIdempotentSideEffects(request.input, signal)
    case "durable-memory": return runDurableMemory(request.input, signal)
    case "durable-timer": return runDurableTimer(request.input, signal)
    case "continue-as-new": return runContinueAsNew(request.input, signal)
    case "subflow": return runSubflow(request.input, signal)
    case "timeout-and-fallback": return runTimeoutAndFallback(request.input, signal)
    case "retry-with-backoff": return runRetryWithBackoff(request.input, signal)
    case "wait-for-signal": return runWait(request.input, signal)
    case "human-task": return runHumanTask(request.input, signal)
    case "human-approval": return runHumanApproval(request.input, signal)
    case "try-catch-finally": return runTryCatchFinally(request.input, signal)
    case "optional-step": return runOptionalStep(request.input, signal)
    case "task": return runTask(request.input, signal)
    case "loop": return runLoop(request.input, signal)
    case "branch": return runBranch(request.input, signal)
    case "parallel": return runParallel(request.input, signal)
    case "sequence": return runSequence(request.input, signal)
    case "quorum-k-of-n-join": return quorum(request.input, signal)
    case "hedging-first-to-succeed": return hedge(request.input, signal)
    case "race-first-to-settle": return race(request.input, signal)
    case "simple-workflow": return greet(request.input, signal)
    default: throw new Error("Unknown flow.")
  }
}
