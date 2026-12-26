/**
 * Random agent scripts against a small world, with an oracle that shares no
 * code with the engine: plain JavaScript that runs the script once, one call
 * at a time, with nothing going wrong. Whatever fails, crashes or is
 * rewritten along the way, a run must leave the world the oracle leaves and
 * return what the oracle returns.
 *
 * A run may restart because something it was told is no longer certain, and a
 * recovery may ask for other work than the first script did. No clean run is
 * comparable to those, so every case is also checked against the record of
 * what really happened: each write once, nothing changed on the word of a
 * journal that was out of date, and nothing believed at the end that is untrue.
 */
import type * as EngineModule from "../src/engine.ts"
import type { Footprint } from "../src/footprint.ts"
import { type Event, type Journal, memory } from "../src/journal.ts"

export type Random = () => number

/** A small seeded generator (mulberry32), so every counterexample is one number. */
export const seeded = (seed: number): Random => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const pick = <A>(random: Random, from: ReadonlyArray<A>): A => from[Math.floor(random() * from.length)]!

export interface Block {
  readonly text: string
  readonly uses: ReadonlySet<string>
}

export interface Program {
  readonly blocks: ReadonlyArray<Block>
}

const registers = ["r0", "r1", "r2", "r3", "r4", "r5"]

/** One run of dependent steps over the resources it was given, leaving its last value in `out`. */
const steps = (random: Random, own: ReadonlyArray<string>, tag: string): string => {
  const lines = [`let v = "${tag}"`]
  const size = 1 + Math.floor(random() * 4)
  for (let i = 0; i < size; i++) {
    const k = pick(random, own)
    lines.push(pick(random, [
      `v = await ctx.call("get", { k: "${k}" })`,
      `await ctx.call("set", { k: "${k}", v: "${tag}${i}" + v.length })`,
      `v = await ctx.call("get", { k: "${k}" }); await ctx.call("set", { k: "${k}", v: v + "+" })`,
      `v = await ctx.call("add", { k: "${k}", v: "${tag}" })`,
      `v = await ctx.call("move", { k: "${k}", to: "${pick(random, own)}" })`,
      `await ctx.call("post", { c: "${k}", m: v })`,
      `await ctx.call("post", { c: "${k}", m: "${tag}" })`,
      // Issued together on one resource: they still happen in the order they were issued.
      `[v] = await Promise.all([ctx.call("get", { k: "${k}" }), ctx.call("set", { k: "${k}", v: "${tag}${i}" })])`,
      `[, v] = await Promise.all([ctx.call("add", { k: "${k}", v: "${tag}" }), ctx.call("get", { k: "${k}" })])`
    ]))
  }
  return `${lines.join("; ")}; return v`
}

export const program = (random: Random): Program => {
  const blocks: Array<Block> = []
  const size = 2 + Math.floor(random() * 5)
  for (let i = 0; i < size; i++) {
    const roll = random()
    if (roll < 0.15) {
      blocks.push({ text: `out.push(await ctx.call("all", {}))`, uses: new Set(registers) })
    } else if (roll < 0.5) {
      const own = [pick(random, registers), pick(random, registers)]
      blocks.push({
        text: `out.push(await (async () => { ${steps(random, own, `s${i}`)} })())`,
        uses: new Set(own)
      })
    } else {
      // Branches never share a resource, so the script has no race and the oracle is the only right answer.
      const pool = [...registers].sort(() => random() - 0.5)
      const lanes = 2 + Math.floor(random() * 2)
      const own = Array.from({ length: lanes }, (_, lane) => pool.slice(lane * 2, lane * 2 + 2))
      blocks.push({
        text: `out.push(await Promise.all([${
          own.map((mine, lane) => `(async () => { ${steps(random, mine, `p${i}${lane}`)} })()`).join(", ")
        }]))`,
        uses: new Set(own.flat())
      })
    }
  }
  return { blocks }
}

/** The script keeps its own log, in the order it asked: what it asked for, what it was told, and what it knew by then. */
export const scriptOf = ({ blocks }: Program): string =>
  `const out = [], log = [], real = ctx.call
let heard = 0
{
  const ctx = {
    call: async (name, payload) => {
      const line = { name, payload, knew: heard }
      log.push(line)
      line.told = await real(name, payload)
      line.heard = heard++
      return line.told
    }
  }
${blocks.map((block) => `  ${block.text}`).join("\n")}
}
return done({ out: out.map((x) => JSON.stringify(x)).sort(), log })`

