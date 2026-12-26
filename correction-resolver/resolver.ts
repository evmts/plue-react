/** Record model, lexical search, the successor-following resolver and its baselines. Pure code, no I/O. */
import { Schema } from "effect"

const Link = Schema.Struct({
  record: Schema.String,
  /** Section of the superseded record this link retires. Absent means the whole record. */
  section: Schema.optionalKey(Schema.String),
  /** Section of the successor that holds the current decision. */
  successorSection: Schema.optionalKey(Schema.String)
})
export type Link = typeof Link.Type

export const Record = Schema.Struct({
  id: Schema.String,
  /** ISO calendar date, so string order is time order. */
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  title: Schema.String,
  status: Schema.Literals(["accepted", "proposed", "retracted"]),
  /** `decision` is null when the section reports something without deciding it. */
  sections: Schema.Array(
    Schema.Struct({ id: Schema.String, text: Schema.String, decision: Schema.NullOr(Schema.String) })
  ),
  supersedes: Schema.Array(Link),
  supersededBy: Schema.Array(Link)
})
export type Record = typeof Record.Type

export const Resolution = Schema.Struct({
  status: Schema.Literals(["current", "superseded", "conflict", "cycle", "not-found"]),
  /** Null unless exactly one current decision was reached. */
  decision: Schema.NullOr(Schema.String),
  /** Every `record#section` visited, the search hit first. */
  path: Schema.Array(Schema.String),
  staleWarning: Schema.Boolean
})
export type Resolution = typeof Resolution.Type

interface Hit {
  readonly record: Record
  readonly section: Record["sections"][number]
  readonly score: number
}

const tokens = (text: string): Array<string> => text.toLowerCase().match(/[a-z0-9]+/g) ?? []
const byId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

/** BM25 over accepted sections (k1 = 1.2, b = 0.75), ties broken by record then section id. */
export const search = (records: ReadonlyArray<Record>, query: string): Array<Hit> => {
  const docs = records.filter((record) => record.status === "accepted").flatMap((record) =>
    record.sections.map((section) => ({ record, section, words: tokens(`${record.title} ${section.text}`) }))
  )
  const mean = docs.reduce((sum, doc) => sum + doc.words.length, 0) / Math.max(docs.length, 1)
  const terms = [...new Set(tokens(query))].map((term) => {
    const holding = docs.filter((doc) => doc.words.includes(term)).length
    return { term, idf: Math.log(1 + (docs.length - holding + 0.5) / (holding + 0.5)) }
  })
  return docs.map(({ record, section, words }) => ({
    record,
    section,
    score: terms.reduce((sum, { term, idf }) => {
      const count = words.filter((word) => word === term).length
      return sum + idf * (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * words.length / mean))
    }, 0)
  })).filter((hit) => hit.score > 0).sort((a, b) =>
    b.score - a.score || byId(a.record.id, b.record.id) || byId(a.section.id, b.section.id)
  )
}

const key = (hit: Pick<Hit, "record" | "section">): string => `${hit.record.id}#${hit.section.id}`
const notFound: Resolution = { status: "not-found", decision: null, path: [], staleWarning: false }

/** The accepted, not-older section a link leads to; undefined when the link must be ignored. */
const follow = (
  records: ReadonlyArray<Record>,
  from: Record,
  successorId: string,
  successorSection: string | undefined,
  query: string
): Hit | undefined => {
  const record = records.find((candidate) => candidate.id === successorId)
  if (record === undefined || record.status !== "accepted" || record.date < from.date) return undefined
  if (successorSection === undefined) {
    return search([record], query)[0] ?? { record, section: record.sections[0]!, score: 0 }
  }
  const section = record.sections.find((candidate) => candidate.id === successorSection)
  return section === undefined ? undefined : { record, section, score: 0 }
}

const applies = (link: Link, section: string): boolean => link.section === undefined || link.section === section

/** Follows links written at either end, section by section, until no accepted successor remains. */
export const resolve = (records: ReadonlyArray<Record>, query: string): Resolution => {
  const start = search(records, query)[0]
  if (start === undefined) return notFound
  const path: Array<string> = []
  const terminals = new Map<string, Hit>()
  let cycle = false
  const visit = (hit: Hit, trail: ReadonlySet<string>): void => {
    const here = key(hit)
    if (trail.has(here)) {
      cycle = true
      return
    }
    if (path.includes(here)) return
    path.push(here)
    const forward = hit.record.supersededBy.filter((link) => applies(link, hit.section.id))
      .map((link) => follow(records, hit.record, link.record, link.successorSection, query))
    const backward = records.flatMap((record) =>
      record.supersedes.filter((link) => link.record === hit.record.id && applies(link, hit.section.id))
        .map((link) => follow(records, hit.record, record.id, link.successorSection, query))
    )
    const next = new Map([...forward, ...backward].flatMap((to) => to === undefined ? [] : [[key(to), to] as const]))
    if (next.size === 0) terminals.set(here, hit)
    for (const to of next.values()) visit(to, new Set([...trail, here]))
  }
  visit(start, new Set())
  if (cycle) return { status: "cycle", decision: null, path, staleWarning: true }
  if (terminals.size !== 1) return { status: "conflict", decision: null, path, staleWarning: true }
  const [end] = terminals.values()
  const superseded = path.length > 1
  return {
    status: superseded ? "superseded" : "current",
    decision: end!.section.decision,
    path,
    staleWarning: superseded
  }
}

const landed = (hit: Hit, staleWarning = false): Resolution => ({
  status: staleWarning ? "superseded" : "current",
  decision: hit.section.decision,
  path: [key(hit)],
  staleWarning
})

/** Baseline: the best lexical hit. */
export const plainSearch = (records: ReadonlyArray<Record>, query: string): Resolution => {
  const hit = search(records, query)[0]
  return hit === undefined ? notFound : landed(hit)
}

/** Baseline: the newest of the top five hits that score at least half of the best one. */
export const newestWins = (records: ReadonlyArray<Record>, query: string): Resolution => {
  const hits = search(records, query)
  const close = hits.slice(0, 5).filter((hit) => hit.score >= hits[0]!.score / 2)
  const newest = close.reduce<Hit | undefined>(
    (best, hit) => best === undefined || hit.record.date > best.record.date ? hit : best,
    undefined
  )
  return newest === undefined ? notFound : landed(newest)
}

/** Baseline: the hit plus a warning when the old record itself carries an applicable banner. */
export const banner = (records: ReadonlyArray<Record>, query: string): Resolution => {
  const hit = search(records, query)[0]
  if (hit === undefined) return notFound
  return landed(hit, hit.record.supersededBy.some((link) => applies(link, hit.section.id)))
}

/** Strongest baseline: a reader who obeys the banner and opens its link once, scope included. */
export const bannerOneHop = (records: ReadonlyArray<Record>, query: string): Resolution => {
  const hit = search(records, query)[0]
  if (hit === undefined) return notFound
  for (const link of hit.record.supersededBy.filter((candidate) => applies(candidate, hit.section.id))) {
    const to = follow(records, hit.record, link.record, link.successorSection, query)
    if (to !== undefined) {
      return { status: "superseded", decision: to.section.decision, path: [key(hit), key(to)], staleWarning: true }
    }
  }
  return landed(hit)
}
