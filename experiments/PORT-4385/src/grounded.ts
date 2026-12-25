/**
 * Grounded recall: a `Recall` binding over the unmodified `MemoryStore` that
 * only says what the repository still says.
 *
 * `remember` stores the lines a claim was read from beside its text, inside the
 * fact's JSON value, so every existing binding still reads the same rows.
 * `recall` ranks rows, looks at each row's lines as they are now, drops the
 * ones whose subject is gone, rewrites the ones whose value moved on and marks
 * the ones it cannot rewrite.
 */
import { type Anchor, capture, type Check, check, type Files, type Quote } from "./evidence.ts"
import { original } from "./original.ts"

export interface RememberInput {
  readonly bank: string
  readonly key: string
  readonly text: string
  readonly evidence?: ReadonlyArray<Quote>
  readonly tags?: ReadonlyArray<string>
}

/** One ranked row before its evidence is read. */
export interface Ranked {
  readonly bank: string
  readonly key: string
  readonly text: string
  readonly score: number
  readonly updatedAtMs: number
  readonly value: unknown
}

export interface Row extends Omit<Ranked, "value"> {
  /** What the evidence said, or `unbound` for a row that carries none. */
  readonly evidence: Check["status"] | "unbound"
}

const { effect, Bank, MemoryError, MemoryStore, Recall, SqlClient } = await original.load()
const { Effect, Layer } = effect

/** Words that match nearly every row and say nothing about which one is wanted. */
const common = new Set(
  ("a an and any are as at be by can do does for from get has have how i in into is it its me my need of on one or " +
    "our please should so that the them then there these they this to us use was we what when where which who why " +
    "will with you your").split(" ")
)

/** The query's distinct telling words, or all of them when none is telling. */
export const queryWords = (query: string): ReadonlyArray<string> => {
  const words = [...new Set(query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])]
  const telling = words.filter((word) => !common.has(word) && word.length > 1)
  return (telling.length > 0 ? telling : words).slice(0, 64)
}

/**
 * Ranks each bank's rows with the store's own FTS table, matching any of the
 * words instead of all of them. This is the improvement the current stack can
 * take without grounding; the benchmarks run it alone too.
 */
export const rank = (input: any, limit = 64): any => Effect.map(rankPage(input, limit), (page: any) => page.rows)

/** The best `limit` rows of each bank, and whether any bank may hold more. */
const rankPage = (input: any, limit: number): any =>
  Effect.gen(function*() {
    const store: any = yield* MemoryStore.MemoryStore
    const sql: any = yield* SqlClient.SqlClient
    const words = queryWords(input.query)
    if (words.length === 0) return { rows: [], more: false }
    let more = false
    const match = words.map((word) => `"${word}"`).join(" OR ")
    const ranked: Array<Ranked> = []
    const seen = new Set<string>()
    for (const bank of input.banks) {
      const namespace: any = yield* Bank.parse(bank)
      const name = `${namespace.kind}\0${namespace.id}`
      if (seen.has(name)) continue
      seen.add(name)
      const table = `memory_fts_${namespace.kind}`
      const found: Array<{ record_id: string; record_kind: "fact" | "note"; rank: number }> = yield* sql.unsafe(
        `SELECT record_id, record_kind, bm25(${table}, 0, 0, 0, 2.0, 1.0) AS rank FROM ${table}
         WHERE ${table} MATCH ? AND namespace_id = ? ORDER BY rank, record_id LIMIT ?`,
        [match, namespace.id, limit]
      ).pipe(Effect.mapError((cause: unknown) =>
        new MemoryError.MemoryError({ code: "store", message: `grounded recall could not rank: ${String(cause)}` })
      ))
      if (found.length === limit) more = true
      if (found.length === 0) continue
      // The store decides which rows may be recalled: status, supersession, expiry and tags.
      const rows: Array<any> = []
      for (let at = 0; at < found.length; at += 64) {
        rows.push(...yield* store.searchRows({
          namespace,
          records: found.slice(at, at + 64).map((row) => ({ kind: row.record_kind, id: row.record_id })),
          status: "accepted",
          tagGroups: input.tagGroups
        }))
      }
      const facts = found.filter((row) => row.record_kind === "fact").map((row) => row.record_id)
      const values: Array<{ fact_key: string; value_json: string }> = facts.length === 0 ? [] : yield* sql.unsafe(
        `SELECT fact_key, value_json FROM memory_facts WHERE namespace_kind = ? AND namespace_id = ?
         AND fact_key IN (${facts.map(() => "?").join(", ")})`,
        [namespace.kind, namespace.id, ...facts]
      ).pipe(Effect.mapError((cause: unknown) =>
        new MemoryError.MemoryError({ code: "store", message: `grounded recall could not read: ${String(cause)}` })
      ))
      const valueOf = new Map(values.map((row) => [row.fact_key, JSON.parse(row.value_json)]))
      const byId = new Map(rows.map((row) => [`${row.kind}\0${row.id}`, row]))
      for (const { rank, record_id, record_kind } of found) {
        const row = byId.get(`${record_kind}\0${record_id}`)
        if (row === undefined || row.text === "") continue
        const value = record_kind === "fact" ? valueOf.get(record_id) : undefined
        ranked.push({ bank, key: row.key, text: row.text, score: -rank, updatedAtMs: row.updatedAtMs, value })
      }
    }
    return { rows: ranked.sort(Recall.compareResults), more }
  })

