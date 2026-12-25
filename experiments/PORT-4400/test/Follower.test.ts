import { openSync, readFileSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, test } from "vitest"
import { Follower, FollowerBusy } from "../src/Follower.ts"
import { Timeline } from "../src/Timeline.ts"
import { encodeWal, readIndexHeader, scanFrames, walHeaderSize } from "../src/Wal.ts"
import { digest, fresh, integrity, random, wal } from "./harness.ts"

/** One random transaction: rows, big values, schema changes, VACUUM. */
const step = (db: DatabaseSync, next: () => number, i: number) => {
  const pick = next()
  const rows = (count: number, size: number) => {
    db.exec("BEGIN IMMEDIATE")
    const insert = db.prepare("INSERT INTO items (k, v, b) VALUES (?, ?, ?)")
    for (let n = 0; n < count; n++) {
      insert.run(Math.floor(next() * 1e6), "v".repeat(Math.floor(next() * size)), Buffer.alloc(Math.floor(next() * size), i))
    }
    db.exec("COMMIT")
  }
  if (pick < 0.45) rows(1 + Math.floor(next() * 4), 400)
  else if (pick < 0.52) rows(1, 60_000)
  else if (pick < 0.55) rows(400, 300)
  else if (pick < 0.72) db.prepare("UPDATE items SET v = ? WHERE id % 7 = ?").run(`u${i}`, i % 7)
  else if (pick < 0.86) db.prepare("DELETE FROM items WHERE id % 5 = ?").run(i % 5)
  else if (pick < 0.9) db.exec(`CREATE TABLE t${i} (a TEXT); INSERT INTO t${i} VALUES ('x')`)
  else if (pick < 0.93) db.exec(`CREATE INDEX ix${i} ON items (k, v)`)
  else if (pick < 0.96) {
    const extra = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 't%' LIMIT 1").get()
    if (extra !== undefined) db.exec(`DROP TABLE ${(extra as { name: string }).name}`)
  } else db.exec("VACUUM")
}

describe("every commit is a restore point", () => {
  test.each([1, 2, 3, 4])("random history %i reads back exactly at every commit, while peers checkpoint", (seed) => {
    const directory = fresh("fuzz")
    const next = random(seed)
    const db = wal(join(directory, "store.db"))
    if (seed % 2 === 0) db.exec("PRAGMA auto_vacuum = FULL; VACUUM")
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, k INTEGER, v TEXT, b BLOB)")
    const peer = new DatabaseSync(join(directory, "store.db"))
    const archive = join(directory, "archive")
    const options = { database: join(directory, "store.db"), directory: archive, checkpointFrames: 60, rebaseBytes: 250_000 }
    let follower = new Follower(options)
    const expected = new Map([[follower.poll(), digest(db)]])
    // The follower never sees `before`: it must archive each commit on its own.
    for (let i = 1; i <= 120; i++) {
      const before = follower.archive.head!.seq
      step(db, next, i)
      if (peer.isTransaction) peer.exec("COMMIT")
      if (next() < 0.3) peer.exec(`PRAGMA wal_checkpoint(${["PASSIVE", "FULL", "RESTART", "TRUNCATE"][i % 4]})`)
      if (next() < 0.2) {
        peer.exec("BEGIN")
        peer.prepare("SELECT count(*) FROM items").get()
      }
      const seq = follower.poll()
      if (seq > before) expected.set(seq, digest(db))
      follower.maintain()
      if (i % 50 === 0) {
        follower.close()
        follower = new Follower(options)
        expect(follower.counters.gaps).toBe(0)
      }
    }
    expect(follower.check().differentPages).toEqual([])
    const timeline = new Timeline(archive)
    expect(timeline.archive.bases.length).toBeGreaterThan(1)
    let compared = 0
    for (const [seq, state] of expected) {
      const view = timeline.open(seq)
      expect(digest(view.database), `commit ${seq}`).toBe(state)
      if (compared++ % 10 === 0) expect(integrity(view.database)).toBe("ok")
      view.close()
    }
    expect(compared).toBeGreaterThan(80)
    const target = join(directory, "restored.db")
    const middle = [...expected.keys()][60]!
    timeline.restore(middle, target)
    const restored = new DatabaseSync(target)
    expect(digest(restored)).toBe(expected.get(middle))
    for (const open of [restored, peer, db]) open.close()
    follower.close()
  }, 60_000)

  test("only one follower owns an archive, and a non-WAL file is refused", () => {
    const directory = fresh("owner")
    const db = wal(join(directory, "store.db"))
    db.exec("CREATE TABLE t (a)")
    const options = { database: join(directory, "store.db"), directory: join(directory, "archive") }
    const follower = new Follower(options)
    expect(() => new Follower(options)).toThrow(FollowerBusy)
    follower.close()
    new DatabaseSync(join(directory, "plain.db")).exec("CREATE TABLE t (a)")
    expect(() => new Follower({ database: join(directory, "plain.db"), directory: join(directory, "other") })).toThrow(
      /not WAL/
    )
  })
})

