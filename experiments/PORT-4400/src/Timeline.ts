/**
 * What a person does with an archive: list commits, pick a moment, open the
 * store as it was, or write that state out as a file or a backup directory.
 * Nothing here needs the live database, which may be gone.
 */
import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Archive, ArchiveCorrupt, type Commit, type State } from "./Archive.ts"
import { encodeWal, readFully } from "./Wal.ts"

/**
 * A moment: a commit number, a time (`Date` or ISO text), `latest`, or
 * `before-schema-change`, the last commit before the newest migration.
 */
export type Moment = number | Date | string

export interface View {
  readonly seq: number
  readonly path: string
  readonly database: DatabaseSync
  readonly close: () => void
}

export class Timeline {
  readonly archive: Archive

  constructor(directory: string) {
    if (!existsSync(directory)) throw new Error(`${directory} does not exist`)
    this.archive = new Archive(directory)
    if (this.archive.head === undefined) throw new Error(`${directory} holds no complete base`)
  }

  get commits(): ReadonlyArray<Commit> {
    return this.archive.commits
  }

  /** Resolves a moment to the newest commit at or before it. */
  find(moment: Moment): number {
    const first = this.archive.bases[0]!
    const last = this.archive.head!.seq
    if (typeof moment === "number") return moment
    if (moment === "latest") return last
    if (moment === "before-schema-change") {
      const change = this.commits.findLast((commit) => commit.schema)
      if (change === undefined) throw new RangeError("no commit in this archive changed the schema")
      return change.seq - 1
    }
    if (typeof moment === "string" && /^\d+$/.test(moment)) return Number(moment)
    const time = moment instanceof Date ? moment.getTime() : Date.parse(moment)
    if (Number.isNaN(time)) throw new RangeError(`not a commit, a time, latest or before-schema-change: ${moment}`)
    if (time < first.at) throw new RangeError(`the archive starts at ${new Date(first.at).toISOString()}`)
    return this.commits.findLast((commit) => commit.at <= time)?.seq ?? first.seq
  }

  /**
   * Opens the store as of `moment`, read-only, without copying it. The base
   * gets a second name, and the pages that changed since become the WAL beside
   * that name, which SQLite reads through as usual.
   */
  open(moment: Moment, directory = join(this.archive.directory, "views")): View {
    const state = this.archive.materialize(this.find(moment))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, `at-${state.seq}-${randomBytes(6).toString("hex")}.db`)
    try {
      const pages = [...state.changed].sort(([a], [b]) => a - b)
      if (pages.length === 0) pages.push([1, state.read(1)])
      writeFileSync(`${path}-wal`, encodeWal(state.pageSize, state.pages, pages, randomBytes(8)), { mode: 0o600 })
    } finally {
      state.close()
    }
    linkSync(this.archive.basePath(state.base), path)
    const database = new DatabaseSync(path, { readOnly: true })
    return {
      seq: state.seq,
      path,
      database,
      close: () => {
        database.close()
        for (const name of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(name)) unlinkSync(name)
      }
    }
  }

  /** Writes the store as of `moment` to a new file, proving the base on the way. */
  restore(moment: Moment, target: string): { readonly seq: number; readonly sha256: string; readonly bytes: number } {
    const state = this.archive.materialize(this.find(moment))
    try {
      return { seq: state.seq, ...write(state, this.archive.basePath(state.base), target) }
    } finally {
      state.close()
    }
  }

  /**
   * Writes the store as of `moment` as a backup directory that
   * `DisasterRecovery.verify`, `restore` and `restoreAndFence` accept, so a
   * past commit comes back through the engine's own ownership fence.
   */
  backup(moment: Moment, directory: string): { readonly seq: number; readonly sha256: string; readonly bytes: number } {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (readdirSync(directory).length > 0) throw new Error(`${directory} is not empty`)
    const seq = this.find(moment)
    const view = this.open(seq)
    let migrations: ReadonlyArray<unknown>
    try {
      migrations = view.database.prepare(
        "SELECT migration_id AS migrationId, name FROM flows_migrations ORDER BY migration_id"
      ).all()
    } finally {
      view.close()
    }
    const written = this.restore(seq, join(directory, "store.sqlite3"))
    const createdAtMs = Math.floor(this.commits.find((commit) => commit.seq === seq)?.at ?? this.archive.bases[0]!.at)
    writeFileSync(
      join(directory, "manifest.json"),
      `${
        JSON.stringify(
          {
            formatVersion: 1,
            createdAtMs,
            database: { file: "store.sqlite3", sha256: written.sha256, sizeBytes: written.bytes, migrations },
            artifacts: []
          },
          null,
          2
        )
      }\n`,
      { mode: 0o600, flush: true }
    )
    return written
  }
}

/** One pass over the base: check it against its manifest, overlay the changed pages, hash the result. */
const write = (state: State, basePath: string, target: string): { readonly sha256: string; readonly bytes: number } => {
  const { base, changed, pageSize, pages } = state
  const source = openSync(basePath, "r")
  const fd = openSync(target, "wx", 0o600)
  const before = createHash("sha256")
  const after = createHash("sha256")
  try {
    const step = Math.max(1, Math.floor((1 << 20) / pageSize))
    const block = Buffer.allocUnsafe(step * pageSize)
    for (let first = 1; first <= Math.max(base.pages, pages); first += step) {
      const part = (count: number) => block.subarray(0, Math.max(0, Math.min(step, count - first + 1)) * pageSize)
      block.fill(0)
      readFully(source, part(base.pages), (first - 1) * pageSize)
      before.update(part(base.pages))
      for (let page = first; page < first + step; page++) changed.get(page)?.copy(block, (page - first) * pageSize)
      after.update(part(pages))
      for (let done = 0; done < part(pages).length;) done += writeSync(fd, part(pages), done)
    }
    if (before.digest("hex") !== base.sha256) {
      unlinkSync(target)
      throw new ArchiveCorrupt(`base ${base.seq} does not match its manifest`)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
    closeSync(source)
  }
  return { sha256: after.digest("hex"), bytes: pages * pageSize }
}
