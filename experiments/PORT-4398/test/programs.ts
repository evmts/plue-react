/** Random step lists, what they must do, and how fast they could possibly do it. */
import { Planned } from "@smthrs/plan"
import { Schema } from "effect"
import * as fc from "fast-check"
import * as Weave from "../src/Weave.ts"
import { actions, handlers, tools, type World } from "./support.ts"


/** One call. `from` picks an earlier step by position, counted back from this one. */
export type Op =
  | { readonly op: "write" | "append"; readonly path: string; readonly from: number; readonly ms: number }
  | { readonly op: "read"; readonly path: string; readonly ms: number }
  | { readonly op: "scan" | "clear"; readonly directory: string; readonly ms: number }
  | { readonly op: "bundle"; readonly directory: string; readonly into: string; readonly ms: number }
  | { readonly op: "choose"; readonly from: ReadonlyArray<string>; readonly ms: number }
  | { readonly op: "late"; readonly tool: "append" | "read"; readonly from: number; readonly ms: number }
  | { readonly op: "send"; readonly ms: number }

const ms = fc.integer({ min: 1, max: 40 })
const from = fc.nat({ max: 6 })

interface Shape {
  readonly paths: ReadonlyArray<string>
  readonly directories: ReadonlyArray<string>
  readonly sends: boolean
}

/** Few files, so that most steps meet: the hard case. */
export const crowded: Shape = { paths: ["a", "b", "d/x", "d/y", "d/e/z"], directories: ["d", "d/e"], sends: true }

/** Forty files in eight directories, closer to a change across a repository. */
export const roomy: Shape = {
  paths: Array.from({ length: 40 }, (_, n) => `d${n % 8}/f${n}`),
  directories: Array.from({ length: 8 }, (_, n) => `d${n}`),
  sends: false
}

export const opOver = ({ directories, paths, sends }: Shape): fc.Arbitrary<Op> => {
  const path = fc.constantFrom(...paths)
  const directory = fc.constantFrom(...directories)
  const some = fc.uniqueArray(path, { minLength: 1, maxLength: 4 })
  return fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constantFrom("write", "append"), path, from, ms }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constant("read"), path, ms }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("scan", "clear"), directory, ms }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant("bundle"), directory, into: path, ms }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant("choose"), from: some, ms }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant("late"), tool: fc.constantFrom("append", "read"), from, ms }) },
    { weight: sends ? 1 : 0, arbitrary: fc.record({ op: fc.constant("send"), ms }) }
  ) as fc.Arbitrary<Op>
}

export const op = opOver(crowded)

type Steps = Weave.Steps<typeof tools>

/** The author's code. The same function runs woven, and as a plain program. */
export const body = (ops: ReadonlyArray<Op>) => (w: Steps) => {
  const texts: Array<ReturnType<Steps["read"]>> = []
  const choices: Array<ReturnType<Steps["choose"]>> = []
  const counts: Array<ReturnType<Steps["send"]>> = []
  ops.forEach((each, index) => {
    const { ms } = each
    switch (each.op) {
      case "write":
      case "append": {
        const text = texts[texts.length - 1 - each.from] ?? `${index},`
        texts.push(w[each.op]({ path: each.path, text, ms }))
        break
      }
      case "late": {
        const path = choices[choices.length - 1 - each.from % 2]?.path ?? "a"
        texts.push(each.tool === "append" ? w.append({ path, text: `${index}!`, ms }) : w.read({ path, ms }))
        break
      }
      case "read":
        texts.push(w.read({ path: each.path, ms }))
        break
      case "scan":
        texts.push(w.scan({ directory: each.directory, ms }))
        break
      case "bundle":
        texts.push(w.bundle({ directory: each.directory, into: each.into, ms }))
        break
      case "choose":
        choices.push(w.choose({ from: each.from, ms }))
        break
      case "clear":
        counts.push(w.clear({ directory: each.directory, ms }))
        break
      case "send":
        counts.push(w.send({ text: `${index}`, ms }))
        break
    }
  })
  return { texts, choices, counts }
}

export const flow = (ops: ReadonlyArray<Op>, arrange?: Weave.Arrange) =>
  Weave.flow("random", { payload: {}, success: Schema.Unknown, tools, body: body(ops), arrange })

const handlerOf = Object.fromEntries(
  Object.entries(tools).map(([key, { action }]) => [
    key,
    handlers[Object.entries(actions).find(([, each]) => each === action)![0] as keyof typeof handlers] as any
  ])
)

export interface Call {
  readonly tool: string
  readonly payload: any
}

/** The same body as an ordinary program: each call runs to its end before the next begins. */
export const directly = (run: (w: Steps) => unknown, world: World) => {
  const calls: Array<Call> = []
  const eager = Object.fromEntries(
    Object.entries(handlerOf).map(([tool, handler]) => [tool, (payload: any) => {
      calls.push({ tool, payload })
      const { begin, end } = handler(world, payload)
      return end(begin?.())
    }])
  )
  const value = run(eager as unknown as Steps)
  return { value, files: Object.fromEntries([...world.files].sort()), sent: world.sent, calls }
}

/** What a call really touched. Written apart from `Regions`, so neither can hide the other's mistake. */
const footprint = ({ payload, tool }: Call): Record<"reads" | "writes", ReadonlyArray<string>> => {
  switch (tool) {
    case "write":
      return { reads: [], writes: [payload.path] }
    case "append":
      return { reads: [payload.path], writes: [payload.path] }
    case "read":
      return { reads: [payload.path], writes: [] }
    case "scan":
      return { reads: [payload.directory], writes: [] }
    case "bundle":
      return { reads: [payload.directory], writes: [payload.into] }
    case "clear":
      return { reads: [], writes: [payload.directory] }
    case "send":
      return { reads: [], writes: ["//outside"] }
    default:
      return { reads: [], writes: [] }
  }
}

const meet = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.some((a) => right.some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)))

export const clash = (a: Call, b: Call): boolean => {
  const [x, y] = [footprint(a), footprint(b)]
  return meet(x.writes, y.writes) || meet(x.writes, y.reads) || meet(x.reads, y.writes)
}

const inputs = (program: Weave.Program, value: unknown): ReadonlyArray<number> => {
  const reference = Planned.reference(value)
  if (reference !== undefined) return [program.steps.findIndex((step) => program.at + step.name === reference.node)]
  if (typeof value !== "object" || value === null) return []
  return Object.values(value).flatMap((each) => inputs(program, each))
}

/**
 * The least time any schedule that keeps clashing calls in order can take: when
 * each call starts, given only what truly has to come first. A call whose path
 * is computed cannot be compared with its rivals until that path exists.
 */
export const leastTime = (program: Weave.Program, calls: ReadonlyArray<Call>): number => {
  const ends: Array<number> = []
  const known: Array<number> = []
  calls.forEach((call, index) => {
    const { access, payload } = program.steps[index]!
    const given = Math.max(0, ...inputs(program, payload).map((from) => ends[from]!))
    known.push(access.late === true ? given : 0)
    const start = Math.max(
      given,
      ...calls.slice(0, index).map((earlier, before) => {
        if (call.tool === "send" || clash(earlier, call)) return ends[before]!
        const touches = [earlier, call].every((each) => each.tool !== "choose" && each.tool !== "send")
        return touches ? Math.max(known[before]!, known[index]!) : 0
      })
    )
    ends.push(start + call.payload.ms)
  })
  return Math.max(0, ...ends)
}
