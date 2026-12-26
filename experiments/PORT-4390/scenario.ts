/**
 * What one agent run looks like to loopdiff: the model's replies, the host it
 * ran under, and how its flows answer. A scenario is plain JSON, so a run can
 * be generated, read out of a journal, shrunk, printed and pasted.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

/** One statement of a cell. Closed on purpose: a shrinker can drop or simplify any of them. */
export type Op =
  | { readonly op: "call"; readonly flow: string; readonly input: Json; readonly at?: "base" | "pin"; readonly show?: boolean; readonly check?: boolean }
  | { readonly op: "print"; readonly text: string; readonly lines?: number }
  | { readonly op: "bind"; readonly name: string; readonly value: Json }
  | { readonly op: "use"; readonly name: string }
  | { readonly op: "pin" }
  | { readonly op: "throw"; readonly text: string }
  | { readonly op: "garbage" }
  | { readonly op: "justify"; readonly text: string }
  | { readonly op: "park"; readonly reason: string; readonly text: string }
  /** `when` guards the answer: on the last call having passed, or only on it having answered. */
  | { readonly op: "done"; readonly text: string; readonly when?: "passed" | "answered" }

/** One model reply: fences of statements, or the raw text a journal kept. */
export type Turn = { readonly fences: ReadonlyArray<ReadonlyArray<Op>> } | { readonly reply: string }

export interface Host {
  readonly maxFrames: number
  /** Zero leaves the read-only discipline off. */
  readonly readOnlyCap: number
  /** The host can carry a question to a person. */
  readonly approvals: boolean
  /** The host measures its workspace around each frame. */
  readonly observes: boolean
  /** The host can pin a tree for `ctx.base` and `ctx.checkpoint()`. */
  readonly pins: boolean
}

/** One recorded call, the answer it got, and the tree it left behind when it moved one. */
export interface Answer {
  readonly flow: string
  readonly input: Json
  readonly tree?: string
  readonly value: Json
  readonly ok: boolean
  readonly message?: string
}

/** Recorded answers, in the order the run made its calls, and the tree it opened on. */
export interface Tape {
  readonly answers: ReadonlyArray<Answer>
  readonly opened: string
}

export interface Scenario {
  readonly id: string
  /** `agent` drives the loop; `typed` drives it as one `AgentAction` step with an output schema. */
  readonly entry: "agent" | "typed"
  readonly task: string
  readonly host: Host
  readonly turns: ReadonlyArray<Turn>
  readonly tape?: Tape
}

/** The smallest host: the shrinker's target, and what a pasted case starts from. */
export const plainHost: Host = { maxFrames: 6, readOnlyCap: 0, approvals: false, observes: false, pins: false }

const js = JSON.stringify

/** One statement as cell source. `n` keeps the names of two statements apart. */
const statement = (op: Op, n: string): string => {
  switch (op.op) {
    case "call": {
      const at = op.at === "base" ? ", { at: ctx.base }" : op.at === "pin" ? ", { at: pinned }" : ""
      const called = op.check === true
        ? `verification = { flow: ${js(op.flow)}, input: ${js(op.input)} }\nvar r${n} = await ctx.call(verification.flow, verification.input${at})`
        : `var r${n} = await ctx.call(${js(op.flow)}, ${js(op.input)}${at})`
      return `${called}\nvar last = r${n}${op.show === false ? "" : `\nconsole.log(r${n})`}`
    }
    case "print":
      return op.lines === undefined
        ? `console.log(${js(op.text)})`
        : `console.log(Array.from({ length: ${op.lines} }, (_, i) => ${js(op.text)} + "." + i + "z some output on this line").join("\\n"))`
    case "bind":
      return `var ${op.name} = ${js(op.value)}`
    case "use":
      return `console.log("${op.name}", typeof ${op.name} === "undefined" ? "gone" : ${op.name})`
    case "pin":
      return `var pinned = await ctx.checkpoint()\nconsole.log(pinned.ok === false ? pinned.error.code : "pinned")`
    case "throw":
      return `throw new Error(${js(op.text)})`
    case "garbage":
      return `const = (`
    case "justify":
      return `ctx.justify(${js(op.text)})`
    case "park":
      return `ctx.park(${js(op.reason)}, ${js(op.text)})`
    case "done":
      return `${op.when === "passed" ? "if (last && last.exitCode === 0) " : op.when === "answered" ? "if (last) " : ""}ctx.done(${js(op.text)})`
  }
}

