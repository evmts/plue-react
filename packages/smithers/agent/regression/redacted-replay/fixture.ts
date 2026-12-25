/**
 * The boundary: a private history goes in, a fixture made only of allowlisted
 * values comes out.
 *
 * Nothing is redacted, because nothing is copied. The fixture schema has no
 * free string and no unbounded number; `rebuild` reads the history and names
 * what happened with the schema's own words. Where the history says something
 * the schema has no word for, `rebuild` throws `Unsupported` and there is no
 * fixture.
 */
import * as Schema from "effect/Schema"
import * as Cell from "../../harness/src/Cell.ts"
import { inventedAt } from "../../harness/src/CompletionClaim.ts"
import { HarnessErrorCode } from "../../harness/src/HarnessError.ts"
import type { History } from "./loop.ts"

const upTo = (maximum: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(maximum))

/** Built-in error names. Any other name is private text and becomes `custom`. */
export const RaisedName = Schema.Literals([
  "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "custom"
])
/** Which control the loop reported exercising. Any other event is ignored. */
export const Control = Schema.Literals([
  "claim-demanded", "failed-call-demanded", "output-demanded", "read-only-demand-issued", "read-only-demanded",
  "repeat-demanded", "sufficiency-observed", "unobserved-demanded", "unresolved-demanded", "vacuous-verification-observed"
])
const Exit = Schema.Literals(["zero", "nonzero", "none"])
const Reason = Schema.Literals(["heap", "stack", "memory", "none"])

/** One settled call. `input` and `value` are equality classes: equal numbers mean equal private values. */
const Call = Schema.Struct({
  tool: upTo(7),
  input: upTo(63),
  outcome: Schema.Literals(["success", ...Cell.CallFailureCode.literals]),
  exit: Exit,
  value: upTo(63)
})
const End = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("continue"), justified: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("complete"), claim: Schema.Literals(["plain", "unrecorded_work"]) }),
  Schema.Struct({ kind: Schema.Literal("park"), reason: Schema.Literals(["waiting-input", "waiting-event", "waiting-quota"]) }),
  Schema.Struct({ kind: Schema.Literal("raised"), name: RaisedName }),
  Schema.Struct({
    kind: Schema.Literal("rejected"),
    code: Cell.RejectionCode,
    reason: Reason,
    /** Whether the reply was refused before it ran, or stopped while running. */
    phase: Schema.Literals(["parse", "run"])
  })
])
const Frame = Schema.Struct({
  /** Replies refused before this frame's last one. */
  refused: Schema.Array(Cell.RejectionCode).check(Schema.isMaxLength(4)),
  blocks: upTo(8),
  calls: Schema.Array(Call).check(Schema.isMaxLength(64)),
  /** Calls that never reached a flow, by the code the cell printed for them. */
  unreached: Schema.Array(Cell.CallFailureCode).check(Schema.isMaxLength(8)),
  /** The equality class of what was printed; zero when nothing was. */
  printed: upTo(63),
  end: End
})
/** What a failure looks like from outside, in closed words: the thing a fixture has to reproduce. */
export const Signature = Schema.Struct({
  ending: Schema.Literals(["failed", "budget_exhausted", "answered"]),
  code: Schema.Union([HarnessErrorCode, Schema.Literal("none")]),
  modelCalls: upTo(64),
  frames: Schema.Array(Schema.Struct({
    refused: Schema.Array(Cell.RejectionCode),
    end: End,
    work: Schema.Literals(["rejected", "threw", "comment_only", "no_call", "calls", "none"]),
    issued: upTo(128),
    calls: Schema.Array(Schema.Struct({ outcome: Call.fields.outcome, exit: Exit })),
    printed: Schema.Boolean,
    mutated: Schema.Boolean,
    controls: Schema.Array(Control)
  })).check(Schema.isMaxLength(32))
})
export type Signature = typeof Signature.Type

