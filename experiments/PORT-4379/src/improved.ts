/**
 * The best improvement I could build on the current stack without changing it.
 *
 * `@smthrs/chain` runs exactly as shipped. A host wraps the catalog it passes
 * in, so everything here is something a host could add today:
 *
 *  - Receipts. Every call is looked up in the same `story.ts` rules the new
 *    engine uses, so finished work survives a rewritten script here too.
 *  - A `parallel` entry. The loop settles one call at a time, so a script that
 *    wants several at once has to say so and hand them over as one call.
 *  - The author is told what is already done.
 *
 * What a host cannot add is anything the loop decides: it cannot restart a
 * script that read something out of date (it can only fail the call, which
 * costs a model turn), it sees nothing when a script ends, and a changed tool
 * or goal needs a new chain, whose first script the model has to write again.
 */
import { Effect } from "effect"
import * as Catalog from "chain:Catalog"
import type * as ChainEvent from "chain:Event"
import type { Result, Tool } from "./engine.ts"
import { conflicts, covers } from "./footprint.ts"
import { type Attempt, type Event, file, type Journal, type Settled, type Why } from "./journal.ts"
import type { Json } from "./key.ts"
import { drive, type Extra, type Job, type Slot } from "./original.ts"
import * as Story from "./story.ts"

const agent: Story.Declared = {
  name: "agent",
  description: "sub-agent",
  effects: (payload) => ({ reads: payload?.reads ?? ["/**"], writes: payload?.writes ?? ["/**"], tier: "compensable" })
}

/** The attempt a link stands for, and the chain and link it was, so a resumed run finds it again. */
type Linked = Attempt & { readonly chain: string; readonly link: number }
/** Where a sub-agent's chain lives, so a later call to the same sub-agent resumes it. */
interface Child {
  readonly t: "child"
  readonly scope: string
  readonly slot: { readonly chain: string; readonly link: number; readonly ordinal: number }
}