const anchorsOf = (value: unknown): ReadonlyArray<Anchor> | undefined => {
  const evidence = typeof value === "object" && value !== null ? (value as { evidence?: unknown }).evidence : undefined
  return Array.isArray(evidence) && evidence.length > 0 ? evidence : undefined
}

/** One recall goes no deeper than this many ranks a bank, and reads the evidence of this many different facts. */
const ranks = 1_024
const looks = 256
/** Shows at most this much of a statement that could not be rewritten. */
const shown = 400

/** How one row reads once its evidence has been looked at, or `undefined` when it must not be said. */
export const say = (row: Ranked, files: Files): Row | undefined => {
  const { value, ...rest } = row
  const anchors = anchorsOf(value)
  if (anchors === undefined) return { ...rest, evidence: "unbound" }
  const verdict = check(row.text, anchors, files)
  switch (verdict.status) {
    case "gone":
      return undefined
    case "current":
      return { ...rest, evidence: "current" }
    case "unverified":
      return { ...rest, text: `UNVERIFIED (${verdict.path}: ${verdict.reason}): ${row.text}`, evidence: "unverified" }
    case "changed": {
      const now = verdict.now.length > shown ? `${verdict.now.slice(0, shown)}…` : verdict.now
      const text = verdict.text ?? `OUTDATED: ${row.text}\n${verdict.path} now reads: ${now}`
      return { ...rest, text, evidence: "changed" }
    }
  }
}

/**
 * Remembers a claim. Its evidence is checked against the checkout first, so a
 * quote that is not there fails with `evidence_not_found` and nothing is kept.
 */
export const remember = (files: Files) => (input: RememberInput): any =>
  Effect.gen(function*() {
    const store: any = yield* MemoryStore.MemoryStore
    const namespace: any = yield* Bank.parse(input.bank)
    const evidence = yield* Effect.try({
      try: () => capture(input.text, input.evidence ?? [], files),
      catch: (cause: unknown) => cause
    })
    yield* store.putFact({
      namespace,
      key: input.key,
      value: evidence.length === 0 ? { content: input.text } : { content: input.text, evidence },
      tags: input.tags ?? [],
      provenance: {}
    })
    return { key: input.key, anchors: evidence.length }
  })

/** `files` as they are at one moment: every row of a recall is held to the same text. */
const glance = (files: Files): Files => {
  const held = new Map<string, string | undefined>()
  return {
    ...files,
    read: (path) => {
      if (!held.has(path)) held.set(path, files.read(path))
      return held.get(path)
    }
  }
}

/**
 * Recall with the verdict of every row. Evidence is read in rank order until
 * the budget is full, and further ranks are fetched while too few rows still
 * hold, so dead facts do not hide a live one until there are `looks` of them
 * or `ranks` rows.
 */
export const recallRows = (files: Files) => (input: any): any =>
  Effect.gen(function*() {
    const now = glance(files)
    const said: Array<Row> = []
    const seen = new Set<string>()
    const texts = new Set<string>()
    const gone = new Set<string>()
    const budget = input.maxTokens ?? Recall.DEFAULT_MAX_TOKENS
    let bytes = 2
    let more = true
    let looked = 0
    for (let limit = 64; more && bytes <= budget && looked < looks && limit <= ranks; limit *= 4) {
      const page: { rows: ReadonlyArray<Ranked>; more: boolean } = yield* rankPage(input, limit)
      more = page.more
      for (const row of page.rows) {
        const id = `${row.bank}\0${row.key}\0${row.updatedAtMs}`
        if (seen.has(id)) continue
        seen.add(id)
        // Many runs remember the same lines. Lines that are gone are gone for every fact read from them.
        const evidence = JSON.stringify(anchorsOf(row.value))
        if (evidence !== undefined && gone.has(evidence)) continue
        if (evidence !== undefined && ++looked > looks) break
        const spoken = say(row, now)
        if (spoken === undefined && evidence !== undefined) gone.add(evidence)
        // Two facts that now say the same thing are said once.
        if (spoken === undefined || (spoken.evidence !== "unbound" && texts.has(spoken.text))) continue
        texts.add(spoken.text)
        said.push(spoken)
        const { evidence: _, ...result } = spoken
        bytes += Buffer.byteLength(JSON.stringify(result)) + 1
        if (bytes > budget) break
      }
    }
    const kept: Array<any> = Recall.capRecallResults(said.map(({ evidence: _, ...result }) => result), input.maxTokens)
    // The cap may cut the last row short. A cut statement could say something else, so a grounded row stays whole.
    return kept.map((row, index) => ({ ...row, evidence: said[index]!.evidence }))
      .filter((row, index) => row.evidence === "unbound" || row.text === said[index]!.text)
  })

/** The drop-in `Recall` service: the same input and output as every binding in the box. */
export const layer = (files: Files): any =>
  Layer.effect(
    Recall.Recall,
    Effect.gen(function*() {
      const services = yield* Effect.context()
      return Recall.Recall.of({
        recall: (input: any) =>
          recallRows(files)(input).pipe(
            Effect.map((rows: Array<any>) => rows.map(({ evidence: _, ...row }) => row)),
            Effect.provideContext(services)
          )
      })
    })
  )