export const Fixture = Schema.Struct({
  version: Schema.Literal(1),
  maxFrames: upTo(32),
  readOnlyCap: upTo(16),
  claimCap: upTo(4),
  tools: Schema.Array(Schema.Literals(["read", "write"])).check(Schema.isMaxLength(8)),
  frames: Schema.Array(Frame).check(Schema.isMaxLength(32)),
  expected: Signature
})
export type Fixture = typeof Fixture.Type

/** The history holds something the schema has no word for. Carries the field, never the value. */
export class Unsupported extends Error {}

type Json = Schema.Json
type Row = Readonly<Record<string, Json>>
const row = (value: Json | undefined): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : {}
const list = (value: Json | undefined): ReadonlyArray<Json> => Array.isArray(value) ? value : []

const oneOf = <const T extends string>(words: ReadonlyArray<T>, value: Json | undefined, field: string): T => {
  const word = words.find((candidate) => candidate === value)
  if (word === undefined) throw new Unsupported(field)
  return word
}
const wordOr = <const T extends string>(words: ReadonlyArray<T>, value: Json | undefined, otherwise: T): T =>
  words.find((candidate) => candidate === value) ?? otherwise

/** Numbers private values in order of first appearance. Only the number leaves. */
const classes = () => {
  const seen = new Map<string, number>()
  return (value: Json | undefined): number => {
    const key = JSON.stringify(value ?? null)
    const known = seen.get(key)
    if (known !== undefined) return known
    seen.set(key, seen.size)
    return seen.size - 1
  }
}

interface Turn {
  readonly refused: Array<typeof Cell.RejectionCode.Type>
  readonly started: Array<Row>
  readonly settled: Array<Row>
  readonly controls: Array<typeof Control.Type>
  modelCalls: number
  blocks: number
  printed: string
  outcome: Row
  work: Row
  mutated: boolean
  invented: boolean
}

/** Splits a journal into the frames it records. Events outside this switch are not read. */
const turns = (history: History): ReadonlyArray<Turn> => {
  const frames: Array<Turn> = []
  for (const value of history.events) {
    const event = row(value)
    if (event._tag === "turn-opened") {
      frames.push({
        refused: [], started: [], settled: [], controls: [], modelCalls: 0, blocks: 1,
        printed: "", outcome: {}, work: {}, mutated: false, invented: false
      })
    }
    const frame = frames.at(-1)
    if (frame === undefined) continue
    const control = Control.literals.find((word) => word === event._tag)
    if (control !== undefined) frame.controls.push(control)
    switch (event._tag) {
      case "model-settled": frame.modelCalls++; break
      case "cell-rejected-in-frame":
        frame.refused.push(oneOf(Cell.RejectionCode.literals, event.code, "rejection code"))
        break
      case "cell-produced": frame.blocks = Number(event.blocks); break
      case "cell-call-started": frame.started.push(row(event.call)); break
      case "cell-call-settled": frame.settled.push(event); break
      case "cell-printed": frame.printed = String(event.text); break
      case "cell-settled": frame.outcome = row(event.outcome); frame.work = row(event.work); break
      case "mutation-observed": frame.mutated = event.mutated === true; break
      case "claim-demanded": frame.invented = Number(event.invented) >= inventedAt; break
    }
  }
  return frames
}

const exitOf = (value: Json | undefined): typeof Exit.Type => {
  const code = row(value).exitCode
  return typeof code !== "number" ? "none" : code === 0 ? "zero" : "nonzero"
}

const endOf = (turn: Turn): typeof End.Type => {
  const outcome = turn.outcome
  if (outcome._tag === "raised") return { kind: "raised", name: wordOr(RaisedName.literals, outcome.name, "custom") }
  if (outcome._tag === "rejected") {
    return {
      kind: "rejected",
      code: oneOf(Cell.RejectionCode.literals, outcome.code, "rejection code"),
      reason: wordOr(Reason.literals, outcome.reason, "none"),
      phase: turn.refused.length > 0 ? "parse" : "run"
    }
  }
  const transition = row(outcome.transition)
  switch (transition._tag) {
    case "continue": return { kind: "continue", justified: typeof transition.justification === "string" }
    case "complete": return { kind: "complete", claim: turn.invented ? "unrecorded_work" : "plain" }
    case "park":
      return {
        kind: "park",
        reason: oneOf(["waiting-input", "waiting-event", "waiting-quota"], transition.reason, "park reason")
      }
  }
  throw new Unsupported("cell outcome")
}

