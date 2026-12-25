// Settles an ambiguous flow request with concrete A/B examples before the flow is saved (IDEA-023 pilot).
//
// Smithers drafts a flow with up to five free-text questions, each carrying the default it assumed
// (apps/mvp/src/features/flows-ui/instructions.ts). Here the drafter offers candidate readings instead, and each
// question shows one example with what two of them would do. A question is asked only when the answer changes an
// effect. Everything is a preview: effects are data, and nothing here performs one.
//
// Run: `bun test pilots/ab-examples` and `bun pilots/ab-examples/replay.ts`.

export type Facts = Readonly<Record<string, string | number | boolean>>
/** A call to an app flow, by its registry name. */
export interface Effect {
  readonly flow: string
  readonly args: Readonly<Record<string, string | number>>
}
export interface Example {
  readonly id: string
  readonly text: string
  readonly facts: Facts
}
/** One way to read the request. The first reading offered is the drafter's default. */
export interface Reading {
  readonly id: string
  readonly instructions: string
  readonly run: (facts: Facts) => ReadonlyArray<Effect>
}
export interface Question {
  readonly example: Example
  readonly a: ReadonlyArray<Effect>
  readonly b: ReadonlyArray<Effect>
}
export type Answer = "a" | "b" | "neither"
export interface Answered extends Question {
  readonly answer: Answer
}
export type Outcome =
  /** The readings left do the same on every example, so the flow may be saved. */
  | { readonly status: "ready"; readonly reading: Reading; readonly asked: ReadonlyArray<Answered> }
  /** No reading fits, or some still differ after the last question: nothing may be saved. */
  | { readonly status: "needs_you"; readonly asked: ReadonlyArray<Answered> }

export const MAX_AB_QUESTIONS = 3

/** Registry flows (apps/mvp/src/flows/registry.vibe) a person's flow may call that write to GitHub. */
export const EXTERNAL: ReadonlySet<string> = new Set([
  "issue/create",
  "issue/comment",
  "branch/publish",
  "branch/update",
])

const keyOf = (effect: Effect): string =>
  JSON.stringify([effect.flow, Object.entries(effect.args).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))])
/** Effects compared as a multiset: order doesn't matter, repeats do. */
export const signature = (effects: ReadonlyArray<Effect>): string => effects.map(keyOf).sort().join("\n")

/** External writes in `actual` that `expected` doesn't have, counting repeats. */
export const unintendedWrites = (actual: ReadonlyArray<Effect>, expected: ReadonlyArray<Effect>): number => {
  const wanted = expected.map(keyOf)
  return actual.filter((effect) => {
    if (!EXTERNAL.has(effect.flow)) return false
    const at = wanted.indexOf(keyOf(effect))
    if (at >= 0) wanted.splice(at, 1)
    return at < 0
  }).length
}

/** The question that leaves the fewest readings on average; undefined when no example tells them apart. */
export const nextQuestion = (readings: ReadonlyArray<Reading>, examples: ReadonlyArray<Example>): Question | undefined => {
  let best: { readonly question: Question; readonly score: number; readonly external: boolean } | undefined
  for (const example of examples) {
    const groups = new Map<string, { effects: ReadonlyArray<Effect>; count: number }>()
    for (const reading of readings) {
      const effects = reading.run(example.facts)
      const key = signature(effects)
      const group = groups.get(key)
      if (group === undefined) groups.set(key, { effects, count: 1 })
      else group.count++
    }
    if (groups.size < 2) continue
    // The sort is stable, so a tie keeps the drafter's order and its default is shown first.
    const [a, b, ...rest] = [...groups.values()].sort((x, y) => y.count - x.count)
    const score = [a!.count, b!.count, rest.reduce((sum, group) => sum + group.count, 0)]
      .reduce((sum, count) => sum + count * count, 0)
    const external = [...a!.effects, ...b!.effects].some((effect) => EXTERNAL.has(effect.flow))
    if (best === undefined || score < best.score || (score === best.score && external && !best.external)) {
      best = { question: { example, a: a!.effects, b: b!.effects }, score, external }
    }
  }
  return best?.question
}

/** Asks at most `MAX_AB_QUESTIONS`, keeping the readings each answer agrees with. */
export const clarify = (
  readings: ReadonlyArray<Reading>,
  examples: ReadonlyArray<Example>,
  answer: (question: Question) => Answer,
): Outcome => {
  const asked: Array<Answered> = []
  let left = readings
  while (left.length > 0) {
    const question = nextQuestion(left, examples)
    if (question === undefined) return { status: "ready", reading: left[0]!, asked }
    if (asked.length === MAX_AB_QUESTIONS) break
    const given = answer(question)
    asked.push({ ...question, answer: given })
    const a = signature(question.a)
    const b = signature(question.b)
    left = left.filter((reading) => {
      const does = signature(reading.run(question.example.facts))
      return given === "a" ? does === a : given === "b" ? does === b : does !== a && does !== b
    })
  }
  return { status: "needs_you", asked }
}

export const describe = (effects: ReadonlyArray<Effect>): string =>
  effects.length === 0
    ? "do nothing"
    : effects.map(({ flow, args }) => `${flow} ${Object.entries(args).map(([k, v]) => `${k}=${v}`).join(" ")}`).join("; ")

/** The question in the shape a Smithers draft row already holds; it blocks, because no default is known to work. */
export const toDraftQuestion = (question: Question) => ({
  text: `${question.example.text} A: ${describe(question.a)}. B: ${describe(question.b)}. Which one, or neither?`,
  assumed: "",
  blocking: true,
})

/** The settled instructions, with the examples the person confirmed. */
export const settledInstructions = (outcome: Extract<Outcome, { status: "ready" }>): string =>
  [
    outcome.reading.instructions,
    ...outcome.asked.flatMap((q) =>
      q.answer === "neither" ? [] : [`Example: ${q.example.text} Then: ${describe(q.answer === "a" ? q.a : q.b)}.`]
    ),
  ].join("\n")