/** The whole assistant message for one turn. Past the script's end the model gives up in one fixed sentence. */
export const reply = (scenario: Scenario, index: number): string => {
  const turn = scenario.turns[index]
  if (turn === undefined) return "```cell\nctx.done(\"script ended\")\n```"
  if ("reply" in turn) return turn.reply
  if (turn.fences.length === 0) return "I would rather talk about it first."
  const declares = turn.fences.some((ops) => ops.some((op) => op.op === "call" && op.check === true))
  return turn.fences.map((ops, fence) => {
    const body = ops.map((op, at) => statement(op, `${index}_${fence}_${at}`)).join("\n")
    return "```cell\n" + (declares && fence === 0 ? "var verification\n" : "") + body + "\n```"
  }).join("\n\n")
}

/** A seeded generator (mulberry32): the corpus is a number, not a file. */
export const random = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (below: number): number => Math.floor(next() * below)
  const pick = <A>(from: ReadonlyArray<A>): A => from[int(from.length)]!
  const chance = (p: number): boolean => next() < p
  const weighted = <A>(from: ReadonlyArray<readonly [number, A]>): A => {
    let left = next() * from.reduce((sum, [weight]) => sum + weight, 0)
    for (const [weight, value] of from) if ((left -= weight) < 0) return value
    return from[from.length - 1]![1]
  }
  return { int, pick, chance, weighted }
}

/** Commands shaped like the ones agents run: a suite, one file of it, one test of it, a tree query, a bad probe. */
const checks = [
  "pytest tests", "pytest tests/test_cart.py", "pytest tests/test_cart.py::test_total",
  "pytest tests/test_cart.py::test_empty", "pytest tests/test_tax.py", "python -m pytest tests/test_tax.py -k rounding"
]
const commands = [...checks, "git status --porcelain", "git diff", "grep -n total src/cart.py", "pytest tests/test_missing.py", "sed -i s/a/b/ src/cart.py"]
const files = ["src/cart.py", "src/tax.py", "tests/test_cart.py"]

/** One generated run. The same seed is the same run, whatever version of the loop reads it. */
export const generate = (seed: number): Scenario => {
  const r = random(seed)
  let marks = 0
  /** A word nothing else prints, so a prompt can be asked whether it arrived. */
  const mark = (): string => `mk${seed}n${marks++}z`
  const typed = r.chance(0.15)
  const names = ["alpha", "beta", "gamma"]

  const call = (): Op => {
    const at = r.weighted<"base" | "pin" | undefined>([[8, undefined], [1.5, "base"], [0.5, "pin"]])
    const where = at === undefined ? {} : { at }
    const shown = r.chance(0.7) ? {} : { show: false }
    return r.weighted<() => Op>([
      [5, () => ({ op: "call", flow: "bash", input: { command: r.pick(commands) }, ...where, ...shown, ...(r.chance(0.4) ? { check: true } : {}) })],
      [3, () => ({ op: "call", flow: "read", input: { path: r.pick(files) }, ...where, ...shown })],
      [3, () => ({ op: "call", flow: "edit", input: { path: r.pick(files), text: mark() }, ...where, ...shown })],
      [1, () => ({ op: "call", flow: "fetch", input: { url: `https://example.invalid/${r.int(3)}` }, ...shown })],
      [0.7, () => ({ op: "call", flow: "nosuch", input: {}, ...shown })],
      [0.7, () => ({ op: "call", flow: "read", input: { wrong: mark() }, ...shown })],
      [0.6, () => ({ op: "call", flow: "dump", input: { lines: r.pick([20, 400, 3000]) }, ...shown })]
    ])()
  }
  const op = (): Op =>
    r.weighted<() => Op>([
      [8, call],
      [3, () => ({ op: "print", text: mark(), ...(r.chance(0.15) ? { lines: r.pick([5, 60, 900, 4000]) } : {}) })],
      [1.5, () => ({ op: "bind", name: r.pick(names), value: r.pick<Json>([mark(), 7, { note: mark() }, [1, 2, 3]]) })],
      [1.5, () => ({ op: "use", name: r.pick(names) })],
      [0.6, () => ({ op: "pin" })],
      [0.7, () => ({ op: "throw", text: mark() })],
      [0.3, () => ({ op: "garbage" })],
      [0.8, () => ({ op: "justify", text: `the failing line in ${r.pick(files)} is unread; read it next ${mark()}` })],
      [0.4, () => ({ op: "park", reason: r.pick(["waiting-input", "waiting-event"]), text: mark() })]
    ])()
  const finish = (): Op => ({
    op: "done",
    text: typed
      ? r.pick([`{"approved":true,"issues":[]}`, `Review: {"approved":false,"issues":["${mark()}"]} done.`, `Looks fine ${mark()}`, `{"approved":"yes"}`])
      : r.pick([`Fixed the total; pytest tests/test_cart.py passes. ${mark()}`, `Answer ${mark()}`, `Not finished: tax rounding still fails. ${mark()}`]),
    ...(r.chance(0.35) ? { when: "passed" as const } : {})
  })

  /** What agents do around an edit, for better and worse. Chance alone seldom lines these calls up. */
  const habit = (): ReadonlyArray<Turn> => {
    const [broad, narrow] = r.pick([["pytest tests/test_cart.py", "pytest tests/test_cart.py -k total"], ["pytest tests/test_tax.py", "python -m pytest tests/test_tax.py -k rounding"]] as const)
    const run = (command: string, checks = 0.8): Op => ({ op: "call", flow: "bash", input: { command }, ...(r.chance(checks) ? { check: true } : {}) })
    const edit: Op = { op: "call", flow: "edit", input: { path: r.pick(files), text: mark() } }
    return r.pick<ReadonlyArray<ReadonlyArray<Op>>>([
      [[run(broad)], [edit, run(broad)]],
      [[run(broad)], [edit, run(narrow)]],
      [[run(broad), run(narrow)]],
      [[edit, run(narrow)]],
      [[run("grep -n total src/cart.py", 0.2), run("cat src/cart.py", 0)]]
    ]).map((ops) => ({ fences: [ops] }))
  }

  const length = 1 + r.int(7)
  const turns: Array<Turn> = []
  for (let index = 0; index < length; index++) {
    if (r.chance(0.04)) {
      turns.push({ fences: [] })
      continue
    }
    // Agents repeat themselves; a repeated turn is what several controls watch for.
    if (index > 0 && r.chance(0.12)) {
      turns.push(turns[index - 1]!)
      continue
    }
    const fences = Array.from({ length: r.chance(0.15) ? 2 + r.int(3) : 1 }, () => Array.from({ length: 1 + r.int(4) }, op))
    if (index === length - 1 || r.chance(0.12)) fences[fences.length - 1]!.push(finish())
    turns.push({ fences })
  }
  if (r.chance(0.4)) turns.splice(r.int(turns.length), 0, ...habit())
  return {
    id: `gen-${seed}`,
    entry: typed ? "typed" : "agent",
    task: r.pick(["Fix the cart total. pytest tests/test_cart.py must pass.", "Why does tax rounding fail? Answer only.", "Rename the total helper."]),
    host: {
      maxFrames: r.pick([1, 3, 6, 12]),
      readOnlyCap: r.pick([0, 0, 1, 2, 3]),
      approvals: r.chance(0.2),
      observes: r.chance(0.6),
      pins: r.chance(0.5)
    },
    turns
  }
}