test("an idle follower does not hold up a peer that truncates the WAL", () => {
  // A blocked TRUNCATE keeps the writer lock for its whole busy timeout.
  const directory = fresh("truncate")
  const file = join(directory, "store.db")
  const db = wal(file)
  db.exec("CREATE TABLE t (a)")
  const follower = new Follower({ database: file, directory: join(directory, "archive") })
  const busy = (mode: string) => (db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as { busy: number }).busy
  for (let i = 0; i < 5; i++) {
    db.exec("INSERT INTO t VALUES (1)")
    follower.poll()
    busy("PASSIVE")
    follower.poll()
    expect(busy("TRUNCATE"), `round ${i}`).toBe(0)
  }
  expect(follower.check()).toEqual({ seq: 5, differentPages: [] })
  follower.close()
})

describe("a follower that was down", () => {
  const history = (recycle: boolean) => {
    const directory = fresh("down")
    const db = wal(join(directory, "store.db"))
    db.exec("CREATE TABLE t (a)")
    const options = { database: join(directory, "store.db"), directory: join(directory, "archive") }
    const first = new Follower(options)
    db.exec("INSERT INTO t VALUES (1)")
    expect(first.poll()).toBe(1)
    first.close()
    for (const value of [2, 3, 4]) db.exec(`INSERT INTO t VALUES (${value})`)
    if (recycle) db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const second = new Follower(options)
    db.exec("INSERT INTO t VALUES (5)")
    second.poll()
    const timeline = new Timeline(options.directory)
    const rows = timeline.commits.map((commit) => {
      const view = timeline.open(commit.seq)
      const { n } = view.database.prepare("SELECT count(*) AS n FROM t").get() as { n: number }
      view.close()
      return commit.gap ? `gap to ${n}` : n
    })
    expect(second.check().differentPages).toEqual([])
    second.close()
    db.close()
    return rows
  }

  test("archives each missed commit while the WAL still holds them", () => {
    expect(history(false)).toEqual([1, 2, 3, 4, 5])
  })

  test("says so when the WAL was recycled, and carries on from the store's real state", () => {
    expect(history(true)).toEqual([1, "gap to 4", 5])
  })
})

