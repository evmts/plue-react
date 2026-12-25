/**
 * The best improvement on the current stack: keep the SQL store and its
 * transactions, but let each event ask the database whether a situation just
 * became true, and keep one row for each open deadline. No polling, and no
 * matcher state: every answer is an indexed query for the last few facts.
 *
 * It answers on arrival, so it has no allowance for late events.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite"
import type { NextBoundary } from "../src/Matcher.ts"
import { accepts, type AnyOf, type Event, type Situation, type Start, subject } from "../src/Situation.ts"

const schema = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, now INTEGER NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS facts (
  situation TEXT NOT NULL, key TEXT NOT NULL, role INTEGER NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (situation, key, role, at, id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deadlines (
  due INTEGER NOT NULL, situation TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (situation, key, at, id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deadlines_due ON deadlines (due);
CREATE TABLE IF NOT EXISTS starts (
  id TEXT PRIMARY KEY, situation TEXT NOT NULL, flow_id TEXT NOT NULL, key TEXT NOT NULL,
  at INTEGER NOT NULL, started_at INTEGER NOT NULL, evidence TEXT NOT NULL, run_id TEXT
) STRICT;
`

interface Mark {
  readonly at: number
  readonly id: string
}

const unless = 99

export class Requery {
  readonly db: DatabaseSync
  private readonly situations: ReadonlyArray<Situation>
  private readonly routes = new Map<string, Array<{ situation: Situation; roles: Array<[number, AnyOf]> }>>()
  private readonly byId = new Map<string, Situation>()
  private readonly next: NextBoundary
  private readonly sql: Record<
    "event" | "fact" | "recent" | "latest" | "deadline" | "answer" | "due" | "done" | "between" | "start",
    StatementSync
  >

  constructor(path: string, situations: ReadonlyArray<Situation>, options: { next: NextBoundary; since: number }) {
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ${schema}`)
    this.situations = situations
    this.next = options.next
    const prepare = (text: string) => this.db.prepare(text)
    this.sql = {
      event: prepare("INSERT INTO events (id, now, type, at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING"),
      fact: prepare("INSERT INTO facts (situation, key, role, at, id) VALUES (?, ?, ?, ?, ?)"),
      recent: prepare(
        `SELECT at, id FROM facts WHERE situation = ? AND key = ? AND role = 0 AND (at, id) <= (?, ?)
         ORDER BY at DESC, id DESC LIMIT ?`
      ),
      latest: prepare(
        `SELECT at, id FROM facts WHERE situation = ? AND key = ? AND role = ? AND (at, id) < (?, ?)
         ORDER BY at DESC, id DESC LIMIT 1`
      ),
      deadline: prepare("INSERT INTO deadlines (due, situation, key, at, id) VALUES (?, ?, ?, ?, ?)"),
      answer: prepare("DELETE FROM deadlines WHERE situation = ? AND key = ? AND (at, id) < (?, ?)"),
      due: prepare("SELECT due, situation, key, at, id FROM deadlines WHERE due < ? ORDER BY due LIMIT 1"),
      done: prepare("DELETE FROM deadlines WHERE situation = ? AND key = ? AND at = ? AND id = ?"),
      between: prepare(
        "SELECT 1 FROM facts WHERE situation = ? AND key = '' AND role = 0 AND at BETWEEN ? AND ? LIMIT 1"
      ),
      start: prepare(
        `INSERT INTO starts (id, situation, flow_id, key, at, started_at, evidence) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`
      )
    }
    for (const situation of situations) {
      const { when } = situation
      this.byId.set(situation.id, situation)
      const roles: Array<[number, AnyOf]> = when._tag === "Count"
        ? [[0, when.of]]
        : when._tag === "Absent"
        ? [[1, when.no], [0, when.after]]
        : when._tag === "Sequence"
        ? [[unless, when.unless], ...when.steps.map((step, index): [number, AnyOf] => [index, step])]
        : when._tag === "All"
        ? [[unless, when.unless], ...when.of.map((member, index): [number, AnyOf] => [index, member])]
        : [[0, when.expected]]
      for (const type of new Set(roles.flatMap(([, filters]) => filters.map((filter) => filter.type)))) {
        this.routes.set(type, [...(this.routes.get(type) ?? []), { situation, roles }])
      }
      if (when._tag === "Overdue") this.expect(situation, options.since)
    }
  }

  private expect(situation: Situation, after: number): void {
    if (situation.when._tag !== "Overdue") return
    const { cron, timezone, within } = situation.when
    const boundary = this.next(cron, timezone, after)
    this.sql.deadline.run(boundary + within, situation.id, "", boundary, "")
  }

  /** One transaction for one delivery. */
  ingest(events: ReadonlyArray<Event>, now: number): void {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.expire(now)
      for (const event of events) {
        const { changes } = this.sql.event.run(event.id, now, event.type, event.at, JSON.stringify(event.data))
        if (changes === 1) this.match(event, now)
      }
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  tick(now: number): void {
    this.db.exec("BEGIN IMMEDIATE")
    this.expire(now)
    this.db.exec("COMMIT")
  }

  starts(): Array<Pick<Start, "situation" | "key" | "at"> & { readonly startedAt: number }> {
    const all = this.db.prepare("SELECT situation, key, at, started_at AS startedAt FROM starts ORDER BY rowid")
    return all.all() as never
  }

  private start(situation: Situation, key: string, anchor: string, at: number, now: number, evidence: Array<string>) {
    const id = JSON.stringify([situation.id, key, anchor])
    this.sql.start.run(id, situation.id, situation.flowId, key, at, now, JSON.stringify(evidence))
  }

  private expire(now: number): void {
    for (;;) {
      const row = this.sql.due.get(now) as { due: number; situation: string; key: string; at: number; id: string }
        | undefined
      if (row === undefined) return
      const situation = this.byId.get(row.situation)!
      this.sql.done.run(row.situation, row.key, row.at, row.id)
      if (situation.when._tag === "Overdue") {
        if (this.sql.between.get(row.situation, row.at, row.due) === undefined) {
          this.start(situation, "", new Date(row.at).toISOString(), row.due, now, [])
        }
        this.expect(situation, row.at)
      } else this.start(situation, row.key, row.id, row.due, now, [row.id])
    }
  }

  private match(event: Event, now: number): void {
    for (const { roles, situation } of this.routes.get(event.type) ?? []) {
      const key = subject(situation.by, event.data)
      if (key === undefined) continue
      const mine = roles.filter(([, filters]) => accepts(filters, event)).map(([role]) => role)
      if (mine.length === 0) continue
      const { when } = situation
      if (when._tag === "Absent") {
        if (mine.includes(1)) this.sql.answer.run(situation.id, key, event.at, event.id)
        if (mine.includes(0)) this.sql.deadline.run(event.at + when.within, situation.id, key, event.at, event.id)
        continue
      }
      const before = when._tag === "All" ? this.newest(situation, key, event) : undefined
      for (const role of mine) this.sql.fact.run(situation.id, key, role, event.at, event.id)
      if (mine[0] === unless || when._tag === "Overdue") continue
      if (when._tag === "Count") {
        const found: unknown = this.sql.recent.all(situation.id, key, event.at, event.id, when.atLeast + 1)
        const rows = found as Array<Mark>
        const reached = (from: number): boolean =>
          rows[from + when.atLeast - 1] !== undefined &&
          rows[from + when.atLeast - 1]!.at >= rows[from]!.at - when.within
        if (reached(0) && !reached(1)) {
          const evidence = rows.slice(0, when.atLeast).map((row) => row.id).reverse()
          this.start(situation, key, event.id, event.at, now, evidence)
        }
      } else if (when._tag === "Sequence") {
        if (!mine.includes(when.steps.length - 1)) continue
        const chain: Array<Mark> = [event]
        for (let role = when.steps.length - 2; role >= 0 && chain[0] !== undefined; role--) {
          chain.unshift(this.last(situation, key, role, chain[0]) as Mark)
        }
        const first = chain[0]
        if (first === undefined || event.at - first.at > when.within) continue
        const stop = this.last(situation, key, unless, event)
        if (stop !== undefined && after(stop, first)) continue
        this.start(situation, key, first.id, event.at, now, chain.map((mark) => mark.id))
      } else {
        const complete = this.complete(situation, key, event)
        if (complete === undefined) continue
        const still = before !== undefined && before.role !== unless && before.at >= event.at - when.within &&
          this.complete(situation, key, before) !== undefined
        if (!still) this.start(situation, key, event.id, event.at, now, complete)
      }
    }
  }

  private last(situation: Situation, key: string, role: number, mark: Mark): Mark | undefined {
    return this.sql.latest.get(situation.id, key, role, mark.at, mark.id) as Mark | undefined
  }

  /** The newest fact of any role before `mark`. */
  private newest(situation: Situation, key: string, mark: Mark): (Mark & { readonly role: number }) | undefined {
    if (situation.when._tag !== "All") return undefined
    let newest: (Mark & { readonly role: number }) | undefined
    for (const role of [...situation.when.of.keys(), unless]) {
      const found = this.last(situation, key, role, mark)
      if (found !== undefined && (newest === undefined || after(found, newest))) newest = { ...found, role }
    }
    return newest
  }

  /** The evidence that the set was complete at `mark`, or `undefined`. */
  private complete(situation: Situation, key: string, mark: Mark): Array<string> | undefined {
    if (situation.when._tag !== "All") return undefined
    const through = { at: mark.at, id: `${mark.id}\u0000` }
    const cut = this.last(situation, key, unless, through)
    const evidence: Array<string> = []
    for (const role of situation.when.of.keys()) {
      const found = this.last(situation, key, role, through)
      if (found === undefined || found.at < mark.at - situation.when.within) return undefined
      if (cut !== undefined && !after(found, cut)) return undefined
      evidence.push(found.id)
    }
    return [...new Set(evidence)]
  }
}

const after = (a: Mark, b: Mark): boolean => a.at > b.at || (a.at === b.at && a.id > b.id)