/** The same work in another order: blocks that share a resource keep theirs. */
export const shuffled = (random: Random, { blocks }: Program): Program => {
  const order = [...blocks]
  for (let n = 0; n < order.length * 3; n++) {
    const i = Math.floor(random() * (order.length - 1))
    const [a, b] = [order[i], order[i + 1]]
    if (a !== undefined && b !== undefined && ![...a.uses].some((use) => b.uses.has(use))) [order[i], order[i + 1]] = [b, a]
  }
  return { blocks: order }
}

/** The same work, looking twice: extra reads of a step's own resources, whose answers it ignores. */
export const curious = (random: Random, { blocks }: Program): Program => ({
  blocks: blocks.map(({ text, uses }) => ({
    text: text.split("(async () =>").map((lane) => {
      const own = [...lane.matchAll(/[kc]: "(r\d)"/g)].map((match) => match[1]!)
      return lane.replaceAll(/; (?=await ctx|v = await|\[)/g, (gap) =>
        random() < 0.3 ? `; await ctx.call("get", { k: "${pick(random, own)}" })${gap}` : gap)
    }).join("(async () =>"),
    uses
  }))
})

/** Other work: some of it dropped, the rest in any order. */
export const revised = (random: Random, { blocks }: Program): Program => ({
  blocks: [...blocks].sort(() => random() - 0.5).filter(() => random() < 0.7)
})

export interface World {
  readonly state: Map<string, string>
  readonly posts: Map<string, Array<string>>
}

const emptyWorld = (): World => ({ state: new Map(registers.map((k) => [k, ""])), posts: new Map() })

const act = (world: World, name: string, { k, v, c, m, to }: Record<string, string>): string => {
  if (name === "get") return world.state.get(k!) ?? ""
  if (name === "all") return registers.map((r) => world.state.get(r)).join("|")
  if (name === "set") return world.state.set(k!, v!) && "ok"
  if (name === "add") {
    world.state.set(k!, `${world.state.get(k!)}${v}`)
    return world.state.get(k!)!
  }
  if (name === "move") {
    const moved = world.state.get(k!)!
    world.state.set(k!, "")
    world.state.set(to!, `${world.state.get(to!)}${moved}`)
    return world.state.get(to!)!
  }
  world.posts.set(c!, [...world.posts.get(c!) ?? [], m!])
  return "posted"
}

const effects: Record<string, (p: any) => Footprint> = {
  get: ({ k }) => ({ reads: [`/r/${k}`], writes: [], tier: "sealed" }),
  all: () => ({ reads: ["/r/**"], writes: [], tier: "sealed" }),
  set: ({ k }) => ({ reads: [], writes: [`/r/${k}`], tier: "compensable" }),
  add: ({ k }) => ({ reads: [`/r/${k}`], writes: [`/r/${k}`], tier: "compensable" }),
  move: ({ k, to }) => ({ reads: [`/r/${k}`, `/r/${to}`], writes: [`/r/${k}`, `/r/${to}`], tier: "compensable" }),
  post: ({ c }) => ({ reads: [], writes: [`/post/${c}`], tier: "irreversible" })
}

/** The reference: no engine, no journal, no concurrency, no failures. */
export const oracle = async (
  script: string,
  state: ReadonlyMap<string, string> = emptyWorld().state
): Promise<{ readonly state: string; readonly posts: World["posts"]; readonly value: unknown }> => {
  const world: World = { state: new Map(state), posts: new Map() }
  let line: Promise<unknown> = Promise.resolve()
  const ctx = { call: (name: string, payload: any) => (line = line.then(() => act(world, name, payload))) }
  const body = new Function("ctx", "done", `return (async () => {\n${script}\n})()`)
  const { out } = await body(ctx, (result: unknown) => result)
  return { state: JSON.stringify([...world.state]), posts: world.posts, value: out }
}

export interface Faults {
  /** The live call that fails after the last crash, and how: nothing happened, unknown, or the answer was lost. */
  readonly fail?: { readonly nth: number; readonly how: "refused" | "unknown" | "lost" } | undefined
  /** The run dies once the journal holds this many events. */
  readonly crashes: ReadonlyArray<number>
}

/** One thing that really happened. */
interface Happened {
  readonly name: string
  readonly payload: Record<string, string>
  readonly answer: string
  /** The registers just after it. */
  readonly state: ReadonlyMap<string, string>
}

export interface Report {
  readonly world: World
  readonly history: ReadonlyArray<Happened>
  /** How much had happened when the last attempt began, and whether any attempt was a restart. */
  readonly began: number
  readonly restarted: boolean
  readonly value: { readonly out: unknown; readonly log: ReadonlyArray<Line> } | undefined
  readonly result: EngineModule.Result
  /** Changes asked for again with an id the world had already honoured. */
  readonly repeats: number
  readonly stats: EngineModule.Stats
  readonly events: ReadonlyArray<Event>
}

interface Line {
  readonly name: string
  readonly payload: Record<string, string>
  readonly told: string
  /** Its place in the order answers arrived, and how many had arrived when it was asked. */
  readonly heard: number
  readonly knew: number
}

/** Runs the engine through the given faults until it finishes. */
export const trial = async (
  engine: typeof EngineModule,
  random: Random,
  author: (recovering: boolean) => string,
  faults: Faults
): Promise<Report> => {
  const world = emptyWorld()
  const history: Array<Happened> = []
  let began = 0
  let restarted = false
  const honoured = new Map<string, string>()
  let calls = 0
  let repeats = 0
  let life = 0
  const stats: EngineModule.Stats = { live: 0, reused: 0, authored: 0 }
  const toolsFor = (alive: () => boolean): Array<EngineModule.Tool> =>
    Object.keys(effects).map((name) => ({
      name,
      description: name,
      capabilities: [],
      effects: effects[name],
      run: async (payload, call) => {
        const nth = calls++
        for (let ticks = Math.floor(random() * 5); ticks > 0; ticks--) await new Promise((next) => setImmediate(next))
        if (!alive()) throw new Error("dead")
        const how = life > faults.crashes.length && faults.fail?.nth === nth ? faults.fail.how : undefined
        if (how === "refused") throw new engine.NotApplied("refused")
        if (how === "unknown") throw new Error("connection reset")
        // Many services ignore ids. Then only an answer lost on the way, or a crash, can excuse doing a thing twice.
        const known = faults.crashes.length > 0 || faults.fail?.how === "lost" ? honoured.get(call.id) : undefined
        if (known !== undefined) {
          repeats++
          return known
        }
        const answer = act(world, name, payload)
        if (name !== "get" && name !== "all") {
          honoured.set(call.id, answer)
          history.push({ name, payload, answer, state: new Map(world.state) })
        }
        if (how === "lost") throw new Error("timed out")
        return answer
      }
    }))

  let events: ReadonlyArray<Event> = []
  for (const limit of [...faults.crashes, Infinity]) {
    const mine = ++life
    calls = 0
    let alive = true
    let die = (): void => {}
    const died = new Promise<undefined>((resolve) => {
      die = () => {
        alive = false
        resolve(undefined)
      }
    })
    const inner = memory(events)
    const journal: Journal = {
      events: inner.events,
      append: async (event) => {
        // A dead process writes nothing more; failing here only lets the abandoned run free what it holds.
        if (alive && inner.events.length >= limit) die()
        if (!alive) throw new Error("dead")
        if (event.t === "attempt") {
          began = history.length
          restarted ||= event.why === "restart"
        }
        // Durable a moment later, as a disk is.
        const at = await inner.append(event)
        await new Promise((next) => setImmediate(next))
        return at
      }
    }
    const result = await Promise.race([
      engine.run({ goal: "g", tools: toolsFor(() => alive && life === mine), author: async (context) => author(context.some((line) => line.startsWith("[call_failed]"))), journal }),
      died
    ])
    events = [...inner.events]
    if (result === undefined) continue
    for (const field of ["live", "reused", "authored"] as const) stats[field] += result.stats[field]
    return {
      world, history, began, restarted, value: result._tag === "Done" ? result.value as any : undefined, result, repeats,
      stats, events
    }
  }
  throw new Error("unreachable")
}

export const fenced = (script: string): string => `\`\`\`\`flow\n${script}\n\`\`\`\``

export interface Case {
  readonly seed: number
  /** The script that finished. */
  readonly script: string
  /** It asks for other work than the first one did. */
  readonly revised: boolean
  /** What the first script would have asked for, had nothing gone wrong. */
  readonly first: Line[]
  readonly report: Report
  readonly faults: Faults
}

const linesOf = async (script: string): Promise<Line[]> => {
  const world = emptyWorld()
  const body = new Function("ctx", "done", `return (async () => {\n${script}\n})()`)
  let line: Promise<unknown> = Promise.resolve()
  const call = (name: string, payload: any) => (line = line.then(() => act(world, name, payload)))
  return (await body({ call }, (result: unknown) => result)).log
}

/** One seeded case: a program, a failure, up to two crashes, and a recovery script that may be a rewrite. */
export const run = async (engine: typeof EngineModule, seed: number): Promise<Case> => {
  const random = seeded(seed)
  const first = program(random)
  const script = scriptOf(first)
  const calls = script.split("ctx.call(").length - 1
  const faults: Faults = {
    fail: random() < 0.85
      ? { nth: Math.floor(random() * random() * calls), how: pick(random, ["refused", "unknown", "lost"] as const) }
      : undefined,
    crashes: random() < 0.5
      ? []
      : Array.from({ length: 1 + Math.floor(random() * 2) }, () => 1 + Math.floor(random() * (calls + 4))).sort((a, b) =>
        a - b
      )
  }
  const rewrite = pick(random, [(_: Random, same: Program) => same, shuffled, curious, revised])
  const second = scriptOf(rewrite(random, first))
  const report = await trial(engine, random, (recovering) => fenced(recovering ? second : script), faults)
  const rewritten = report.events.some((event) => event.t === "rejected")
  return {
    seed, script: rewritten ? second : script, revised: rewritten && rewrite === revised, first: await linesOf(script),
    report, faults
  }
}

const isWrite = ({ name }: { readonly name: string }): boolean => name !== "get" && name !== "all"

/** What a line of the log says a register holds, if it says anything. */
const believed = ({ name, payload, told }: Line, k: string): string | undefined =>
  name === "all"
    ? told.split("|")[registers.indexOf(k)]
    : payload.to === k
    ? told
    : payload.k !== k
    ? undefined
    : name === "move"
    ? ""
    : name === "set"
    ? payload.v
    : told

/** Checks that hold for every run, against what really happened. */
const broken = ({ began, history, restarted, value, world }: Report, first: Line[], failed: boolean): string | undefined => {
  const { log } = value!
  // Every write the script was told about really happened, each its own time.
  const lineOf = new Map<number, number>()
  for (let i = log.length - 1; i >= 0; i--) {
    const { name, payload, told } = log[i]!
    if (!isWrite(log[i]!)) continue
    const at = history.findLastIndex((one, at) =>
      !lineOf.has(at) && one.name === name && one.answer === told && JSON.stringify(one.payload) === JSON.stringify(payload)
    )
    if (at === -1) return `told that ${name} ${JSON.stringify(payload)} gave ${told}, which never happened`
    lineOf.set(at, i)
  }
  // Nothing irreversible happened more often than some script asked for it.
  const posts = (lines: ReadonlyArray<{ name: string; payload: unknown }>) => {
    const counts = new Map<string, number>()
    for (const { name, payload } of lines) {
      if (name === "post") counts.set(JSON.stringify(payload), (counts.get(JSON.stringify(payload)) ?? 0) + 1)
    }
    return counts
  }
  const asked = posts(log)
  const before = failed ? posts(first) : new Map<string, number>()
  for (const [post, times] of posts(history)) {
    // A script that was restarted may have posted something it no longer asks for.
    const most = Math.max(asked.get(post) ?? 0, before.get(post) ?? 0, restarted ? 1 : 0)
    if (times > most) return `posted ${post} ${times} times, asked for ${most}`
  }
  for (const k of registers) {
    // The script never changed anything on the word of a journal that was out of date.
    for (let at = began; at < history.length; at++) {
      const acting = lineOf.get(at)
      if (acting === undefined || history[at]!.name === "post") continue
      const known = log.findLastIndex((line) => line.heard < log[acting]!.knew && believed(line, k) !== undefined)
      if (known === -1) continue
      const state = at === 0 ? "" : history[at - 1]!.state.get(k)
      const writer = history.findLastIndex((one, i) => i < at && (one.payload.k === k || one.payload.to === k))
      if (believed(log[known]!, k) !== state && !((lineOf.get(writer) ?? -1) > known)) {
        return `changed ${JSON.stringify(history[at]!.payload)} believing ${k} was ${
          JSON.stringify(believed(log[known]!, k))
        } when it was ${JSON.stringify(state)}`
      }
    }
    // What it last knew is how things are.
    const last = log.findLast((line) => believed(line, k) !== undefined)
    if (last !== undefined && believed(last, k) !== world.state.get(k)) {
      return `ended believing ${k} is ${JSON.stringify(believed(last, k))}, but it is ${JSON.stringify(world.state.get(k))}`
    }
  }
  return undefined
}

/** What is wrong with a finished case, or nothing. */
export const wrong = async ({ first, report, revised, script }: Case): Promise<string | undefined> => {
  if (report.value === undefined) return `ended with ${JSON.stringify(report.result)}`
  const failed = report.events.some((event) => event.t === "rejected")
  const found = broken(report, first, failed)
  if (found !== undefined || revised || report.restarted) return found
  const { posts, state, value } = await oracle(script)
  const got = [JSON.stringify([...report.world.state]), [...report.world.posts].sort(), report.value.out]
  const wanted = [state, [...posts].sort(), value]
  return JSON.stringify(got) === JSON.stringify(wanted)
    ? undefined
    : `got ${JSON.stringify(got)} instead of ${JSON.stringify(wanted)}`
}