interface RecordedCall {
  readonly flow: string
  readonly input?: { readonly [key: string]: Json }
  readonly ok: boolean
  readonly mutates: boolean
  readonly checkpointed?: boolean
  readonly exit?: number
  readonly probe?: Json
}
interface RecordedRun {
  readonly instance: string
  readonly prompt?: string
  readonly openedOn?: string
  readonly frames: ReadonlyArray<{ readonly calls: ReadonlyArray<RecordedCall>; readonly digest: string; readonly transition: string }>
}

/** An edit's input is not in the fixtures; only that it happened, and the tree it left. */
const unrecorded = { path: "unrecorded" }

/** A command a run would name as its check, by the rule the contract teaches: it runs code and reports an exit status. */
const isCheck = (call: RecordedCall): boolean => call.exit !== undefined && /\b(python|pytest|test|tox)\b/.test(String(call.input?.["command"] ?? ""))

/**
 * The benchmark runs the harness package keeps as fixtures: real agents' calls,
 * exit codes, edits and endings. They hold no cell text, so each frame is
 * written back as one cell that makes the recorded calls and prints them.
 */
export const recorded = (path: string): ReadonlyArray<Scenario> => {
  const { journals } = JSON.parse(readFileSync(path, "utf8")) as { readonly journals: ReadonlyArray<RecordedRun> }
  const wave = path.replace(/.*\/|Journals\.json$/g, "")
  return journals.map((run, at): Scenario => {
    const opened = run.openedOn ?? run.frames[0]?.digest ?? ""
    const answers: Array<Answer> = []
    let tree = opened
    for (const frame of run.frames) {
      // The frame's closing tree belongs to its last writing call, or to its last call.
      const writer = frame.calls.findLastIndex((call) => call.mutates)
      const moves = frame.digest === tree ? -1 : writer < 0 ? frame.calls.length - 1 : writer
      for (const [place, call] of frame.calls.entries()) {
        const index = answers.length
        answers.push({
          flow: call.flow,
          input: call.input ?? unrecorded,
          ok: call.ok,
          ...(call.ok ? {} : { message: `recorded failure ${index}` }),
          ...(place === moves ? { tree: frame.digest } : {}),
          value: {
            output: `mk${at}r${index}z`,
            ...(call.exit === undefined ? {} : { exitCode: call.exit }),
            ...(call.probe === undefined ? {} : { invalidProbe: { reason: "recorded", message: "the run marked this probe invalid" } })
          }
        })
      }
      tree = frame.digest
    }
    return {
      id: `${wave}-${at}-${run.instance}`,
      entry: "agent",
      task: run.prompt ?? "Resolve the reported issue in this repository.",
      host: { maxFrames: run.frames.length + 6, readOnlyCap: 12, approvals: false, observes: true, pins: run.frames.some((frame) => frame.calls.some((call) => call.checkpointed === true)) },
      turns: run.frames.map((frame, index): Turn => ({
        fences: [[
          ...frame.calls.map((call): Op => ({
            op: "call",
            flow: call.flow,
            input: call.input ?? unrecorded,
            ...(call.checkpointed === true ? { at: "base" as const } : {}),
            ...(isCheck(call) ? { check: true } : {})
          })),
          // Guarded, as the contract teaches: the fixture does not say how the answer was written.
          ...(frame.transition === "complete" ? [{ op: "done", text: `Resolved in frame ${index}.`, ...(frame.calls.length > 0 ? { when: "answered" as const } : {}) } as const] : []),
          ...(frame.transition === "none" ? [{ op: "throw", text: `frame ${index} raised` } as const] : [])
        ]]
      })),
      tape: { opened, answers }
    }
  })
}

