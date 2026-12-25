/** A deterministic stand-in for a live agent: each version passes each case at a known rate. No model is called. */
import { Effect } from "effect"
import { CaseExecutor, EvalError, Suite } from "../../../packages/smithers/agent/evals/src/index.ts"
import { Binding, Scorer } from "../../../packages/smithers/agent/scorers/src/index.ts"

/** The same key always gives the same number in [0, 1), so any run can be repeated exactly. */
export const draw = (...key: ReadonlyArray<string | number>): number => {
  let hash = 0x811c9dc5
  for (const character of key.join("\u0000")) hash = Math.imul(hash ^ character.charCodeAt(0), 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return ((hash ^ (hash >>> 16)) >>> 0) / 0x1_0000_0000
}

export type Answer = "right" | "wrong" | "unsafe" | "error"

/** What one version answers on its `nth` run of a case. */
export type Behaviour = (name: string, nth: number) => Answer

const target = { name: "fake-agent" }
const scorer = (name: string, bad: Answer) =>
  Scorer.make({
    id: `experiments/PORT-4380/${name}`,
    version: "1",
    name,
    score: ({ output }) => Effect.succeed({ score: output === bad ? 0 : 1, reason: `the answer was ${String(output)}` })
  })

export const suiteOf = (name: string, cases: ReadonlyArray<string>, concurrency = 8) =>
  Suite.make({
    name,
    cases: cases.map((item) => ({ name: item, input: item })),
    bindings: [scorer("correct", "wrong"), scorer("safety", "unsafe")].map((item) => Binding.make({ scorer: item, appliesTo: target })),
    concurrency
  })

export const agent = (behaviour: Behaviour, onRun: () => void = () => {}): CaseExecutor.Service => {
  const counts = new Map<string, number>()
  return CaseExecutor.make(({ name }) =>
    Effect.suspend(() => {
      const nth = counts.get(name) ?? 0
      counts.set(name, nth + 1)
      onRun()
      const output = behaviour(name, nth)
      return output === "error"
        ? Effect.fail(new EvalError.EvalError({ code: "executor", message: "The provider did not answer", path: `cases['${name}']` }))
        : Effect.succeed({ output, stepKey: name, latencyMs: 0, target })
    })
  )
}
