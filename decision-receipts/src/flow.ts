/**
 * `decision-receipts/run`: read a decision, work from it, then act on it.
 *
 * - `Read` resolves the topic's live decision (or a pinned one) and records a
 *   receipt naming the record and its digest.
 * - `Work` stands in for the slow step that runs between reading and acting.
 * - `Act` re-reads the store and checks the receipt immediately before its
 *   write. It withholds the write when the decision was superseded or the
 *   records are ambiguous, and stamps the receipt into the artifact otherwise.
 *
 * `audit` checks finished artifacts later, against the store as it is then.
 */
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Store from "./store.ts"

const implementationVersion = "decision-receipts/v1"

export const Receipt = Schema.Struct({
  decisionId: Schema.String,
  topic: Schema.String,
  digest: Schema.String
})

export const Standing = Schema.Union([
  Schema.Struct({ status: Schema.Literal("current") }),
  Schema.Struct({ status: Schema.Literal("edited") }),
  Schema.Struct({ status: Schema.Literal("superseded"), by: Schema.String }),
  Schema.Struct({ status: Schema.Literal("ambiguous"), reason: Schema.String })
])

export const Input = {
  run: Schema.String,
  topic: Schema.String,
  /** Read this record even if it has been superseded, as a plan that cites a decision by number does. */
  pinned: Schema.NullOr(Schema.String)
}

export const Result = Schema.Struct({
  acted: Schema.Boolean,
  receipt: Schema.NullOr(Receipt),
  standing: Schema.NullOr(Standing)
})
export type Result = typeof Result.Type

export class RecordsUnusable extends Schema.TaggedError<RecordsUnusable>()("decision-receipts/RecordsUnusable", {
  message: Schema.String
}) {}

const attempt = <A>(body: () => A) =>
  Effect.try({ try: body, catch: (error) => new RecordsUnusable({ message: String(error) }) })

const ReadOutput = Schema.Struct({ text: Schema.String, receipt: Schema.NullOr(Receipt) })

export const Read = Action.make("decision-receipts/read", {
  implementationVersion,
  payload: Input,
  success: ReadOutput,
  error: RecordsUnusable,
  nondeterministic: true
})

export const Work = Action.make("decision-receipts/work", {
  implementationVersion,
  payload: { run: Schema.String, text: Schema.String },
  success: Schema.String,
  nondeterministic: true
})

export const Act = Action.make("decision-receipts/act", {
  implementationVersion,
  payload: { run: Schema.String, output: Schema.String, receipt: Schema.NullOr(Receipt) },
  success: Result,
  error: RecordsUnusable,
  nondeterministic: true
})

export const Run = Flow.make("decision-receipts/run", {
  description: "Act on a decision only while it still holds.",
  payload: Input,
  success: Result,
  error: RecordsUnusable,
  body: Node.capture({ implementationVersion }, (input) =>
    Read.call(input).pipe(
      Node.bindPlanned(Node.capture({ run: input.run }, (read) =>
        Work.call({ run: input.run, text: read.text }).pipe(
          Node.bindPlanned(Node.capture({ run: input.run }, (output) =>
            Act.call({ run: input.run, output, receipt: read.receipt })
          ))
        )
      ))
    ))
})

export interface Options {
  /** Directory of decision records. */
  readonly decisions: (run: string) => string
  /** Directory artifacts are written to. */
  readonly artifacts: string
  /** The work between reading and acting. */
  readonly work: (run: string, text: string) => Effect.Effect<string>
  /** `false` reads and acts without receipts: the overhead comparison's control arm. */
  readonly receipts?: boolean
}

interface Artifact {
  readonly run: string
  readonly output: string
  readonly receipt: Store.Receipt | null
}

const save = (directory: string, artifact: Artifact) => {
  mkdirSync(directory, { recursive: true })
  const target = join(directory, `${artifact.run}.json`)
  writeFileSync(`${target}.tmp`, `${JSON.stringify(artifact)}\n`)
  renameSync(`${target}.tmp`, target)
}

export const handlers = (options: Options) => {
  const receipts = options.receipts ?? true
  return [
    Read.toLayer(({ run, topic, pinned }) =>
      attempt(() => {
        const store = Store.load(options.decisions(run))
        const record = pinned === null ? Store.current(store, topic) : store.get(pinned)
        if (record === undefined) throw new Error(`record ${pinned} is missing`)
        return { text: record.text, receipt: receipts ? Store.receiptFor(record) : null }
      }), { implementationVersion }),
    Work.toLayer(({ run, text }) => options.work(run, text), { implementationVersion }),
    Act.toLayer(({ run, output, receipt }) =>
      attempt(() => {
        const standing = receipt === null ? null : Store.check(Store.load(options.decisions(run)), receipt)
        const acted = standing === null || standing.status === "current" || standing.status === "edited"
        if (acted) save(options.artifacts, { run, output, receipt })
        return { acted, receipt, standing }
      }), { implementationVersion })
  ] as const
}

/** Every finished artifact with a receipt, and whether its decision still holds. */
export const audit = (
  options: Pick<Options, "artifacts" | "decisions">
): ReadonlyArray<{ readonly run: string; readonly receipt: Store.Receipt; readonly standing: Store.Standing }> =>
  readdirSync(options.artifacts).filter((name) => name.endsWith(".json")).sort().flatMap((name) => {
    const artifact = JSON.parse(readFileSync(join(options.artifacts, name), "utf8")) as Artifact
    return artifact.receipt === null ? [] : [{
      run: artifact.run,
      receipt: artifact.receipt,
      standing: Store.check(Store.load(options.decisions(artifact.run)), artifact.receipt)
    }]
  })

/** A receipt is stale when the action resting on it must not be trusted without review. */
export const stale = (standing: Store.Standing): boolean =>
  standing.status === "superseded" || standing.status === "ambiguous"
