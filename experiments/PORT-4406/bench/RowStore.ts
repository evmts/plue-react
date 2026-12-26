/**
 * The best this file found for the current design: still one SQLite row per event, still addressed by run and
 * sequence, with everything a schema change can save. Names are interned, the derivable event id and the redundant
 * indexes are gone, and each body is deflated against a dictionary taken from the table itself.
 *
 * It exists to be measured. It keeps identities and replay, so it is a fair rival and not a straw man.
 */

import { DatabaseSync, type StatementSync } from "node:sqlite"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import type { Row } from "../src/SegmentFormat.ts"

const sequenceBits = 2 ** 24

export const build = (from: string, to: string): void => {
  const source = new DatabaseSync(from, { readOnly: true })
  const target = new DatabaseSync(to)
  target.exec(`
    CREATE TABLE names (id INTEGER PRIMARY KEY, text TEXT NOT NULL UNIQUE);
    CREATE TABLE events (
      id INTEGER PRIMARY KEY, source INTEGER NOT NULL, source_seq INTEGER NOT NULL, at INTEGER NOT NULL,
      type INTEGER NOT NULL, event_id TEXT, body BLOB NOT NULL
    );
    CREATE TABLE dictionary (bytes BLOB NOT NULL);`)
  const total = Number(source.prepare("SELECT COUNT(*) AS n FROM flows_journal_events").get()!["n"])
  const bodyOf = (row: Record<string, unknown>) => `${String(row["payload_json"])}\n${String(row["meta_json"])}`
  // Deflate looks back 32 KiB, so that is all a dictionary can hold.
  const sample = source.prepare("SELECT * FROM flows_journal_events WHERE rowid % ? = 0").all(
    Math.max(1, Math.floor(total / 200))
  )
  const dictionary = Buffer.from(sample.map((row) => bodyOf(row).slice(0, 400)).join("\n")).subarray(0, 32 * 1024)
  target.prepare("INSERT INTO dictionary VALUES (?)").run(dictionary)
  const add = target.prepare("INSERT INTO names (text) VALUES (?) ON CONFLICT DO NOTHING")
  const find = target.prepare("SELECT id FROM names WHERE text = ?")
  const known = new Map<string, number>()
  const nameOf = (text: string): number => {
    let id = known.get(text)
    if (id === undefined) {
      add.run(text)
      known.set(text, id = Number(find.get(text)!["id"]))
    }
    return id
  }
  const insert = target.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, NULL, ?)")
  target.exec("BEGIN")
  for (const row of source.prepare("SELECT * FROM flows_journal_events ORDER BY run_id, seq").iterate()) {
    insert.run(
      nameOf(String(row["run_id"])) * sequenceBits + Number(row["seq"]),
      nameOf(String(row["source_id"])),
      row["source_seq"]!,
      row["emitted_at_ms"]!,
      nameOf(String(row["event_type"])),
      deflateRawSync(bodyOf(row), { dictionary, level: 9 })
    )
  }
  target.exec("COMMIT; CREATE UNIQUE INDEX identity ON events (source, source_seq, id); VACUUM")
  source.close()
  target.close()
}

/** Reads a page as the journal does: a run, an exclusive cursor and a limit. */
export const reader = (filename: string) => {
  const database = new DatabaseSync(filename, { readOnly: true })
  const dictionary = database.prepare("SELECT bytes FROM dictionary").get()!["bytes"] as Uint8Array
  const run: StatementSync = database.prepare("SELECT id FROM names WHERE text = ?")
  const page: StatementSync = database.prepare(`
    SELECT events.id, source.text AS source, source_seq, at, type.text AS type, body
    FROM events JOIN names AS source ON source.id = events.source JOIN names AS type ON type.id = events.type
    WHERE events.id > ? AND events.id < ? ORDER BY events.id LIMIT ?`)
  return (runId: string, after: number, limit: number): ReadonlyArray<Omit<Row, "eventId">> => {
    const base = Number(run.get(runId)!["id"]) * sequenceBits
    return page.all(base + after, base + sequenceBits, limit).map((row) => {
      const [payloadJson, metaJson] = inflateRawSync(row["body"] as Uint8Array, { dictionary }).toString().split("\n")
      return {
        runId,
        seq: Number(row["id"]) - base,
        sourceId: String(row["source"]),
        sourceSeq: Number(row["source_seq"]),
        emittedAtMs: Number(row["at"]),
        eventType: String(row["type"]),
        payloadJson: payloadJson!,
        metaJson: metaJson!
      }
    })
  }
}
