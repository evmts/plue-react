/**
 * An agent run that survives change, not only a crash.
 *
 * The loop around `story.ts`: it asks the model for a script, runs it, starts
 * every call as soon as the earlier calls it conflicts with are done, and
 * journals each answer before the script hears it. Answers reach the script
 * in journal order, so a replay after a crash is exact even though the calls
 * ran at once.
 */
import type { Attempt, Event, Journal, Observation, Why } from "./journal.ts"
import { conflicts, covers, type Footprint, within } from "./footprint.ts"
import { digest, type Json } from "./key.ts"
import { open as openRealm, type Outcome } from "./realm.ts"
import * as Story from "./story.ts"

export interface Call {
  /** Give this to the outside service as its idempotency key. It is the same after a crash and after a rewrite. */
  readonly id: string
  readonly scope: string
  /** Runs a sub-agent confined to the calling footprint. */
  readonly spawn: (goal: string, context: ReadonlyArray<string>) => Promise<Result>
}

export interface Tool extends Story.Declared {
  readonly run: (payload: any, call: Call) => Promise<unknown>
}

/** A failure that is known to have changed nothing, so nothing has to be read afresh. */
export class NotApplied extends Error {}

/** The journal belongs to a run with another goal. Pass `revise` to change the goal on purpose. */
export class Divergence extends Error {}

/** The model or the journal is out of reach. It ends the run without recording anything, so the run can resume. */
class Outage extends Error {
  readonly reason: unknown
  constructor(reason: unknown) {
    super("outage")
    this.reason = reason
  }
}

const outage = (reason: unknown): never => {
  throw reason instanceof Outage ? reason : new Outage(reason)
}

export type Result = Outcome | {
  readonly _tag: "ApprovalWait"
  readonly reason: { readonly code: "approval"; readonly message: string }
}

export interface Options {
  readonly goal: string
  readonly tools: ReadonlyArray<Tool>
  readonly author: (context: ReadonlyArray<string>) => Promise<string>
  readonly journal: Journal
  readonly authorize?: ((call: { name: string; capabilities: ReadonlyArray<string> }) => "allow" | "ask" | "deny")
  /** Tool and model calls in flight at once, across the whole tree. */
  readonly concurrency?: number
  /** Scripts the model may write per chain. */
  readonly maxAttempts?: number
  /** Live calls the whole tree may make. */
  readonly maxCalls?: number
  /** Accept a new goal, or re-examine a finished run after its tools changed. */
  readonly revise?: boolean
}

/** Counts per run, for the caller's report: `live` ran, `reused` came from the journal. */
export interface Stats {
  live: number
  reused: number
  authored: number
}