describe("negative controls", () => {
  test("a tailer without the lease loses commits on a schedule the follower survives", () => {
    const history = (follow: boolean) => {
      const directory = fresh(follow ? "lease" : "no-lease")
      const file = join(directory, "store.db")
      const db = wal(file)
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)")
      const follower = follow ? new Follower({ database: file, directory: join(directory, "archive") }) : undefined
      const shm = openSync(`${file}-shm`, "r")
      let position = { salt: "", frame: 0 }
      let seen = 0
      const tail = () => {
        const header = readIndexHeader(shm)!
        if (header.salt !== position.salt) position = { salt: header.salt, frame: 0 }
        seen += header.frames - position.frame
        position = { salt: header.salt, frame: header.frames }
      }
      tail()
      const start = follower?.poll() ?? seen
      for (let round = 0; round < 20; round++) {
        // Two commits between polls, with a peer recycling the WAL between them.
        db.exec("INSERT INTO t DEFAULT VALUES")
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        db.exec("INSERT INTO t DEFAULT VALUES")
        if (follower === undefined) tail()
        else follower.poll()
      }
      const archived = (follower?.poll() ?? seen) - start
      const differences = follower?.check().differentPages.length
      follower?.close()
      db.close()
      return { archived, differences }
    }
    expect(history(true)).toEqual({ archived: 40, differences: 0 })
    expect(history(false).archived).toBeLessThan(40)
  })

  test("a commit marker that never committed is not archived", () => {
    const directory = fresh("marker")
    const file = join(directory, "store.db")
    const db = wal(file)
    db.exec("CREATE TABLE t (a); INSERT INTO t VALUES (1)")
    const follower = new Follower({ database: file, directory: join(directory, "archive") })
    db.exec("INSERT INTO t VALUES (2)")
    const seq = follower.poll()
    // What a COMMIT leaves behind when its fsync fails: a whole, valid frame
    // with a commit marker that the WAL index never accepted.
    const [shm, log] = [openSync(`${file}-shm`, "r"), openSync(`${file}-wal`, "r+")]
    const header = readIndexHeader(shm)!
    const size = 24 + header.pageSize
    const content = Buffer.alloc(header.pageSize, 7)
    const forged = encodeWal(header.pageSize, header.pages, [[2, content]], Buffer.from(header.salt, "hex"))
      .subarray(walHeaderSize)
    const sums = chain(forged, header.sums)
    forged.writeUInt32BE(sums[0], 16)
    forged.writeUInt32BE(sums[1], 20)
    writeSync(log, forged, 0, size, walHeaderSize + header.frames * size)
    let markers = 0
    scanFrames(log, header, header.frames, header.frames + 1, header.sums, (frame) => (markers += frame.commitPages))
    expect(markers).toBeGreaterThan(0)
    expect(follower.poll()).toBe(seq)
    expect(follower.check().differentPages).toEqual([])
    follower.close()
  })

  test("damage to the log or the base is refused, and earlier commits stay readable", () => {
    const directory = fresh("damage")
    const db = wal(join(directory, "store.db"))
    db.exec("CREATE TABLE t (a)")
    const archive = join(directory, "archive")
    const follower = new Follower({ database: join(directory, "store.db"), directory: archive })
    for (let i = 0; i < 10; i++) db.exec(`INSERT INTO t VALUES (${i})`)
    expect(follower.poll()).toBe(10)
    const records = follower.archive.commits as unknown as ReadonlyArray<{ file: string; offset: number; bytes: number }>
    const { file, offset } = records[6]!
    follower.close()
    const log = readFileSync(file)
    log[offset + 112]! ^= 1
    writeFileSync(file, log)
    const timeline = new Timeline(archive)
    expect(timeline.find("latest")).toBe(6)
    expect(() => timeline.open(7)).toThrow(RangeError)
    const view = timeline.open(6)
    expect(view.database.prepare("SELECT count(*) AS n FROM t").get()).toMatchObject({ n: 6 })
    view.close()
    // The base is one file; rot anywhere in it must stop a restore.
    const base = timeline.archive.bases[0]!
    const rotten = readFileSync(timeline.archive.basePath(base))
    rotten[rotten.length - 1]! ^= 1
    const other = new Timeline(archive)
    const path = join(directory, "rotten.db")
    writeFileSync(path, rotten)
    Object.defineProperty(other.archive, "basePath", { value: () => path })
    expect(() => other.restore(0, join(directory, "refused.db"))).toThrow(/does not match its manifest/)
    // The WAL still holds the lost commits, so the next follower archives them again.
    const again = new Follower({ database: join(directory, "store.db"), directory: archive })
    expect(again.counters).toMatchObject({ commits: 4, gaps: 0 })
    expect(again.check()).toEqual({ seq: 10, differentPages: [] })
    again.close()
  })
})

const chain = (frame: Buffer, [a, b]: readonly [number, number]): readonly [number, number] => {
  let s0 = a
  let s1 = b
  for (let i = 0; i < frame.length; i += 8) {
    if (i === 8 || i === 16) continue
    s0 = (s0 + frame.readUInt32LE(i) + s1) >>> 0
    s1 = (s1 + frame.readUInt32LE(i + 4) + s0) >>> 0
  }
  return [s0, s1]
}