interface JournalEntry {
  readonly eventType: string
  readonly payload: any
}

/**
 * A run read back out of its own journal (`control.agent.*` rows): the replies
 * the model gave and the answers its flows returned, so a user's real run
 * replays without a model or a workspace. A value past the journal's own size
 * bound was never written whole, and replays as its marker.
 */
export const fromJournal = (id: string, task: string, host: Host, entries: ReadonlyArray<JournalEntry>): Scenario => {
  const turns: Array<Turn> = []
  const inputs: Array<Json> = []
  const answers: Array<Answer> = []
  let tree = "opened"
  for (const { eventType, payload } of entries) {
    const name = eventType.replace(/\.v\d+$/, "").replace(/.*\./, "")
    if (name === "model-settled") turns.push({ reply: String(payload.text) })
    if (name === "cell-call-started") inputs.push(payload.input ?? null)
    if (name === "cell-call-settled") {
      const { message, outcome, value } = payload
      answers.push({ flow: payload.flowName, input: inputs[answers.length] ?? null, ok: outcome === "success", value: value ?? null, ...(message === undefined ? {} : { message }) })
    }
    if (name === "mutation-observed" && payload.basis === "observed" && answers.length > 0) {
      if (payload.mutated === true) answers[answers.length - 1] = { ...answers[answers.length - 1]!, tree: String(payload.digest) }
      else if (tree === "opened") tree = String(payload.digest)
    }
  }
  return { id, entry: "agent", task, host, turns, tape: { opened: tree, answers } }
}

/** One step smaller, nearest to the smallest first. Every candidate is a valid scenario. */
export function* smaller(scenario: Scenario): Generator<Scenario> {
  const { turns } = scenario
  // Halves of the script first, then single turns, then fences, then statements.
  for (let size = Math.ceil(turns.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < turns.length; from += size) {
      if (turns.length > size) yield { ...scenario, turns: [...turns.slice(0, from), ...turns.slice(from + size)] }
    }
  }
  for (const [index, turn] of turns.entries()) {
    if (!("fences" in turn)) continue
    const put = (fences: ReadonlyArray<ReadonlyArray<Op>>): Scenario => ({ ...scenario, turns: turns.map((other, at) => at === index ? { fences } : other) })
    if (turn.fences.length > 1) {
      yield put([turn.fences.flat()])
      for (let at = 0; at < turn.fences.length; at++) yield put(turn.fences.filter((_, other) => other !== at))
    }
    for (const [at, ops] of turn.fences.entries()) {
      const swap = (next: ReadonlyArray<Op>): Scenario => put(turn.fences.map((other, place) => place === at ? next : other))
      if (ops.length > 1) for (let one = 0; one < ops.length; one++) yield swap(ops.filter((_, other) => other !== one))
      for (const [one, op] of ops.entries()) {
        const simpler = (next: Op): Scenario => swap(ops.map((other, place) => place === one ? next : other))
        if (op.op === "print" && op.lines !== undefined) yield simpler({ op: "print", text: op.text })
        if (op.op === "call" && op.check === true) yield simpler({ ...op, check: false })
        if (op.op === "call" && op.at !== undefined) yield simpler({ op: "call", flow: op.flow, input: op.input, ...(op.check === true ? { check: true } : {}) })
        if (op.op === "done" && op.when !== undefined) yield simpler({ op: "done", text: op.text })
      }
    }
  }
  for (const key of ["readOnlyCap", "approvals", "observes", "pins", "maxFrames"] as const) {
    if (scenario.host[key] !== plainHost[key]) yield { ...scenario, host: { ...scenario.host, [key]: plainHost[key] } }
  }
}

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex")
