/**
 * The durable record of one external write, kept so that a lost answer can be
 * settled by any later process.
 *
 * The attempt counter is the fence. A sender must move it forward, durably,
 * before it sends; of several processes that decide to send again, one wins
 * and the others see a newer attempt and go back to looking.
 */
import { DatabaseSync } from "node:sqlite"

export interface Row {
  readonly key: string
  readonly service: string
  readonly input: string
  /** The identity stamped on the write. Minted once, never derived from content. */
  readonly identity: string
  /** Sends started so far. */
  readonly attempt: number
  /** When the newest send started. */
  readonly sentAt: number
  /** Whether some send has no definite answer yet. */
  readonly open: boolean
  /** The remote state read before the first send, for writes that set a state. */
  readonly before: string | null
  /** The final verdict as JSON, or null. */
  readonly verdict: string | null
}

export class Ledger {
  readonly #db: DatabaseSync

  constructor(path: string) {
    this.#db = new DatabaseSync(path)
    this.#db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")
    this.#db.exec(`CREATE TABLE IF NOT EXISTS writes(
      key TEXT PRIMARY KEY, service TEXT NOT NULL, input TEXT NOT NULL, identity TEXT NOT NULL UNIQUE,
      attempt INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL DEFAULT 0,
      before TEXT, verdict TEXT) STRICT`)
  }

  /** Records the intent, or answers the existing row. */
  admit(key: string, service: string, input: string, identity: string): Row {
    this.#db.prepare("INSERT OR IGNORE INTO writes(key, service, input, identity) VALUES(?,?,?,?)")
      .run(key, service, input, identity)
    return this.get(key)!
  }

  get(key: string): Row | undefined {
    const row = this.#db.prepare("SELECT * FROM writes WHERE key = ?").get(key) as Record<string, any> | undefined
    return row && {
      key: row.key,
      service: row.service,
      input: row.input,
      identity: row.identity,
      attempt: row.attempt,
      sentAt: row.sent_at,
      open: row.open === 1,
      before: row.before,
      verdict: row.verdict
    }
  }

  remember(key: string, before: string): void {
    this.#db.prepare("UPDATE writes SET before = ? WHERE key = ? AND before IS NULL").run(before, key)
  }

  /** Claims the next send. False when another process claimed it first. */
  claim(key: string, attempt: number, now: number): boolean {
    return this.#db.prepare(
      "UPDATE writes SET attempt = attempt + 1, sent_at = ?, open = 1 WHERE key = ? AND attempt = ? AND verdict IS NULL"
    ).run(now, key, attempt).changes === 1
  }

  /** The newest send was definitely not applied and nothing older is in doubt. */
  close(key: string, attempt: number): void {
    this.#db.prepare("UPDATE writes SET open = 0 WHERE key = ? AND attempt = ?").run(key, attempt)
  }

  /** Records the verdict. The first one stands. */
  finish(key: string, verdict: string): string {
    this.#db.prepare("UPDATE writes SET verdict = ?, open = 0 WHERE key = ? AND verdict IS NULL").run(verdict, key)
    return this.get(key)!.verdict!
  }

  /** Evidence that arrives by itself, such as a verified delivery webhook. */
  report(identity: string, verdict: string): boolean {
    return this.#db.prepare("UPDATE writes SET verdict = ?, open = 0 WHERE identity = ? AND verdict IS NULL")
      .run(verdict, identity).changes === 1
  }

  /** Writes a dead process left without a verdict. */
  unsettled(): ReadonlyArray<string> {
    return this.#db.prepare("SELECT key FROM writes WHERE verdict IS NULL ORDER BY sent_at").all().map((r) =>
      String(r.key)
    )
  }

  dispose(): void {
    this.#db.close()
  }
}
