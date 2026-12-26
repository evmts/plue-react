/**
 * The engine with one rule taken out. A test must catch each of these; if one
 * gets through, the tests' silence about the real engine means nothing. A rule
 * that no longer matches the source is an error, so a mutant cannot quietly
 * turn back into the real engine.
 */
import { registerHooks } from "node:module"
import type * as EngineModule from "../src/engine.ts"

interface Mutant {
  readonly file: "engine" | "story"
  readonly removes: string
  /** Random programs almost never reach this one, so a directed test covers it by this name. */
  readonly directed?: string
  readonly from: string
  readonly to: string
}

export const mutants: ReadonlyArray<Mutant> = [
  {
    file: "engine",
    removes: "waiting for earlier calls that conflict",
    from: "conflicts(other.footprint, footprint) ? [done] : []",
    to: "conflicts(other.footprint, footprint) && false ? [done] : []"
  },
  {
    file: "story",
    removes: "the writes a call could have seen, from its name",
    from: ".filter((change) => overlaps(change.writes, touches)).map(({ id }) => id)",
    to: ".filter(() => false).map(({ id }) => id)"
  },
  {
    file: "story",
    removes: "the check that nothing the script was told is in doubt",
    from: "told.some(({ at, about }) => at < left.at && overlaps(about, left.writes))",
    to: "told.some(({ at, about }) => at < left.at && overlaps(about, left.writes) && false)"
  },
  {
    file: "story",
    removes: "the check that a finished write is undisturbed",
    from: "later.at > left.at && overlaps(later.writes, touches)",
    to: "later.at > left.at && overlaps(later.writes, touches) && false"
  },
  {
    file: "story",
    removes: "receipts for finished writes",
    from: "left.done?.body === body && unclaimed.has(left)",
    to: "left.done?.body === body && unclaimed.has(left) && false"
  },
  {
    file: "engine",
    removes: "the wait for started work when a script ends",
    from: "await Promise.all(running.values())",
    to: "void running"
  },
  {
    file: "story",
    removes: "the note, before a write starts, that it is about to",
    directed: "inflight",
    from: "if (event.t === \"began\" && !unanswered.get(event.key)?.includes(at)) continue",
    to: "if (event.t === \"began\") continue"
  },
  {
    file: "engine",
    removes: "the doubt a failed write leaves behind",
    from: "await refuse(call, error instanceof NotApplied ? [] : writes,",
    to: "await refuse(call, [],"
  },
  {
    file: "story",
    removes: "the earlier writes a receipt was given on top of",
    directed: "beneath",
    from: "if (beneath.some(doubts)) return { restart: true }",
    to: ""
  },
  {
    file: "story",
    removes: "an id for the outside service that survives a crash",
    from: "const id = once ? digest({ scope, body, nth }) : key",
    to: "const id = String(Math.random())"
  }
]

registerHooks({
  // The engine's own import of the changed file has to lead to the changed copy.
  resolve: (specifier, context, next) => {
    const found = next(specifier, context)
    const from = context.parentURL === undefined ? null : new URL(context.parentURL).searchParams.get("without")
    return from === null || !/\/src\/story\.ts$/.test(found.url) ? found : { ...found, url: `${found.url}?without=${from}` }
  },
  load: (url, context, next) => {
    const at = new URL(url).searchParams.get("without")
    const loaded = next(url, context)
    if (at === null) return loaded
    const { file, from, removes, to } = mutants[Number(at)]!
    if (!new URL(url).pathname.endsWith(`/src/${file}.ts`)) return loaded
    const source = String(loaded.source)
    if (source.split(from).length !== 2) throw new Error(`the rule "${removes}" is not where this test expects it`)
    return { ...loaded, source: source.replace(from, () => to) }
  }
})

export const load = (index: number): Promise<typeof EngineModule> => import(`../src/engine.ts?without=${index}`)
