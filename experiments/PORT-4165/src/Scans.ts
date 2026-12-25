/**
 * The two best answers the current design could give without an index, measured beside `Recall`:
 * `heap` reads rows already restored into TanStack DB collections; `sql` reads the stored rows in SQLite's worker.
 * Both find the same rows `Recall` does and group a comment under its issue.
 */
import type { Comment, Item } from "../bench/corpus.ts"
import type { Database } from "./Recall.ts"
import { snippetOf } from "./Recall.ts"

export interface ScanHit {
  readonly number: number
  readonly title: string
  readonly snippet: string
}
const wordsOf = (text: string) => [...new Set(text.toLowerCase().split(/\s+/).filter(Boolean))]
const every = (text: string, words: ReadonlyArray<string>) => words.every((word) => text.includes(word))

/** Lower-cases every text once, then each search reads all of them, titles first. */
export const heap = (items: ReadonlyArray<Item>, comments: ReadonlyArray<Comment>) => {
  const byId = new Map(items.map((item) => [item.id, item]))
  const rows: Array<{ readonly item: Item; readonly title: string; readonly text: string; readonly body: string }> = []
  for (const item of items) {
    if (item.deletedAt === null) {
      const title = `${item.title} #${item.number}`.toLowerCase()
      rows.push({ item, title, text: `${title}\n${item.body.toLowerCase()}`, body: item.body })
    }
  }
  for (const comment of comments) {
    const item = byId.get(comment.itemId)
    if (item !== undefined && item.deletedAt === null && comment.deletedAt === null) {
      rows.push({ item, title: "", text: comment.body.toLowerCase(), body: comment.body })
    }
  }
  return (question: string, limit = 20): ReadonlyArray<ScanHit> => {
    const words = wordsOf(question)
    if (words.length === 0) return []
    const titled = new Map<number, ScanHit>()
    const others = new Map<number, ScanHit>()
    for (const { body, item, text, title } of rows) {
      if (!every(text, words)) continue
      const into = title !== "" && every(title, words) ? titled : others
      if (into.size < limit && !into.has(item.number)) {
        into.set(item.number, { number: item.number, title: item.title, snippet: snippetOf(body, words) })
      }
      if (titled.size === limit) break
    }
    return [...new Map([...titled, ...[...others].filter(([number]) => !titled.has(number))]).values()].slice(0, limit)
  }
}

/** Matches each word against the stored JSON with `LIKE`, then checks the text of what comes back. */
export const sql = async (database: Database, itemsId: string, commentsId: string) => {
  const table = async (collection: string) => {
    const [row] = await database.execute<{ readonly name: string }>(
      "SELECT table_name AS name FROM collection_registry WHERE collection_id = ?",
      [collection]
    )
    return `"${row!.name}"`
  }
  const [items, comments] = [await table(itemsId), await table(commentsId)]
  return async (question: string, limit = 20): Promise<ReadonlyArray<ScanHit>> => {
    const words = wordsOf(question)
    if (words.length === 0) return []
    const patterns = words.map((word) => `%${JSON.stringify(word).slice(1, -1).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
    // A number is a field of its own in the stored JSON, so `#12` is looked for in the check only.
    const like = (row: string) => patterns.map((p) => p.startsWith("%#") ? "1" : `${row}.value LIKE ? ESCAPE '\\'`).join(" AND ")
    const params = patterns.filter((pattern) => !pattern.startsWith("%#"))
    const found = await database.execute<{ readonly item: string; readonly comment: string | null }>(
      `SELECT i.value AS item, NULL AS comment FROM ${items} i WHERE ${like("i")}
       UNION ALL SELECT i.value, c.value FROM ${comments} c JOIN ${items} i ON i.key = 's:' || json_extract(c.value, '$.itemId')
       WHERE ${like("c")} LIMIT 512`,
      [...params, ...params]
    )
    const hits = new Map<number, ScanHit>()
    for (const row of found) {
      const item = JSON.parse(row.item) as Item
      const comment = row.comment === null ? undefined : JSON.parse(row.comment) as Comment
      const body = comment === undefined ? item.body : comment.body
      const text = comment === undefined ? `${item.title} #${item.number}\n${body}` : body
      if (item.deletedAt !== null || comment?.deletedAt != null || !every(text.toLowerCase(), words)) continue
      if (!hits.has(item.number)) hits.set(item.number, { number: item.number, title: item.title, snippet: snippetOf(body, words) })
      if (hits.size === limit) break
    }
    return [...hits.values()]
  }
}
