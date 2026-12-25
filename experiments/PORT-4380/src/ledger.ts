/**
 * The record of one decision: a header naming the question, then one line per finished batch.
 *
 * The verdict is recomputed from these lines, never stored. Running again continues the same evidence instead of taking
 * a fresh draw, which is what makes "run it again until it is green" pointless.
 */
import { Effect, Schema } from "effect"
import { appendFileSync, existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs"
import { type Batch, commit, open, type Options, type Outcome, plan, type State } from "./session.ts"

export class LedgerError extends Schema.TaggedError<LedgerError>()("experiments/PORT-4380/LedgerError", {
  message: Schema.String
}) {}

/** The question a ledger answers. `old` and `next` name the exact versions compared, such as a commit or a digest. */
export interface Question {
  readonly suite: string
  readonly old: string
  readonly next: string
  readonly options: Options
}

// A bigger budget is the same question asked for longer; anything else is a different question.
const header = ({ next, old, options: { budget: _, ...rest }, suite }: Question): string =>
  JSON.stringify({ format: 1, suite, old, next, ...rest })

interface Line {
  readonly batch: Batch
  readonly outcomes: ReadonlyArray<Outcome>
}

const attempt = <A>(run: () => A): Effect.Effect<A, LedgerError> =>
  Effect.try({ try: run, catch: (cause) => new LedgerError({ message: cause instanceof Error ? cause.message : String(cause) }) })

/** Rebuilds the state from ledger text, refusing a batch the plan did not ask for: an edited or reordered record. */
export const replay = (question: Question, text: string): State => {
  const [first, ...lines] = text.split("\n").filter((line) => line !== "")
  if (first !== header(question)) throw new Error("This ledger answers a different question: use a new file")
  const state = open(question.options)
  for (const [index, line] of lines.entries()) {
    const { batch, outcomes } = JSON.parse(line) as Line
    // The budget only says when to stop, so a record made under a larger one still replays.
    const asked = plan({ ...state, options: { ...state.options, budget: Number.MAX_SAFE_INTEGER } })
    if (JSON.stringify(asked) !== JSON.stringify(batch)) throw new Error(`Ledger line ${index + 2} is not the batch that was due`)
    commit(state, batch, outcomes)
  }
  return state
}

/** Opens a ledger file, dropping a last line that was cut off mid-write: that batch was never booked. */
export const resume = (question: Question, path: string | undefined): Effect.Effect<State, LedgerError> =>
  attempt(() => {
    if (path === undefined) return open(question.options)
    if (!existsSync(path) || readFileSync(path).length === 0) {
      const state = open(question.options)
      writeFileSync(path, `${header(question)}\n`)
      return state
    }
    const bytes = readFileSync(path)
    const whole = bytes.lastIndexOf(10) + 1
    const state = replay(question, bytes.subarray(0, whole).toString("utf8"))
    if (whole < bytes.length) truncateSync(path, whole)
    return state
  })

export const append = (path: string | undefined, batch: Batch, outcomes: ReadonlyArray<Outcome>): Effect.Effect<void, LedgerError> =>
  attempt(() => {
    if (path !== undefined) appendFileSync(path, `${JSON.stringify({ batch, outcomes } satisfies Line)}\n`)
  })
