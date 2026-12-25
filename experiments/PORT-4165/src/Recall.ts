/**
 * Search inside every row a device already keeps, without loading the rows.
 *
 * TanStack DB's SQLite persistence stores each collection in its own table. `make` hangs triggers on the tables of the
 * collections it is given, so any program's commit, eviction or rollback changes the index in the same SQLite
 * transaction as the rows. A search then runs in the database's worker and brings back only the rows it shows.
 *
 * The index stores which three-letter sequences a row has, not where (`detail=none`), so it is about half the text's
 * size and can name a row that lacks the word. Every hit is therefore read again from the live row and checked before
 * it is returned: a stale or wrong index can lose a hit, but never show one that isn't there.
 *
 * This reads TanStack DB's private `collection_registry` table, as `Persistence.collections` does.
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"

/** The database handle `Persistence.layer`'s `open` returns. Single statements only: it may be shared mid-transaction. */
export interface Database {
  readonly execute: <T>(sql: string, params?: ReadonlyArray<unknown>) => Promise<ReadonlyArray<T>>
}

/** One collection to search. Field names are top-level fields of its rows. */
export interface Source {
  /** The collection's id, as `Collection.make` was given it. */
  readonly collection: string
  /** Fields matched and shown as the heading; a number is matched as `#123`. */
  readonly title?: { readonly text: string; readonly number: string }
  readonly body: string
  /** A row with a value here is a tombstone, and never found. */
  readonly deleted?: string
  /** The collection and key field of the row this one belongs to: a comment's issue. Hits are grouped by it. */
  readonly parent?: { readonly collection: string; readonly key: string }
}

export interface Hit {
  /** The row to open: the parent's when the match is in a child row. */
  readonly row: Readonly<Record<string, unknown>>
  /** The child row that matched, when it was one. */
  readonly within: Readonly<Record<string, unknown>> | undefined
  readonly snippet: string
}

export interface Answer {
  readonly hits: ReadonlyArray<Hit>
  /**
   * Whether every searchable row was considered. When false, more may match: a collection is not on this device yet,
   * is still being indexed, or the question matched more rows than one search reads. Never say "no results" then.
   */
  readonly complete: boolean
}

export class RecallFailed extends Data.TaggedError("RecallFailed")<{ readonly cause: unknown }> {}

export interface Recall {
  /**
   * Indexes rows stored before the triggers existed, `batch` rows at a time so other statements run in between, and
   * repairs a source whose table was dropped or remade. Answers the ids still not on this device. Safe to interrupt
   * and to run again; it resumes.
   */
  readonly prepare: (options?: { readonly batch?: number }) => Effect.Effect<ReadonlyArray<string>, RecallFailed>
  /**
   * The best rows for `text`: each of its words must occur in one row, in any letter case, as any part of a word.
   * `readable` names the collections this person may read now; no others are searched, so a caller passes what its
   * access gate allows at this moment.
   */
  readonly search: (
    text: string,
    options: { readonly readable: ReadonlyArray<string>; readonly limit?: number }
  ) => Effect.Effect<Answer, RecallFailed>
  /**
   * Takes the index and its triggers off the device; the rows stay. The triggers run inside every commit to a source,
   * so an index SQLite can't write to fails those commits too: remove it, and syncing goes on without search.
   */
  readonly remove: Effect.Effect<void, RecallFailed>
}

const VERSION = 1
const PAGE = 64
/** The most candidate rows one search reads back. */
const CANDIDATES = 512

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`
const name = (text: string) => `"${text.replaceAll("\"", "\"\"")}"`
const field = (row: string, key: string) => `json_extract(${row}.value, ${literal(`$.${JSON.stringify(key)}`)})`
const placeholders = (values: ReadonlyArray<unknown>) => values.map(() => "?").join(", ")

