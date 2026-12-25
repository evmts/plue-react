/** Random step lists on the real interpreter, under every arm. Usage: node bench/corpus.ts [programs] [seed] [shape] */
import * as fc from "fast-check"
import * as Weave from "../src/Weave.ts"
import { body, crowded, directly, flow, leastTime, type Op, opOver, roomy } from "../test/programs.ts"
import { run, world } from "../test/support.ts"
import { arms } from "./Arms.ts"

export const start = { a: "a0", "d/x": "x0", "d/e/z": "z0" }

export type Verdict =
  | { readonly kind: "same" | "different"; readonly ms: number }
  | { readonly kind: "refused"; readonly why: string }

/** Runs one program under one arm and compares it with the same code run as a plain program. */
export const judge = async (ops: ReadonlyArray<Op>, arrange: Weave.Arrange): Promise<Verdict> => {
  const { calls: _, ...expected } = directly(body(ops), world(start))
  const planned = flow(ops, arrange)
  try {
    // Arranging happens inside the plan phase; ask first, to tell a refusal from a failed run.
    Weave.plan(planned, {}, arrange)
  } catch (cause) {
    return { kind: "refused", why: (cause as { code?: string }).code ?? String(cause) }
  }
  const { ms, ...actual } = await run(planned, world(start))
  return { kind: JSON.stringify(sorted(actual)) === JSON.stringify(sorted(expected)) ? "same" : "different", ms }
}

const sorted = (value: unknown): unknown =>
  typeof value !== "object" || value === null || Array.isArray(value)
    ? Array.isArray(value) ? value.map(sorted) : value
    : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, each]) => [key, sorted(each)]))

const shapes = { crowded, "crowded, files only": { ...crowded, sends: false }, roomy }

const sum = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0)

if (process.argv[1] === import.meta.filename) {
  const count = Number(process.argv[2] ?? 300)
  const seed = Number(process.argv[3] ?? 4398)
  for (const [title, shape] of Object.entries(shapes)) {
    if (process.argv[4] !== undefined && process.argv[4] !== title) continue
    const programs = await fc.sample(fc.array(opOver(shape), { minLength: 12, maxLength: 12 }), { numRuns: count, seed })
    const times = programs.map((ops) => {
      const { calls } = directly(body(ops), world(start))
      return { least: leastTime(Weave.plan(flow(ops), {}), calls), alone: sum(calls.map(({ payload }) => payload.ms)) }
    })
    const alone = sum(times.map((each) => each.alone))
    const least = sum(times.map((each) => each.least))
    console.log(`\n${title}: ${count} programs of 12 calls, seed ${seed}`)
    console.log(`least possible time ${(100 * least / alone).toFixed(1)}% of one by one`)
    console.log("arm".padEnd(32), "right", "wrong", "refused", "time against one by one")
    for (const [name, arrange] of Object.entries(arms)) {
      const verdicts: Array<Verdict> = []
      for (const ops of programs) verdicts.push(await judge(ops, arrange))
      const of = (kind: Verdict["kind"]) => String(verdicts.filter((verdict) => verdict.kind === kind).length)
      const ran = verdicts.flatMap((verdict, index) =>
        verdict.kind === "refused" ? [] : [[verdict.ms, times[index]!.alone] as const]
      )
      const share = 100 * sum(ran.map(([ms]) => ms)) / sum(ran.map(([, ms]) => ms))
      const why = [...new Set(verdicts.flatMap((verdict) => verdict.kind === "refused" ? [verdict.why] : []))]
      const counts = [of("same").padStart(5), of("different").padStart(5), of("refused").padStart(7)]
      console.log(name.padEnd(32), ...counts, `${share.toFixed(1)}%`, ...why)
    }
  }
}
