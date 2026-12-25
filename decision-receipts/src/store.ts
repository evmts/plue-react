/**
 * A directory of dated decision records, one JSON file per decision, and the
 * rule that says which record is current.
 *
 * A supersession is an explicit link, and either record may carry it: real
 * decision logs write `supersedes` on the new record, `supersededBy` on the old
 * one, or both. Nothing here guesses from wording or dates. What the links
 * cannot settle (two live records on one topic, a cycle, a missing target) is
 * `ambiguous`, and callers must not act on it.
 */
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface Decision {
  readonly id: string
  readonly topic: string
  readonly date: string
  readonly text: string
  readonly supersedes?: ReadonlyArray<string>
  readonly supersededBy?: string
}

export interface Loaded extends Decision {
  /** SHA-256 of the file's bytes. */
  readonly digest: string
}

/** What a step read: enough to ask later whether it is still the decision. */
export interface Receipt {
  readonly decisionId: string
  readonly topic: string
  readonly digest: string
}

export type Standing =
  /** Still the decision, same bytes. */
  | { readonly status: "current" }
  /** Still the decision, but its file was edited in place. Advisory: a person judges whether the meaning moved. */
  | { readonly status: "edited" }
  /** Another record replaced it; `by` is the end of the chain. */
  | { readonly status: "superseded"; readonly by: string }
  /** The records do not say which decision holds. */
  | { readonly status: "ambiguous"; readonly reason: string }

export type Store = ReadonlyMap<string, Loaded>

const idPattern = /^[0-9]{4}$/

const isStrings = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

const decode = (name: string, bytes: Buffer): Loaded => {
  const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
  const bad = (field: string): never => {
    throw new Error(`${name}: invalid ${field}`)
  }
  const { id, topic, date, text, supersedes, supersededBy } = value
  if (typeof id !== "string" || !idPattern.test(id) || `${id}.json` !== name) return bad("id")
  if (typeof topic !== "string" || topic === "") return bad("topic")
  if (typeof date !== "string" || Number.isNaN(Date.parse(date))) return bad("date")
  if (typeof text !== "string") return bad("text")
  if (supersedes !== undefined && !isStrings(supersedes)) return bad("supersedes")
  if (supersededBy !== undefined && typeof supersededBy !== "string") return bad("supersededBy")
  return {
    id,
    topic,
    date,
    text,
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(supersededBy === undefined ? {} : { supersededBy }),
    digest: createHash("sha256").update(bytes).digest("hex")
  }
}

/** Every record in `directory`. An unreadable record throws rather than being skipped. */
export const load = (directory: string): Store => {
  const store = new Map<string, Loaded>()
  for (const name of readdirSync(directory).filter((file) => file.endsWith(".json")).sort()) {
    const record = decode(name, readFileSync(join(directory, name)))
    store.set(record.id, record)
  }
  return store
}

export const write = (directory: string, record: Decision): void => {
  mkdirSync(directory, { recursive: true })
  const target = join(directory, `${record.id}.json`)
  writeFileSync(`${target}.tmp`, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(`${target}.tmp`, target)
}

/** Direct successors by record, read from both ends of every link. */
const successors = (store: Store): ReadonlyMap<string, ReadonlySet<string>> => {
  const found = new Map<string, Set<string>>()
  const add = (old: string, next: string) => {
    const set = found.get(old) ?? new Set<string>()
    set.add(next)
    found.set(old, set)
  }
  for (const record of store.values()) {
    for (const old of record.supersedes ?? []) add(old, record.id)
    if (record.supersededBy !== undefined) add(record.id, record.supersededBy)
  }
  return found
}

const standingOf = (store: Store, links: ReadonlyMap<string, ReadonlySet<string>>, id: string): Standing => {
  const seen = new Set<string>()
  let at = id
  for (;;) {
    if (seen.has(at)) return { status: "ambiguous", reason: `supersession cycle at ${at}` }
    seen.add(at)
    if (!store.has(at)) return { status: "ambiguous", reason: `record ${at} is missing` }
    const next = [...(links.get(at) ?? [])]
    if (next.length === 0) return at === id ? { status: "current" } : { status: "superseded", by: at }
    if (next.length > 1) return { status: "ambiguous", reason: `${at} has ${next.length} successors: ${next.sort().join(", ")}` }
    at = next[0]!
  }
}

/** Whether the decision a receipt names still holds. */
export const check = (store: Store, receipt: Receipt): Standing => {
  const links = successors(store)
  const standing = standingOf(store, links, receipt.decisionId)
  if (standing.status !== "current") return standing
  // An unlinked second live record on the topic: the log contradicts itself.
  const rivals = [...store.values()].filter((record) =>
    record.topic === receipt.topic && record.id !== receipt.decisionId &&
    standingOf(store, links, record.id).status === "current"
  )
  if (rivals.length > 0) {
    return { status: "ambiguous", reason: `also live on ${receipt.topic}: ${rivals.map((rival) => rival.id).join(", ")}` }
  }
  return store.get(receipt.decisionId)!.digest === receipt.digest ? { status: "current" } : { status: "edited" }
}

export const receiptFor = (record: Loaded): Receipt => ({
  decisionId: record.id,
  topic: record.topic,
  digest: record.digest
})

/** The one live record on `topic`; throws when there is none or more than one. */
export const current = (store: Store, topic: string): Loaded => {
  const links = successors(store)
  const live = [...store.values()].filter((record) =>
    record.topic === topic && standingOf(store, links, record.id).status === "current"
  )
  if (live.length !== 1) throw new Error(`${topic}: ${live.length} live decisions`)
  return live[0]!
}