const TABLES = [
  `CREATE TABLE IF NOT EXISTS recall_source (
     id INTEGER PRIMARY KEY, collection TEXT NOT NULL UNIQUE, filled INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS recall_doc (
     id INTEGER PRIMARY KEY, source INTEGER NOT NULL, key TEXT NOT NULL, UNIQUE (source, key))`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS recall_text USING fts5(
     title, body, content='', contentless_delete=1, tokenize='trigram', detail=none)`,
  `CREATE TRIGGER IF NOT EXISTS recall_doc_gone AFTER DELETE ON recall_doc BEGIN
     DELETE FROM recall_text WHERE rowid = old.id;
   END`
]

/**
 * Where one source's indexing got to, in a table of its own: SQLite compiles every trigger on a table it updates, so
 * in a shared table one source's dropped rows would stop every other source.
 */
const progressOf = (id: number) => `recall_progress_${id}`

/** The triggers of one source's table, by name. `VERSION` is in each name, so a changed definition is a missing one. */
const triggersOf = (source: Source, id: number, table: string): ReadonlyMap<string, string> => {
  const title = (row: string) =>
    source.title === undefined
      ? "''"
      : `coalesce(${field(row, source.title.text)}, '') || ' #' || coalesce(${field(row, source.title.number)}, '')`
  const body = (row: string) => `coalesce(${field(row, source.body)}, '')`
  const live = (row: string) => source.deleted === undefined ? "1" : `${field(row, source.deleted)} IS NULL`
  const add = `
    INSERT INTO recall_doc (source, key) SELECT ${id}, new.key WHERE ${live("new")};
    INSERT INTO recall_text (rowid, title, body)
      SELECT id, ${title("new")}, ${body("new")} FROM recall_doc WHERE source = ${id} AND key = new.key;`
  const drop = `DELETE FROM recall_doc WHERE source = ${id} AND key = old.key;`
  const changed = [title, body, live].map((part) => `(${part("old")}) IS NOT (${part("new")})`).join(" OR ")
  const at = (event: string) => `recall_v${VERSION}_${id}_${event}`
  const on = name(table)
  return new Map([
    [at("insert"), `AFTER INSERT ON ${on} BEGIN ${drop.replace("old.key", "new.key")} ${add} END`],
    [at("delete"), `AFTER DELETE ON ${on} BEGIN ${drop} END`],
    // Most synced updates change a date or a count, not the text: those leave the index alone.
    [at("update"), `AFTER UPDATE OF key, value ON ${on} WHEN old.key IS NOT new.key OR ${changed} BEGIN ${drop} ${add} END`],
    // Moving `upto` indexes the rows it passes, so a batch and its progress are one statement: it needs no transaction
    // of its own, and one it happens to run inside of rolls both back together.
    [
      at("fill"),
      `AFTER UPDATE OF upto ON ${progressOf(id)} WHEN new.upto > old.upto BEGIN
         DELETE FROM recall_doc WHERE source = ${id} AND key > old.upto AND key <= new.upto;
         INSERT INTO recall_doc (source, key)
           SELECT ${id}, r.key FROM ${on} r WHERE r.key > old.upto AND r.key <= new.upto AND ${live("r")};
         INSERT INTO recall_text (rowid, title, body)
           SELECT d.id, ${title("r")}, ${body("r")} FROM ${on} r JOIN recall_doc d ON d.source = ${id} AND d.key = r.key
           WHERE r.key > old.upto AND r.key <= new.upto;
       END`
    ]
  ])
}

const fold = (text: string) => text.toLowerCase()

/** Text around the first of `words`, on one line. */
export const snippetOf = (text: string, words: ReadonlyArray<string>, size = 120): string => {
  const at = Math.max(0, Math.min(...words.map((word) => fold(text).indexOf(word)).filter((found) => found >= 0), text.length))
  const from = at === text.length ? 0 : Math.max(0, at - 30)
  const cut = text.slice(from, from + size).replace(/\s+/g, " ").trim()
  return `${from > 0 ? "…" : ""}${cut}${from + size < text.length ? "…" : ""}`
}

/** The three-letter sequences of `words` as an FTS5 query, or undefined when no word is long enough to have one. */
const matchOf = (words: ReadonlyArray<string>): string | undefined => {
  const grams = new Set(words.flatMap((word) => {
    const letters = [...word]
    return letters.slice(2).map((_, i) => letters.slice(i, i + 3).join(""))
  }))
  return grams.size === 0 ? undefined : [...grams].map((gram) => `"${gram.replaceAll("\"", "\"\"")}"`).join(" ")
}