const decorate = (job: Job, receipts: Journal<any>) => (chain: Journal<ChainEvent.Event>): Extra => {
  const tools = new Map<string, Story.Declared>([...job.tools, agent].map((tool) => [tool.name, tool]))
  const versions = Story.versionsOf(tools.values())
  /** A chain's receipts are kept under a name that survives a new chain: the root's, or the sub-agent call's. */
  const families = new Map<string, string>()
  const goals = new Map<string, string>([[job.goal, ""]])
  const live = new Map<string, Story.Story>()
  // The shipped catalog gives sub-agents an `agent` entry a host cannot wrap, so a sub-agent's own sub-agents
  // keep their receipts only as long as their parent's script stays as it is.
  const familyOf = (chainId: string): string => families.get(chainId) ?? (chainId.includes("/") ? chainId : "")
  const logOf = (scope: string): Array<Story.Entry> =>
    receipts.events.flatMap((event: Event, at) => event.scope === scope ? [{ at, event }] : [])
  const append = (event: Event | Linked | Child): Promise<number> => receipts.append(event)

  const storyOf = async (slot: Slot): Promise<{ scope: string; story: Story.Story; attempt: Linked }> => {
    const scope = familyOf(slot.chain)
    const id = `${slot.chain}#${slot.link}`
    const log = logOf(scope)
    const attempts = log.filter((entry): entry is Story.Entry<Linked> => entry.event.t === "attempt")
    let current = attempts.findLast(({ event }) => event.chain === slot.chain && event.link === slot.link)
    if (current === undefined) {
      const before = attempts.at(-1)
      // The loop ends a failed link with `To` as well, so only the rejection tells a recovery from a hand-over.
      const rejected = chain.events.some((event) =>
        event._tag === "GateRejected" && event.chain === slot.chain && event.link === slot.link - 1
      )
      const why: Why = before === undefined
        ? "start"
        : before.event.chain !== slot.chain
        ? "revision"
        : rejected
        ? "recovery"
        : "to"
      const base = why === "to" ? receipts.events.length : before?.event.base ?? 0
      const stale = why === "recovery" ? before!.event.fresh : []
      const event: Linked = {
        t: "attempt", scope, why, script: "", base, chain: slot.chain, link: slot.link, tools: versions,
        fresh: [...new Set([...stale, ...Story.unreliable(log, base)])]
      }
      current = { at: await append(event), event }
      live.delete(id)
    }
    let story = live.get(id)
    if (story === undefined) {
      live.set(id, story = Story.open(scope, logOf(scope), current, versions))
      // A resumed chain replays its settled calls without asking the host, so tell the story about them here.
      const settled = chain.events.filter((event) =>
        event._tag === "CallSettled" && event.chain === slot.chain && event.link === slot.link
      )
      for (const event of settled) {
        if (event._tag !== "CallSettled") continue
        const calls = event.name === "parallel" ? (event.payload as any).calls : [event]
        for (const { name, payload } of calls) {
          const tool = tools.get(name)
          if (tool !== undefined) story.plan(tool, payload ?? null)
        }
      }
    }
    return { scope, story, attempt: current.event }
  }

  const failed = (name: string, message: string) => new Catalog.CallError({ name, message })

  /** Settles a batch the way the loop settles one call: planned in order, then run as far as conflicts allow. */
  const settle = async (
    host: ReadonlyMap<string, Catalog.Entry>,
    calls: ReadonlyArray<{ readonly name: string; readonly payload: Json }>,
    slot: Slot,
    at: (index: number) => number
  ): Promise<ReadonlyArray<Json>> => {
    const { attempt, scope, story } = await storyOf(slot)
    const results: Array<Json> = []
    const running: Array<{ readonly call: Story.Planned<Story.Declared>; readonly done: Promise<void> }> = []
    let failure: Catalog.CallError | undefined
    const stale = async (paths: ReadonlyArray<string>, name: string): Promise<Catalog.CallError> => {
      const wide = paths.length === 0 || paths.some((path) => attempt.fresh.some((known) => covers(known, path)))
      const fresh = [...new Set([...attempt.fresh, ...(wide ? ["/**"] : paths)])]
      await append({ ...attempt, why: "restart", fresh })
      return failed(name, "[stale] what this script read earlier has changed since; run it again")
    }
    const plans = calls.map(({ name, payload }) => {
      const tool = tools.get(name)
      return tool === undefined ? undefined : { name, plan: story.plan(tool, payload) }
    })
    for (const [index, planned] of plans.entries()) {
      if (planned === undefined) throw failed("parallel", `"${calls[index]!.name}" is not a tool`)
      const { name, plan } = planned
      if ("record" in plan) {
        results[index] = plan.record.event.result
        continue
      }
      if ("restart" in plan) throw await stale([], name)
      const call = plan.live
      if (call.footprint.writes.length > 0 && story.doubted().length > 0) throw await stale(story.doubted(), name)
      const before = running.filter((other) => conflicts(other.call.footprint, call.footprint)).map(({ done }) => done)
      const work = async (): Promise<void> => {
        await Promise.all(before)
        if (failure !== undefined) return
        const { body, footprint: { external, reads, writes }, key, once, payload, stem } = call
        let where: Slot = { ...slot, ordinal: at(index) }
        if (name === "agent") {
          const child = `${scope}/${key.slice(0, 16)}`
          const known = receipts.events.findLast((event): event is Child => event.t === "child" && event.scope === child)
          // A changed tool cannot be replayed inside a chain that used the old one, so that sub-agent starts a new one.
          const changed = logOf(child).some(({ event }) => event.t === "settled" && event.tool !== versions[event.name])
          if (known !== undefined && !changed) where = { ...where, ...known.slot }
          else await append({ t: "child", scope: child, slot: { chain: slot.chain, link: slot.link, ordinal: where.ordinal } })
          families.set(`${where.chain}/${where.link}.${where.ordinal}`, child)
          goals.set(String((payload as any)?.goal), child)
        } else if (writes.length > 0) await append({ t: "began", scope, key, body, writes })
        const result = await Effect.runPromise(Effect.result(host.get(name)!.handler(payload, where)))
        if (result._tag === "Failure") {
          failure ??= result.failure
          const observation = { kind: "call_failed", message: result.failure.message } as const
          await append({ t: "rejected", scope, key, body, writes, observation })
          return
        }
        const value: Json = JSON.parse(JSON.stringify(result.success ?? null))
        results[index] = value
        const settled: Settled = {
          t: "settled", scope, stem, key, body, tool: versions[name]!, used: undefined, name, payload, reads, writes, once,
          external: external === true, result: value
        }
        await append(settled)
      }
      running.push({ call, done: work() })
    }
    await Promise.all(running.map(({ done }) => done))
    if (failure !== undefined) throw failure
    return results
  }

  const lift = (name: string, work: () => Promise<unknown>) =>
    Effect.tryPromise({ try: work, catch: (error) => error instanceof Catalog.CallError ? error : failed(name, String(error)) })

  let host = new Map<string, Catalog.Entry>()
  const wrap = (entry: Catalog.Entry): Catalog.Entry => ({
    ...entry,
    handler: (payload, slot) =>
      lift(entry.name, async () => (await settle(host, [{ name: entry.name, payload: payload as Json }], slot!, () => slot!.ordinal))[0])
  })
  const parallel: Catalog.Entry = {
    name: "parallel",
    description: "Run { calls: [{ name, payload }] } at once and return their results in order",
    capabilities: ["*"],
    handler: (payload, slot) =>
      lift("parallel", () => settle(host, (payload as any).calls, slot!, (index) => (slot!.ordinal + 1) * 1000 + index))
  }

  return {
    author: (context) => {
      const scope = goals.get(context[0] ?? "")
      if (scope === undefined) return context
      const log = logOf(scope)
      const base = log.findLast(({ event }) => event.t === "attempt")?.event
      return [context[0]!, ...Story.receipts(log, base?.t === "attempt" ? base.base : 0), ...context.slice(1)]
    },
    entries: (entries) => {
      host = new Map(entries.map((entry) => [entry.name, entry]))
      return [...entries.map(wrap), parallel]
    },
    top: (service) => {
      const child = service.lookup("agent")!
      host.set("agent", child)
      return Catalog.make(service.entries.map((entry) => entry.name === "agent" ? wrap(entry) : entry))
    }
  }
}

export const run = async (job: Job): Promise<Result> => {
  const receipts = file<Event | Linked | Child>(`${job.path}.receipts`)
  try {
    return await drive(job, decorate(job, receipts))
  } finally {
    receipts.close()
  }
}

export type { Tool }