const extract = (raw: string): string | undefined => {
  const blocks = [...raw.replaceAll("\r\n", "\n").matchAll(/^(`{3,})flow\n([\s\S]*?)\n\1`*[ \t]*$/gm)]
  return blocks.length === 1 ? blocks[0]![2] : undefined
}

export const agent: Tool = {
  name: "agent",
  description: "Run a sub-agent on { goal, context?, reads, writes }. It can touch only what reads and writes name.",
  capabilities: ["proc:spawn:agent"],
  effects: (payload) => ({ reads: payload?.reads ?? ["/**"], writes: payload?.writes ?? ["/**"], tier: "compensable" }),
  run: (payload, call) => call.spawn(String(payload.goal), (payload.context ?? []).map(String))
}

const none: Footprint = { reads: [], writes: [], tier: "sealed" }
const clock: Tool = {
  name: "sys/now",
  description: "The time in epoch milliseconds",
  capabilities: [],
  effects: () => ({ ...none, external: true }),
  run: async () => Date.now()
}

const semaphore = (size: number) => {
  let free = size
  const queue: Array<() => void> = []
  return async <A>(work: () => Promise<A>): Promise<A> => {
    if (free > 0) free--
    else await new Promise<void>((resume) => queue.push(resume))
    try {
      return await work()
    } finally {
      const next = queue.shift()
      if (next === undefined) free++
      else next()
    }
  }
}

export const run = async (options: Options): Promise<Result & { readonly stats: Stats }> => {
  const { journal } = options
  const slot = semaphore(options.concurrency ?? 16)
  const stats: Stats = { live: 0, reused: 0, authored: 0 }
  const maxCalls = options.maxCalls ?? 2048

  const scopes = new Map<string, Array<Story.Entry>>()
  const logOf = (scope: string): Array<Story.Entry> => {
    let log = scopes.get(scope)
    if (log === undefined) scopes.set(scope, log = [])
    return log
  }
  journal.events.forEach((event, at) => logOf(event.scope).push({ at, event }))
  let spent = journal.events.filter((event) => event.t === "settled").length
  const append = async (event: Event): Promise<number> => {
    const entry = { at: journal.events.length, event }
    const durable = journal.append(event)
    logOf(event.scope).push(entry)
    await durable.catch(outage)
    return entry.at
  }

  const write = async (context: ReadonlyArray<string>): Promise<string> => {
    stats.authored++
    return slot(() => options.author(context)).catch(outage)
  }
  const author: Tool = {
    name: "author",
    description: "Write the next script from { context }",
    capabilities: ["model:call:author"],
    effects: () => none,
    run: async (payload) => {
      const text = extract(await write((payload?.context ?? []).map(String)))
      if (text === undefined) throw new NotApplied("the reply was not exactly one ```flow block")
      return { text }
    }
  }
  const tools = new Map([...options.tools, agent, author, clock].map((tool) => [tool.name, tool]))
  const versions = Story.versionsOf(tools.values())

  const chain = async (
    scope: string,
    goal: string,
    extra: ReadonlyArray<string>,
    bound: Footprint | undefined,
    revise: boolean
  ): Promise<Result> => {
    const log = logOf(scope)
    const last = <T extends Event["t"]>(t: T): Story.Entry<Extract<Event, { t: T }>> | undefined =>
      log.findLast((entry): entry is Story.Entry<any> => entry.event.t === t)
    const begin = (why: Why, script: string, base: number, fresh: ReadonlyArray<string>) =>
      append({ t: "attempt", scope, why, script, base, fresh, tools: versions })

    const started = last("started")
    if (started === undefined || started.event.goal !== goal) {
      if (started !== undefined && !revise) {
        throw new Divergence(`this journal belongs to a run with another goal: ${Story.clip(started.event.goal, 200)}`)
      }
      await append({ t: "started", scope, goal })
    }

    for (;;) {
      const asked = last("started")!.at
      const current = last("attempt")
      const ended = last("ended")
      if (current !== undefined && current.at > asked) {
        const over = ended !== undefined && ended.at > current.at
        const outdated = (!over || revise) && log.some(({ at, event }) =>
          at >= current.event.base && event.t === "settled" &&
          Object.keys({ [event.name]: "", ...event.used }).some((name) => current.event.tools[name] !== versions[name])
        )
        if (outdated) {
          await begin("revision", current.event.script, current.event.base, Story.unreliable(log, current.event.base))
          continue
        }
        if (over) return ended.event.outcome
        if (!log.some(({ at, event }) => at > current.at && event.t === "rejected")) {
          const waiting = await attempt(scope, current, bound)
          if (waiting !== undefined) return waiting
          continue
        }
      }

      // No script, a new goal, or a failed script: ask the model for one.
      const base = current === undefined || current.at < asked ? 0 : current.event.base
      const told = log.flatMap(({ at, event }) =>
        at >= Math.max(base, asked) && event.t === "rejected" ? [event.observation] : []
      )
      const park = told.some((observation) => observation.kind === "fuel")
        ? "the run used up its calls"
        : log.filter(({ at, event }) => at > asked && event.t === "authored").length >= (options.maxAttempts ?? 32)
        ? "the run used up its scripts"
        : undefined
      if (park !== undefined) {
        await append({ t: "ended", scope, outcome: { _tag: "Park", reason: { code: "quota", message: park } } })
        // An `ended` before any attempt has nothing to belong to, so report it from here.
        return { _tag: "Park", reason: { code: "quota", message: park } }
      }
      const context = [goal, ...extra, ...Story.receipts(log, base), ...told.slice(-32).map((o) => `[${o.kind}] ${o.message}`)]
      const key = digest(context)
      const already = log.findLast(({ at, event }) =>
        at > Math.max(current?.at ?? 0, asked) && event.t === "authored" && event.key === key
      )
      let raw: string
      if (already?.event.t === "authored") raw = already.event.raw
      else await append({ t: "authored", scope, key, raw: raw = await write(context) })
      const script = extract(raw)
      if (script === undefined) {
        const message = "the reply was not exactly one ```flow block"
        await append({ t: "rejected", scope, key, body: "", writes: [], observation: { kind: "shape", message } })
      } else {
        const why = current === undefined ? "start" : current.at < asked ? "revision" : "recovery"
        await begin(why, script, base, Story.unreliable(log, base))
      }
    }
  }

  /** Runs one attempt to its end and journals how it ended. Returns only when it is waiting for a person. */
  const attempt = async (
    scope: string,
    current: Story.Entry<Attempt>,
    bound: Footprint | undefined
  ): Promise<Result | undefined> => {
    const { base, fresh, script } = current.event
    const story = Story.open(scope, logOf(scope), current, versions)
    let stopping = false
    let waiting: Result | undefined
    let broken: { readonly error: unknown } | undefined
    let wake = (): void => {}
    interface Issued extends Story.Planned<Tool> {
      readonly at: number
    }
    const running = new Map<Issued, Promise<void>>()
    const ready: Array<{ readonly at: number; readonly id: number; readonly value: Json }> = []

    const refuse = (
      call: Issued | undefined,
      writes: ReadonlyArray<string>,
      observation: Observation
    ) => {
      stopping = true
      return append({ t: "rejected", scope, key: call?.key ?? "", body: call?.body ?? "", writes, observation })
    }

    const launch = (call: Issued): void => {
      const { body, footprint, id, key, once, payload, stem, tool } = call
      const { reads, writes } = footprint
      const before = [...running].flatMap(([other, done]) => conflicts(other.footprint, footprint) ? [done] : [])
      const work = async (): Promise<void> => {
        await Promise.all(before)
        if (stopping) return
        const capabilities = tool.capabilities ?? ["*"]
        const verdict = capabilities.length === 0 ? "allow" : options.authorize?.({ name: tool.name, capabilities })
        if (verdict === "ask") {
          stopping = true
          waiting = { _tag: "ApprovalWait", reason: { code: "approval", message: `"${tool.name}" needs approval` } }
          return
        }
        if (verdict === "deny") {
          await refuse(undefined, [], { kind: "denied", message: `"${tool.name}" is not allowed` })
          return
        }
        if (++spent > maxCalls) {
          await refuse(undefined, [], { kind: "fuel", message: `the run used its ${maxCalls} calls` })
          return
        }
        // A sub-agent keeps its own journal, so only a leaf can leave something nobody recorded.
        if (writes.length > 0 && tool !== agent) await append({ t: "began", scope, key, body, writes })
        stats.live++
        const child = `${scope === "" ? "" : `${scope}/`}${key.slice(0, 16)}`
        const context: Call = {
          id,
          scope,
          spawn: async (goal, extra) => {
            if (child.split("/").length > 4) throw new NotApplied("sub-agents are nested too deep")
            const result = await chain(child, goal, extra, footprint, true)
            if (result._tag === "ApprovalWait") {
              stopping = true
              waiting = result
            }
            return result
          }
        }
        let value: Json
        try {
          const settled = await (tool === agent || tool === author
            ? tool.run(payload, context)
            : slot(() => tool.run(payload, context)))
          value = JSON.parse(JSON.stringify(settled ?? null))
        } catch (error) {
          if (error instanceof Outage) throw error
          const message = Story.clip(`"${tool.name}" failed: ${error instanceof Error ? error.message : String(error)}`, 8192)
          await refuse(call, error instanceof NotApplied ? [] : writes, { kind: "call_failed", message })
          return
        }
        if (waiting !== undefined && tool === agent) return
        const used = tool === agent ? toolsUnder(child) : undefined
        const at = await append({
          t: "settled", scope, stem, key, body, tool: versions[tool.name]!, used, name: tool.name, payload, reads, writes,
          once, external: footprint.external === true, result: value
        })
        ready.push({ at, id: call.at, value })
      }
      running.set(
        call,
        work().catch((error) => {
          stopping = true
          broken = { error }
        }).then(() => {
          running.delete(call)
          wake()
        })
      )
    }

    const realm = await openRealm(script)
    let restart = false
    let end: ReturnType<typeof realm.step>["end"]
    try {
      const recorded: Array<{ readonly at: number; readonly id: number; readonly value: Json }> = []
      const held: Array<Issued> = []
      const deliver = (from: typeof ready): void => {
        const next = from.reduce((first, one) => one.at < first.at ? one : first)
        from.splice(from.indexOf(next), 1)
        realm.resolve(next.id, next.value)
      }
      while (!stopping && !restart) {
        const step = realm.step()
        end = step.end
        for (const { id, name, payload } of step.calls) {
          const tool = tools.get(name)
          if (tool === undefined) {
            await refuse(undefined, [], { kind: "catalog", message: `"${name}" is not a tool` })
            break
          }
          const footprint = Story.footprintOf(tool, payload)
          if (bound !== undefined && !within(bound, footprint)) {
            const touches = [...footprint.reads, ...footprint.writes].join(", ")
            const message = `"${name}" touches ${touches}, outside this agent's part`
            await refuse(undefined, [], { kind: "denied", message })
            break
          }
          const planned = story.plan(tool, payload)
          if ("record" in planned) {
            stats.reused++
            recorded.push({ at: planned.record.at, id, value: planned.record.event.result })
          } else if ("live" in planned) held.push({ ...planned.live, at: id })
          else restart = true
          if (stopping || restart) break
        }
        if (stopping || restart) break
        // The past is told first, in the order it happened, before anything new starts.
        if (recorded.length > 0) {
          deliver(recorded)
          continue
        }
        if (held.length > 0) {
          // Nothing may change the world on the word of a script that was told something no longer true.
          const wrong = held.some((call) => call.footprint.writes.length > 0) && story.doubted().length > 0
          if (!wrong) for (const call of held.splice(0)) launch(call)
          else if (running.size === 0 && ready.length === 0) {
            restart = true
            break
          }
        }
        if (ready.length > 0) {
          deliver(ready)
          continue
        }
        if (running.size === 0) break
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
      // Started work is always finished and recorded, whatever ended the script.
      const stopped = stopping
      stopping = true
      await Promise.all(running.values())
      stopping = stopped || broken !== undefined || waiting !== undefined ||
        logOf(scope).some(({ at, event }) => at > current.at && event.t === "rejected")
    } finally {
      realm.close()
    }

    if (broken !== undefined) throw broken.error
    if (waiting !== undefined) return waiting
    if (stopping) return undefined
    const doubted = restart || (end !== undefined && !("failed" in end) && story.doubted().length > 0)
    if (doubted && fresh.includes("/**")) {
      const message = "what this script works on keeps changing"
      await append({ t: "rejected", scope, key: "", body: "", writes: [], observation: { kind: "script_failed", message } })
    } else if (doubted) {
      // The second restart over the same thing stops assuming anything, so nothing is left to doubt after it.
      const known = Story.unreliable(logOf(scope), base)
      const wide = story.doubted().length === 0 || fresh.some((path) => story.doubted().some((p) => covers(path, p)))
        ? ["/**"]
        : [...story.doubted()]
      await append({
        t: "attempt", scope, why: "restart", script, base, tools: versions,
        fresh: [...new Set([...fresh, ...known, ...wide])]
      })
    } else if (end === undefined || "failed" in end) {
      const message = Story.clip(end?.failed ?? "the script waits for something that never settles", 8192)
      await append({ t: "rejected", scope, key: "", body: "", writes: [], observation: { kind: "script_failed", message } })
    } else if (end._tag === "To") {
      await append({
        t: "attempt", scope, why: "to", script: end.script, base: journal.events.length, fresh: [], tools: versions
      })
    } else await append({ t: "ended", scope, outcome: end })
    return undefined
  }

  const toolsUnder = (scope: string): Record<string, string> => {
    const used: Record<string, string> = {}
    for (const [name, log] of scopes) {
      if (name !== scope && !name.startsWith(`${scope}/`)) continue
      for (const { event } of log) if (event.t === "settled") used[event.name] = event.tool
    }
    return used
  }

  try {
    return { ...await chain("", options.goal, [], undefined, options.revise ?? false), stats }
  } catch (error) {
    throw error instanceof Outage ? error.reason : error
  }
}