export const make = (
  database: Database,
  sources: ReadonlyArray<Source>
): Effect.Effect<Recall, RecallFailed> => {
  const run = <A>(body: () => Promise<A>) => Effect.tryPromise({ try: body, catch: (cause) => new RecallFailed({ cause }) })

  const tableOf = async (collection: string): Promise<string | undefined> => {
    const [row] = await database.execute<{ readonly name: string }>(
      `SELECT m.name AS name FROM collection_registry r JOIN sqlite_schema m ON m.type = 'table' AND m.name = r.table_name
       WHERE r.collection_id = ?`,
      [collection]
    )
    return row?.name
  }

  /** Whether `source`'s table is on the device, with its triggers in place. */
  const attach = async (source: Source): Promise<boolean> => {
    await database.execute("INSERT INTO recall_source (collection) VALUES (?) ON CONFLICT DO NOTHING", [source.collection])
    const [{ id }] = await database.execute<{ readonly id: number }>(
      "SELECT id FROM recall_source WHERE collection = ?",
      [source.collection]
    ) as [{ id: number }]
    const table = await tableOf(source.collection)
    const forget = async () => {
      await database.execute("UPDATE recall_source SET filled = 0 WHERE id = ?", [id])
      await database.execute(`DROP TABLE IF EXISTS ${progressOf(id)}`)
      await database.execute("DELETE FROM recall_doc WHERE source = ?", [id])
    }
    if (table === undefined) {
      await forget()
      return false
    }
    const wanted = triggersOf(source, id, table)
    const present = async () => {
      const rows = await database.execute<{ readonly name: string }>(
        `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name IN (${placeholders([...wanted])})`,
        [...wanted.keys()]
      )
      return new Set(rows.map((row) => row.name))
    }
    const had = await present()
    if (had.size === wanted.size) return true
    // Some were missing, so rows may have changed unseen (dropping a table drops its triggers): index it again.
    await forget()
    await database.execute(`CREATE TABLE ${progressOf(id)} AS SELECT '' AS upto`)
    for (const [trigger, definition] of wanted) {
      await database.execute(`CREATE TRIGGER IF NOT EXISTS ${name(trigger)} ${definition}`)
    }
    return (await present()).size === wanted.size
  }

  const fill = async (source: Source, batch: number): Promise<boolean> => {
    const table = await tableOf(source.collection)
    const [state] = await database.execute<{ readonly id: number; readonly filled: number }>(
      "SELECT id, filled FROM recall_source WHERE collection = ?",
      [source.collection]
    )
    if (table === undefined || state === undefined || state.filled === 1) return true
    const progress = progressOf(state.id)
    const [at] = await database.execute<{ readonly upto: string; readonly next: string | null }>(
      `SELECT upto, (SELECT max(key) FROM (SELECT key FROM ${name(table)} WHERE key > upto ORDER BY key LIMIT ?)) AS next
       FROM ${progress}`,
      [batch]
    )
    if (at!.next === null) {
      await database.execute(
        `UPDATE recall_source SET filled = 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${progress} WHERE upto = ?)`,
        [state.id, at!.upto]
      )
    } else await database.execute(`UPDATE ${progress} SET upto = ? WHERE upto = ?`, [at!.next, at!.upto])
    return false
  }

  const prepare: Recall["prepare"] = (options) =>
    Effect.gen(function*() {
      const missing: Array<string> = []
      for (const source of sources) {
        if (!(yield* run(() => attach(source)))) {
          missing.push(source.collection)
          continue
        }
        while (!(yield* run(() => fill(source, options?.batch ?? 256)))) yield* Effect.yieldNow
      }
      return missing
    })

  /** The live rows of `keys`, each with its parent's, read together so both are of one moment. */
  const rowsOf = async (keys: ReadonlyMap<Source, ReadonlyArray<string>>) => {
    const parts: Array<string> = []
    const params: Array<unknown> = []
    for (const [source, wanted] of keys) {
      const table = await tableOf(source.collection)
      const parent = source.parent === undefined ? undefined : await tableOf(source.parent.collection)
      if (table === undefined || (source.parent !== undefined && parent === undefined)) continue
      parts.push(
        `SELECT ${sources.indexOf(source)} AS source, r.key AS key, r.value AS value, ${parent === undefined ? "NULL" : "p.value"} AS parent
         FROM ${name(table)} r ${
          parent === undefined ? "" : `JOIN ${name(parent)} p ON p.key = 's:' || ${field("r", source.parent!.key)}`
        } WHERE r.key IN (${placeholders(wanted)})`
      )
      params.push(...wanted)
    }
    if (parts.length === 0) return []
    return database.execute<
      { readonly source: number; readonly key: string; readonly value: string; readonly parent: string | null }
    >(parts.join(" UNION ALL "), params)
  }

  const search: Recall["search"] = (text, options) =>
    run(async () => {
      const limit = options.limit ?? 20
      const words = [...new Set(fold(text).split(/\s+/).filter(Boolean))]
      const readable = new Set(options.readable)
      // A child is searched only with its parent readable too: its hit shows the parent's title.
      const searched = sources.filter((source) =>
        readable.has(source.collection) && (source.parent === undefined || readable.has(source.parent.collection))
      )
      if (words.length === 0 || searched.length === 0) return { hits: [], complete: words.length === 0 }
      const states = await database.execute<{ readonly id: number; readonly collection: string; readonly filled: number }>(
        `SELECT id, collection, filled FROM recall_source WHERE collection IN (${placeholders(searched)})`,
        searched.map((source) => source.collection)
      )
      const byId = new Map(states.map((state) => [state.id, searched.find((source) => source.collection === state.collection)!]))
      const covered = states.length === searched.length && states.every((state) => state.filled === 1)
      const match = matchOf(words)
      // Under three letters there is nothing to look up. The caller's own title filter still answers.
      if (match === undefined || byId.size === 0) return { hits: [], complete: false }
      const hits = new Map<string, Hit>()
      let read = 0
      for (; read < CANDIDATES; read += PAGE) {
        const found = await database.execute<{ readonly source: number; readonly key: string }>(
          `WITH hit AS (SELECT rowid AS id, bm25(recall_text, 10.0, 1.0) AS score FROM recall_text WHERE recall_text MATCH ?)
           SELECT d.source AS source, d.key AS key FROM hit JOIN recall_doc d ON d.id = hit.id
           WHERE d.source IN (${placeholders(states)}) ORDER BY hit.score, d.id DESC LIMIT ${PAGE} OFFSET ${read}`,
          [match, ...states.map((state) => state.id)]
        )
        const keys = new Map<Source, Array<string>>()
        for (const { key, source } of found) {
          const of = byId.get(source)!
          keys.set(of, [...keys.get(of) ?? [], key])
        }
        const rows = new Map((await rowsOf(keys)).map((row) => [`${row.source} ${row.key}`, row]))
        for (const { key, source: id } of found) {
          const source = byId.get(id)!
          const stored = rows.get(`${sources.indexOf(source)} ${key}`)
          if (stored === undefined) continue
          const row = JSON.parse(stored.value) as Record<string, unknown>
          if (source.deleted !== undefined && row[source.deleted] != null) continue
          const title = source.title === undefined ? "" : `${row[source.title.text] ?? ""} #${row[source.title.number] ?? ""}`
          const body = String(row[source.body] ?? "")
          const whole = fold(`${title}\n${body}`)
          if (!words.every((word) => whole.includes(word))) continue
          const parent = stored.parent === null ? undefined : JSON.parse(stored.parent) as Record<string, unknown>
          const above = source.parent === undefined
            ? undefined
            : sources.find((other) => other.collection === source.parent!.collection)
          if (parent !== undefined && above?.deleted !== undefined && parent[above.deleted] != null) continue
          const opened = source.parent === undefined
            ? `${source.collection} ${key}`
            : `${source.parent.collection} s:${String(row[source.parent.key])}`
          if (hits.has(opened)) continue
          if (hits.size === limit) return { hits: [...hits.values()], complete: false }
          hits.set(opened, {
            row: parent ?? row,
            within: parent === undefined ? undefined : row,
            snippet: snippetOf(words.some((word) => fold(body).includes(word)) ? body : title, words)
          })
        }
        if (found.length < PAGE) return { hits: [...hits.values()], complete: covered }
      }
      return { hits: [...hits.values()], complete: false }
    })

  const removeAll = async () => {
    const triggers = await database.execute<{ readonly name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'recall_*'"
    )
    for (const trigger of triggers) await database.execute(`DROP TRIGGER IF EXISTS ${name(trigger.name)}`)
    const tables = await database.execute<{ readonly name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND (name IN ('recall_source', 'recall_doc', 'recall_text') OR name GLOB 'recall_progress_*')"
    )
    for (const table of tables) await database.execute(`DROP TABLE IF EXISTS ${name(table.name)}`)
  }

  return Effect.as(
    run(async () => {
      const [{ n }] = await database.execute<{ readonly n: number }>(
        "SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('recall_source', 'recall_doc', 'recall_text', 'recall_doc_gone')"
      ) as [{ n: number }]
      // A part gone means the rest describes an index that isn't there. Start over, so nothing reads as indexed.
      if (n > 0 && n < TABLES.length) await removeAll()
      for (const statement of TABLES) await database.execute(statement)
    }),
    { prepare, remove: run(removeAll), search }
  )
}
