/**
 * Archives every commit of a live WAL database, from outside its writers.
 *
 * The follower never writes to the database and asks its writers for nothing.
 * What makes the archive complete is a lease: an open read transaction, which
 * SQLite must not recycle the WAL underneath. Two connections pass the lease
 * hand over hand, the next one beginning before the last one ends, and only
 * after everything committed so far is archived. So at each handover either
 *
 *   - the WAL still holds frames the database file lacks. The lease pins them,
 *     and the WAL cannot restart; or
 *   - the database file already holds every frame. All of them are archived,
 *     and the lease stops later frames from being copied out of the WAL, so it
 *     restarts at most once, from exactly the state the archive ends at.
 *
 * Either way no commit can disappear between two polls. When nobody holds a
 * lease (the follower was down), the next start compares the archive with the
 * store page by page and records any difference as one `gap` commit.
 *
 * Run it in a process of its own. POSIX drops all of a process's locks on a
 * file when any descriptor for it closes, so the descriptors opened here stay
 * open for the life of the process.
 */
import { fstatSync, mkdirSync, openSync } from "node:fs"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Archive, type PageChange, type State } from "./Archive.ts"
import {
  frameHeaderSize,
  type IndexHeader,
  readFully,
  readIndexHeader,
  readWalStart,
  scanFrames,
  type Sums,
  walHeaderSize,
  WalMoved
} from "./Wal.ts"

export interface FollowerOptions {
  readonly database: string
  readonly directory: string
  /**
   * WAL frames after which the follower copies the WAL into the database, so
   * the WAL restarts. Under SQLite's own 1000 this moves checkpoints out of the
   * writers' commits.
   */
  readonly checkpointFrames?: number | undefined
  /** Log bytes after which the next restore would replay too much: write a new base. */
  readonly rebaseBytes?: number | undefined
}

export class FollowerBusy extends Error {}

export class Follower {
  readonly archive: Archive
  readonly counters = { polls: 0, commits: 0, checkpoints: 0, blockedCheckpoints: 0, writerLocks: 0, bases: 0, gaps: 0 }
  readonly #owner: DatabaseSync
  readonly #leases: [DatabaseSync, DatabaseSync]
  readonly #writer: DatabaseSync
  readonly #main: number
  readonly #wal: number
  readonly #shm: number
  readonly #checkpointFrames: number
  readonly #rebaseBytes: number
  readonly #pageSize: number
  /** Newest archived frame of each page in this WAL generation. */
  readonly #frames = new Map<number, number>()
  #salt: string
  /** Whether the lease may keep the WAL from restarting. */
  #pinned = true
  #frame: number
  #sums: Sums
  #pages: number
  #checkpointed = ""
  #rebase: Generator<void, void> | undefined

