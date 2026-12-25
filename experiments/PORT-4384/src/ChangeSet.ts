/**
 * A change set: everything one agent program would do to outside services,
 * written down before any of it happens. It is plain data, so it can be shown,
 * hashed, approved, stored and settled later by another process.
 */
import { createHash } from "node:crypto"
import { type Json, type Request, services, type Values } from "./Services.ts"

/** A made-up value that stands for one the service will choose. */
export interface Stand {
  readonly text: string
  readonly effect: number
  readonly slot: string
}

export interface Effect {
  readonly index: number
  readonly service: string
  readonly connection: string
  /** The name tag this write carries, fixed before approval. */
  readonly key: string
  /** The catalog's own request, with stand-ins where a later value goes. */
  readonly request: Request
  readonly before: Json
  readonly recall: boolean
  readonly needs: ReadonlyArray<number>
  /** Writes in one stage run together. A write that cannot be taken back is in the last stage it can be in. */
  readonly stage: number
}

export interface Fact {
  readonly service: string
  readonly connection: string
  readonly request: Request
  readonly output: Json
}

export interface ChangeSet {
  readonly program: string
  readonly connections: ReadonlyArray<{ readonly id: string; readonly provider: string }>
  readonly facts: ReadonlyArray<Fact>
  readonly effects: ReadonlyArray<Effect>
  readonly stands: ReadonlyArray<Stand>
  readonly ifItFails: "take back" | "stop"
}

/** Key order does not change what a JSON value means, so it does not change its hash. */
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && value !== null) {
    return `{${
      Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")
    }}`
  }
  return JSON.stringify(value) ?? "null"
}

export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex")

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Replaces every stand-in whose real value is known. Longest first, so a stand-in
 * inside another one is never replaced on its own.
 */
export const fill = <A>(value: A, stands: ReadonlyArray<Stand>, known: (stand: Stand) => string | undefined): A => {
  const texts = new Map<string, string>()
  for (const stand of stands) {
    const real = known(stand)
    if (real !== undefined) texts.set(stand.text, real)
  }
  if (texts.size === 0) return value
  const pattern = new RegExp([...texts.keys()].sort((a, b) => b.length - a.length).map(literal).join("|"), "g")
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return item.replace(pattern, (text) => texts.get(text)!)
    if (typeof item === "number") return texts.has(String(item)) ? Number(texts.get(String(item))) : item
    if (Array.isArray(item)) return item.map(walk)
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(Object.entries(item).map(([key, part]) => [String(walk(key)), walk(part)]))
    }
    return item
  }
  return walk(value) as A
}

export const fillFrom = (known: ReadonlyMap<number, Values>) => (stand: Stand) => known.get(stand.effect)?.[stand.slot]

/**
 * Whether `actual` is `planned` with something real wherever a stand-in was, and nothing else different.
 * One stand-in must mean the same thing everywhere it appears.
 */
export const matches = (planned: unknown, actual: unknown, stands: ReadonlyArray<Stand>): boolean => {
  const texts = stands.map((stand) => stand.text).sort((a, b) => b.length - a.length)
  const pattern = texts.length === 0 ? undefined : new RegExp(texts.map(literal).join("|"), "g")
  const bound = new Map<string, string>()
  const text = (want: string, got: string): boolean => {
    const inside = pattern === undefined ? [] : [...want.matchAll(pattern)]
    if (inside.length === 0) return want === got
    let at = 0
    let shape = "^"
    for (const hit of inside) {
      shape += literal(want.slice(at, hit.index)) + "([^]+?)"
      at = hit.index + hit[0].length
    }
    const found = new RegExp(shape + literal(want.slice(at)) + "$").exec(got)
    return found !== null && inside.every((hit, n) => {
      const known = bound.get(hit[0])
      bound.set(hit[0], found[n + 1]!)
      return known === undefined || known === found[n + 1]
    })
  }
  const walk = (want: unknown, got: unknown): boolean => {
    if (typeof want === "string") return typeof got === "string" && text(want, got)
    if (typeof want === "number") return typeof got === "number" && text(String(want), String(got))
    if (typeof want !== "object" || want === null) return want === got
    if (typeof got !== "object" || got === null || Array.isArray(want) !== Array.isArray(got)) return false
    const entries = Object.entries(want).filter(([, item]) => item !== undefined)
    return entries.length === Object.values(got).filter((item) => item !== undefined).length &&
      entries.every(([key, item]) => walk(item, (got as Record<string, unknown>)[key]))
  }
  return walk(planned, actual)
}

/** The writes whose results appear in `request`. */
export const needs = (request: Request, stands: ReadonlyArray<Stand>): ReadonlyArray<number> => {
  const text = canonical(request)
  return [...new Set(stands.filter((stand) => text.includes(stand.text)).map((stand) => stand.effect))].sort((a, b) => a - b)
}

/** What a person reads before saying yes. Nothing in it has happened. */
export const describe = (set: ChangeSet): string => {
  const names = new Map<string, string>()
  for (const { effect, slot, text } of set.stands) names.set(text, `[${slot} of ${effect + 1}]`)
  const named = <A>(value: A) => fill(value, set.stands, (stand) => names.get(stand.text))
  const lines = [
    `${set.effects.length} changes in ${new Set(set.effects.map((effect) => effect.service)).size} services. Nothing has been changed or sent yet.`
  ]
  const show = (effects: ReadonlyArray<Effect>) => {
    for (const effect of effects) {
      const told = services.get(effect.service)!.explain(named(effect.request), effect.before)
      lines.push(`  ${effect.index + 1}. ${told.title}`, ...told.lines.map((line) => `       ${line}`))
    }
  }
  const back = set.effects.filter((effect) => effect.recall)
  const out = set.effects.filter((effect) => !effect.recall)
  if (back.length > 0) {
    lines.push("", "Can be taken back:")
    show(back)
  }
  if (out.length > 0) {
    lines.push("", back.length > 0 ? "Cannot be taken back, so these go last:" : "Cannot be taken back:")
    show(out)
  }
  const blind = out.filter((effect) => services.get(effect.service)!.proof === "none")
  const labelled = back.filter((effect) => effect.service === "jira-software").length
  lines.push("")
  if (labelled > 0) lines.push("Each new Jira ticket also gets one label, so a lost answer can be looked up.")
  lines.push(
    set.ifItFails === "take back"
      ? "If a change fails before the messages go out, the changes already made are taken back and new tickets are deleted."
      : "If a change fails, the job stops there and says what was done."
  )
  if (blind.length > 0) {
    lines.push(`If the answer to ${blind.map((effect) => effect.index + 1).join(", ")} is lost, it cannot be checked. It is not sent again and you are told.`)
  }
  lines.push(`Approval ${digest(set).slice(0, 12)}`)
  return lines.join("\n")
}