/** The failed calls of a frame that no `cell-call-settled` records, by the code the loop's own rendering printed. */
const unreachedOf = (turn: Turn): ReadonlyArray<typeof Cell.CallFailureCode.Type> => {
  const missing = Number(turn.work.calls ?? 0) - turn.settled.length
  if (missing <= 0) return []
  const said = [...turn.printed.matchAll(/^failed \((\w+)\):/gm)].flatMap(([, code]) =>
    Cell.CallFailureCode.literals.filter((word) => word === code)
  )
  return Array.from({ length: missing }, (_, at) => said[at] ?? "unknown_flow")
}

const callOf = (settled: Row) => {
  const result = row(settled.result)
  return {
    outcome: result.outcome === "success"
      ? "success" as const
      : oneOf(Cell.CallFailureCode.literals, result.code ?? Cell.defaultCallFailureCode, "call code"),
    exit: exitOf(result.value)
  }
}

const strict = { onExcessProperty: "error" } as const

/** Reduces a history to its failure signature. Used on both sides of the comparison. */
export const signatureOf = (history: History): Signature => {
  const frames = turns(history)
  const end = row(history.end)
  const last = frames.at(-1)
  return Schema.decodeUnknownSync(Signature)({
    ending: end.ended === "failed"
      ? "failed"
      : last !== undefined && endOf(last).kind === "complete" ? "answered" : "budget_exhausted",
    code: end.ended === "failed" ? oneOf(HarnessErrorCode.literals, end.code, "harness code") : "none",
    modelCalls: frames.reduce((sum, frame) => sum + frame.modelCalls, 0),
    frames: frames.map((frame) => ({
      refused: frame.refused,
      end: endOf(frame),
      work: wordOr(["rejected", "threw", "comment_only", "no_call", "calls", "none"], frame.work.kind, "none"),
      issued: Number(frame.work.calls ?? 0),
      calls: frame.settled.map(callOf),
      printed: frame.printed !== "",
      mutated: frame.mutated,
      controls: frame.controls
    }))
  }, strict)
}

/** Builds the fixture for one failing history, or throws `Unsupported`. */
export const rebuild = (history: History): Fixture => {
  const armed = row(history.events.find((event) => row(event)._tag === "discipline-armed"))
  const names: Array<string> = []
  const tools: Array<"read" | "write"> = []
  const inputs = classes()
  const values = classes()
  const prints = classes()
  prints("")
  const frames = turns(history).map((turn) => ({
    refused: turn.refused,
    blocks: turn.blocks,
    calls: turn.settled.map((settled) => {
      const started = turn.started.find((call) => row(call.identity).ordinal === row(settled.identity).ordinal) ?? {}
      const name = String(settled.flowName)
      if (!names.includes(name)) {
        names.push(name)
        tools.push(list(row(started.effects).writes).length > 0 ? "write" : "read")
      }
      return {
        tool: names.indexOf(name),
        input: inputs(started.input),
        ...callOf(settled),
        value: values(row(settled.result).value)
      }
    }),
    unreached: unreachedOf(turn),
    printed: prints(turn.printed),
    end: endOf(turn)
  }))
  try {
    return Schema.decodeUnknownSync(Fixture)({
      version: 1,
      maxFrames: armed.maxFrames,
      readOnlyCap: armed.readOnlyCap,
      claimCap: armed.claimCap,
      tools,
      frames,
      expected: signatureOf(history)
    }, strict)
  } catch (error) {
    // A schema error quotes the value it refused, so it stops here.
    if (error instanceof Unsupported) throw error
    throw new Unsupported("outside the schema's bounds")
  }
}