  constructor(options: FollowerOptions) {
    const database = resolve(options.database)
    this.#checkpointFrames = options.checkpointFrames ?? 500
    mkdirSync(options.directory, { recursive: true, mode: 0o700 })
    // The OS releases this lock when the process dies, so a crashed follower
    // never has to be cleaned up after.
    this.#owner = new DatabaseSync(join(options.directory, "owner.lock"))
    try {
      this.#owner.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE")
    } catch {
      this.#owner.close()
      throw new FollowerBusy(`another follower owns ${options.directory}`)
    }
    this.archive = new Archive(options.directory)
    const open = () => {
      const db = new DatabaseSync(database)
      db.exec("PRAGMA busy_timeout = 250; PRAGMA wal_autocheckpoint = 0")
      return db
    }
    this.#leases = [open(), open()]
    this.#writer = open()
    const mode = this.#leases[0].prepare("PRAGMA journal_mode").get() as { journal_mode: string }
    if (mode.journal_mode !== "wal") throw new Error(`${database} is in ${mode.journal_mode} mode, not WAL`)
    this.#begin(this.#leases[0])
    this.#main = openSync(database, "r")
    this.#wal = openSync(`${database}-wal`, "r")
    this.#shm = openSync(`${database}-shm`, "r")

    const header = this.#header()
    // The WAL index knows no page size until its first frame.
    this.#pageSize = (this.#leases[0].prepare("PRAGMA page_size").get() as { page_size: number }).page_size
    this.#salt = header.salt
    this.#pages = header.frames > 0 ? header.pages : fstatSync(this.#main).size / this.#pageSize
    this.#rebaseBytes = options.rebaseBytes ?? Math.max(16 << 20, Math.floor(this.#pages * this.#pageSize / 2))
    // Once the database file holds every frame, the WAL may restart at any
    // moment and is not needed. Otherwise the lease keeps its frames in place.
    const { frames, sums } = header
    const recycled = header.backfilled >= frames
    this.#frame = recycled ? frames : 0
    this.#sums = recycled ? sums : readWalStart(this.#wal, header.salt)
    const end = this.archive.head
    if (end === undefined) {
      this.#sums = this.#index(frames)
      this.#frame = frames
      const wal = { salt: this.#salt, frame: this.#frame, sums: this.#sums }
      const info = { seq: 0, at: Date.now(), pageSize: this.#pageSize, pages: this.#pages, wal }
      for (const _ of this.archive.writeBase(info, (page) => this.#live(page)));
      this.counters.bases++
    } else {
      const state = this.archive.materialize(end.seq)
      try {
        this.#resume(state, end.wal, frames)
      } finally {
        state.close()
      }
    }
    this.poll()
  }

  /**
   * Archives everything committed so far and returns the newest sequence.
   * When this returns, those commits are on the archive's disk.
   */
  poll(): number {
    this.counters.polls++
    const { backfilled, frames } = this.#header()
    // Once the WAL is copied back, a lease begun before that is all that stops
    // it restarting, and a peer waiting to truncate holds the writer lock.
    if (this.#take() || (this.#pinned && backfilled >= frames)) this.#handOver()
    return this.archive.head!.seq
  }

  /** Work that can wait for a quiet moment: checkpoints and new bases. */
  maintain(): void {
    if (this.#frame >= this.#checkpointFrames && this.#checkpointed !== `${this.#salt}:${this.#frame}`) {
      this.#checkpoint()
    }
    if (this.#rebase === undefined && this.archive.replayBytes > this.#rebaseBytes) {
      this.#rebase = this.archive.rebase()
    }
    if (this.#rebase?.next().done === true) {
      this.#rebase = undefined
      this.counters.bases++
    }
  }

  /** Compares the archive's newest state with the live store, page by page. */
  check(): { readonly seq: number; readonly differentPages: ReadonlyArray<number> } {
    this.poll()
    this.archive.refresh()
    const { changes, seq } = this.#compareHead()
    return { seq, differentPages: changes.map((change) => change.page) }
  }

  /** Ends the leases. The three raw descriptors are left for process exit. */
  close(): void {
    this.poll()
    for (const db of [...this.#leases, this.#writer, this.#owner]) {
      if (db.isTransaction) db.exec("ROLLBACK")
      db.close()
    }
    this.archive.close()
  }

  #begin(db: DatabaseSync): void {
    db.exec("BEGIN")
    db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
  }

  /** Archives up to the committed end of the WAL; answers whether anything was new. */
  #take(): boolean {
    const header = this.#header()
    if (header.salt !== this.#salt) {
      // The WAL restarted from a state the lease proves is fully archived.
      this.#frames.clear()
      this.#salt = header.salt
      this.#frame = 0
    }
    if (header.frames <= this.#frame) return false
    // An emptied WAL has no header until its first frame, so read it here.
    if (this.#frame === 0) this.#sums = readWalStart(this.#wal, header.salt)
    this.#archiveTo(header.frames, header.sums, (page) => this.#live(page))
    return true
  }

  /**
   * Moves the lease to the newest commit. Commits that landed before the new
   * lease began are archived while the old one still protects them, so the
   * database file never holds a frame the archive lacks.
   */
  #handOver(): void {
    const [current, next] = this.#leases
    const before = this.#header()
    this.#begin(next)
    this.#take()
    // A lease begun on a fully copied WAL reads the database file alone.
    const after = this.#header()
    this.#pinned = before.backfilled < before.frames || after.salt !== before.salt || after.frames !== before.frames
    current.exec("COMMIT")
    this.#leases.reverse()
  }

  #header(): IndexHeader {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const header = readIndexHeader(this.#shm)
      if (header !== undefined) return header
    }
    throw new Error("the WAL index never settled")
  }

  /** A page as of the last archived commit, from the live files. */
  #live(page: number): Buffer {
    const content = Buffer.alloc(this.#pageSize)
    const frame = this.#frames.get(page)
    if (frame === undefined) readFully(this.#main, content, (page - 1) * this.#pageSize)
    else {
      const at = walHeaderSize + (frame - 1) * (frameHeaderSize + this.#pageSize) + frameHeaderSize
      if (readFully(this.#wal, content, at) !== content.length) throw new WalMoved(`frame ${frame}`)
    }
    return content
  }

  /** Notes which frame holds each page up to `to`, archiving nothing. */
  #index(to: number): Sums {
    if (to <= this.#frame) return this.#sums
    const header = { salt: this.#salt, pageSize: this.#pageSize }
    return scanFrames(this.#wal, header, this.#frame, to, this.#sums, ({ page }, number) => {
      this.#frames.set(page, number)
    })
  }

  /** Splits frames into commits and appends one record for each. */
  #archiveTo(to: number, expected: Sums, before: (page: number) => Buffer): void {
    const batch: Array<Parameters<Archive["append"]>[0][number]> = []
    const commitFrames = new Map<number, number>()
    const ends: Array<{ readonly frame: number; readonly pages: number; readonly frames: Map<number, number> }> = []
    // A commit's running checksum is the one its last frame carries.
    const header = { salt: this.#salt, pageSize: this.#pageSize }
    const sums = scanFrames(this.#wal, header, this.#frame, to, this.#sums, ({ commitPages, page }, number) => {
      commitFrames.set(page, number)
      if (commitPages > 0) {
        ends.push({ frame: number, pages: commitPages, frames: new Map(commitFrames) })
        commitFrames.clear()
      }
    })
    if (sums[0] !== expected[0] || sums[1] !== expected[1] || ends.at(-1)?.frame !== to) {
      throw new WalMoved(`the WAL index and the WAL disagree at frame ${to}`)
    }
    const at = Date.now()
    const frameSums = Buffer.allocUnsafe(8)
    for (const end of ends) {
      const changes: Array<PageChange> = []
      let schema = false
      const pagesBefore = this.#pages
      const old = new Map<number, Buffer>()
      const zeros = Buffer.alloc(this.#pageSize)
      const beforeOf = (page: number) => page > pagesBefore ? zeros : before(page)
      for (const page of end.frames.keys()) old.set(page, beforeOf(page))
      // A shrinking commit drops pages it never writes; keep what they held.
      for (let page = end.pages + 1; page <= pagesBefore; page++) old.set(page, beforeOf(page))
      for (const [page, frame] of end.frames) this.#frames.set(page, frame)
      // A growing commit may leave new pages unwritten; keep what a reader sees.
      for (let page = pagesBefore + 1; page <= end.pages; page++) if (!old.has(page)) old.set(page, zeros)
      for (const [page, previous] of old) {
        const after = page > end.pages ? zeros : this.#live(page)
        if (page === 1) schema = previous.readUInt32BE(40) !== after.readUInt32BE(40)
        if (!after.equals(previous)) changes.push({ page, before: previous, after })
      }
      readFully(this.#wal, frameSums, walHeaderSize + (end.frame - 1) * (frameHeaderSize + this.#pageSize) + 16)
      batch.push({
        at,
        gap: false,
        schema,
        pagesBefore,
        pages: end.pages,
        changes,
        wal: { salt: this.#salt, frame: end.frame, sums: [frameSums.readUInt32BE(0), frameSums.readUInt32BE(4)] }
      })
      this.#pages = end.pages
    }
    this.archive.append(batch)
    this.#sums = sums
    this.#frame = to
    this.counters.commits += batch.length
  }

  /**
   * Continues an archive another follower started. If the WAL still holds the
   * last archived frame, nothing was recycled and every commit made meanwhile
   * is there to archive. If not, the difference becomes one gap commit.
   */
  #resume(state: State, last: Archive["bases"][number]["wal"], frames: number): void {
    if (last.salt === this.#salt && this.#frame === 0 && last.frame <= frames) {
      const at = last.frame === 0 ? this.#sums : this.#index(last.frame)
      if (last.frame === 0 || (at[0] === last.sums[0] && at[1] === last.sums[1])) {
        const pagesNow = this.#pages
        this.#sums = at
        this.#frame = last.frame
        this.#pages = state.pages
        // The database file may already hold later frames, so the page before
        // each change comes from the archive while catching up.
        if (frames > last.frame) this.#catchUp(state, this.#header())
        if (this.#compareHead().changes.length === 0) return
        this.#pages = pagesNow
      }
      this.#frames.clear()
      this.#frame = 0
      this.#sums = readWalStart(this.#wal, this.#salt)
    }
    this.#sums = this.#index(frames)
    this.#frame = Math.max(this.#frame, frames)
    const { changes, pages } = this.#compareHead()
    if (changes.length === 0 && pages === this.#pages) return
    this.counters.gaps++
    this.archive.append([{
      at: Date.now(),
      gap: true,
      schema: changes.some((change) =>
        change.page === 1 && Buffer.from(change.before).readUInt32BE(40) !== Buffer.from(change.after).readUInt32BE(40)
      ),
      pagesBefore: pages,
      pages: this.#pages,
      changes,
      wal: { salt: this.#salt, frame: this.#frame, sums: this.#sums }
    }])
  }

  #catchUp(state: State, header: IndexHeader): void {
    this.#archiveTo(
      header.frames,
      header.sums,
      (page) => this.#frames.has(page) ? this.#live(page) : state.read(page)
    )
  }

  /** The archive's newest state against the live store at the same commit. */
  #compareHead(): { readonly seq: number; readonly pages: number; readonly changes: ReadonlyArray<PageChange> } {
    const state = this.archive.materialize(this.archive.head!.seq)
    try {
      return { seq: state.seq, pages: state.pages, changes: this.#differences(state) }
    } finally {
      state.close()
    }
  }

  #differences(state: State): Array<PageChange> {
    const changes: Array<PageChange> = []
    for (let page = 1; page <= Math.max(state.pages, this.#pages); page++) {
      const before = state.read(page)
      const after = page > this.#pages ? Buffer.alloc(this.#pageSize) : this.#live(page)
      if (!before.equals(after)) changes.push({ page, before, after })
    }
    return changes
  }


  /**
   * Copies the WAL into the database file so its next writer restarts it. No
   * writer waits, unless they keep it from finishing until the WAL is four
   * times the limit; then the follower takes the writer lock for one pass.
   */
  #checkpoint(): void {
    const attempt = (): boolean => {
      this.poll()
      this.#handOver()
      const result = this.#leases[1].prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        busy: number
        log: number
        checkpointed: number
      }
      this.poll()
      this.#handOver()
      const done = result.busy === 0 && result.log === result.checkpointed && this.#frame === result.log
      if (done) this.#checkpointed = `${this.#salt}:${this.#frame}`
      return done
    }
    this.counters.checkpoints++
    if (attempt()) return
    this.counters.blockedCheckpoints++
    if (this.#frame < this.#checkpointFrames * 4) return
    try {
      this.#writer.exec("BEGIN IMMEDIATE")
    } catch {
      return
    }
    this.counters.writerLocks++
    try {
      attempt()
    } finally {
      this.#writer.exec("ROLLBACK")
    }
  }
}
