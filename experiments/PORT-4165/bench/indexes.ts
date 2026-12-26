/** Which FTS5 index to keep: size, write time and lookup time of each candidate over the same rows, in Node's SQLite. */
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { make, questions } from "./corpus.ts"

const corpus = make(fileURLToPath(new URL("../../..", import.meta.url)))
const asked = questions(corpus, 20)
const rows = [
  ...corpus.items.map((item) => [`${item.title} #${item.number}`, item.body] as const),
  ...corpus.comments.map((comment) => ["", comment.body] as const)
]
const words = (text: string) => text.toLowerCase().split(/\s+/).map((word) => `"${word}"`).join(" ")
const prefixes = (text: string) => text.toLowerCase().split(/\s+/).map((word) => `"${word}"*`).join(" ")
const grams = (text: string) =>
  text.toLowerCase().split(/\s+/).flatMap((word) => Array.from({ length: Math.max(0, word.length - 2) }, (_, i) => `"${word.slice(i, i + 3)}"`)).join(" ")

for (
  const [options, query] of [
    ["tokenize='unicode61', prefix='3'", prefixes],
    ["tokenize='trigram'", words],
    ["tokenize='trigram', detail=none", grams]
  ] as const
) {
  const database = new DatabaseSync(":memory:")
  database.exec(`CREATE VIRTUAL TABLE t USING fts5(title, body, content='', contentless_delete=1, ${options})`)
  const insert = database.prepare("INSERT INTO t (title, body) VALUES (?, ?)")
  const from = performance.now()
  for (let i = 0; i < rows.length; i += 128) {
    database.exec("BEGIN")
    for (const row of rows.slice(i, i + 128)) insert.run(...row)
    database.exec("COMMIT")
  }
  const writeMs = performance.now() - from
  const size = database.prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size").get() as { bytes: number }
  const select = database.prepare("SELECT rowid AS id FROM t WHERE t MATCH ? ORDER BY bm25(t, 10, 1) LIMIT 64")
  const numbers = new Map(corpus.items.map((item) => [item.id, item.number]))
  const itemOf = (id: number) =>
    id <= corpus.items.length ? corpus.items[id - 1]!.number : numbers.get(corpus.comments[id - corpus.items.length - 1]!.itemId)!
  let ms = 0
  const missed: Record<string, number> = {}
  for (const question of asked) {
    const at = performance.now()
    const found = new Set((select.all(query(question.text)) as Array<{ id: number }>).map(({ id }) => itemOf(id)))
    ms += performance.now() - at
    missed[question.kind] = (missed[question.kind] ?? 0) + question.truth.filter((number) => !found.has(number)).length
  }
  console.log(JSON.stringify({ options, writeMs: Math.round(writeMs), indexMb: Math.round(size.bytes / 1e5) / 10, meanLookupMs: Math.round(ms / asked.length * 100) / 100, missed }))
}
