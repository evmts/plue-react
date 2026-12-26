/** The pilot as a durable Smithers flow: one recorded step per page visit, then one step that judges them. */
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node, type Planned } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { analyze } from "./analyze.ts"
import { launch, measure } from "./measure.ts"
import { cases, schedule } from "./protocol.ts"
import { Run } from "./record.ts"

const implementationVersion = "visible-worker-latency/v1"

export const Request = Schema.Struct({
  /** Directory for the raw page records and the report. */
  out: Schema.String,
  interactions: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1023 })),
  seed: Schema.Number.check(Schema.isUint32())
})

export class PilotFailed extends Schema.TaggedError<PilotFailed>()("PilotFailed", { message: Schema.String }) {}

/** A raw record on disk, held to the digest the step returned. */
export const Receipt = Schema.Struct({ file: Schema.String, sha256: Schema.String })
export const Verdict = Schema.Struct({
  outcome: Schema.Literals(["go", "kill", "inconclusive"]),
  report: Receipt
})

const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, PilotFailed> =>
  Effect.tryPromise({ try: run, catch: (error) => new PilotFailed({ message: String(error) }) })

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const save = async (file: string, value: unknown): Promise<typeof Receipt.Type> => {
  const text = `${JSON.stringify(value)}\n`
  await writeFile(file, text)
  return { file, sha256: sha256(text) }
}

/** Reads a raw record back, refusing one that changed since it was measured. */
export const load = async (receipt: typeof Receipt.Type): Promise<Run> => {
  const text = await readFile(receipt.file, "utf8")
  if (sha256(text) !== receipt.sha256) throw new Error(`${receipt.file} changed after it was measured`)
  return Schema.decodeUnknownSync(Run)(JSON.parse(text))
}

/** One page visit in a fresh browser. */
export const Measure = Action.make("visible-worker-latency/measure", {
  implementationVersion,
  payload: {
    ...Request.fields,
    case: Schema.String,
    repeat: Schema.Number,
    /** The visit before this one. Naming it here is what stops the engine running both at once. */
    after: Schema.NullOr(Receipt)
  },
  success: Receipt,
  error: PilotFailed,
  nondeterministic: true
})

export const Judge = Action.make("visible-worker-latency/judge", {
  implementationVersion,
  payload: { out: Schema.String, runs: Schema.Array(Receipt) },
  success: Verdict,
  error: PilotFailed
})

export const actions = Layer.merge(
  Measure.toLayer((request) =>
    attempt(async () => {
      const chosen = cases.find(({ name }) => name === request.case)
      if (chosen === undefined) throw new Error(`unknown case ${request.case}`)
      await mkdir(request.out, { recursive: true })
      const browser = await launch()
      try {
        const run = await measure(browser, {
          case: chosen,
          repeat: request.repeat,
          interactions: request.interactions,
          seed: request.seed + cases.indexOf(chosen) * 100 + request.repeat
        })
        return await save(join(request.out, `${request.case}-${request.repeat}.json`), run)
      } finally {
        await browser.close()
      }
    }), { implementationVersion }),
  Judge.toLayer(({ out, runs }) =>
    attempt(async () => {
      const report = analyze(await Promise.all(runs.map(load)))
      return { outcome: report.outcome, report: await save(join(out, "report.json"), report) }
    }), { implementationVersion })
)

const flow = Flow.make("visible-worker-latency", {
  description: "Compare INP with captured-frame latency for a canvas drawn by a worker.",
  capabilities: ["fs:read:**", "fs:write:**", "proc:spawn:chromium *"],
  effects: { reads: ["fixture/**"], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  modelInvocable: false,
  payload: Request,
  success: Verdict,
  error: PilotFailed,
  body: Node.capture({ implementationVersion }, (request) => {
    const visits = schedule()
    type Ref = Planned.Planned<typeof Receipt.Type>
    const from = (index: number, done: ReadonlyArray<Ref>): Node.Node<
      typeof Verdict.Type,
      PilotFailed,
      Action.Requirement<"visible-worker-latency/measure"> | Action.Requirement<"visible-worker-latency/judge">
    > => {
      const visit = visits[index]
      if (visit === undefined) return Judge.call({ out: request.out, runs: done })
      return Node.bindPlanned(
        Measure.call({ ...request, ...visit, after: done.at(-1) ?? null }),
        Node.capture({ index }, (receipt: Ref) => from(index + 1, [...done, receipt]))
      )
    }
    return from(0, [])
  })
})
export default flow

/** The flow and its steps, ready for a host. */
export const registration = Interpreter.layer(flow).pipe(
  Layer.provideMerge(actions),
  Layer.provideMerge(Action.layerImplementations)
)
