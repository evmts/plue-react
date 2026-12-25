/**
 * A checkout as `Files`.
 *
 * A read costs one `stat` when the file has not changed. Files a claim has to
 * be searched for in are found by name, then by an index of the words lines
 * start by naming. The index is only built when a subject has left its file,
 * keeps to a SQLite file when given one, and re-reads only changed files.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { type Files, safePath } from "./evidence.ts"

/** The first word of a line that could name something, after the words that introduce it. */
const introducing = "export|default|declare|abstract|async|const|let|var|function|class|interface|type|enum|" +
  "namespace|def|fn|func|pub|struct|public|private|protected|static|readonly"
const naming = new RegExp(
  `^[ \\t]*(?:(?:${introducing})[ \\t*]+)*["'\`]?([@\\p{L}_$][\\p{L}\\p{N}_$]*(?:[.\\-/:@+#][\\p{L}\\p{N}_$]+)*)`,
  "gmu"
)
const indexable = /\.(?:[cm]?[jt]sx?|vibe|json|ya?ml|toml|md|py|rs|go|java|kt|rb|sh|sql|css|zig)$/
const skipped = /^(node_modules|\.git|\.jj|dist|build|coverage)$/
/** Shorter words name too many things for a move to be told from a coincidence. */
const shortest = 6
/** A word that starts lines in more files than this does not point at one. */
const widest = 32

export interface Options {
  /** A SQLite file that keeps the name index between processes. */
  readonly index?: string | undefined
  /**
   * How long a directory listing may be reused, in milliseconds. A file that moved within that time may be taken for
   * gone. At 0 every lookup lists the tree again, which takes seconds on a large one. Reads are never reused.
   */
  readonly relistMs?: number | undefined
  /** Larger files are not read. */
  readonly maxBytes?: number | undefined
}

export interface Checkout extends Files {
  /** Brings the name index up to date and answers how many files it read. */
  readonly refresh: () => number
  /** Files read, files checked and time spent on the index since the last call. */
  readonly spent: () => { readonly reads: number; readonly stats: number; readonly indexMs: number }
  readonly close: () => void
}

export const checkout = (root: string, options: Options = {}): Checkout => {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  const relistMs = options.relistMs ?? 5_000
  const held = new Map<string, { readonly version: string; readonly text: string }>()
  let [reads, stats, indexMs] = [0, 0, 0]

  const versionOf = (path: string): { readonly version: string; readonly size: number } | undefined => {
    stats++
    const stat = statSync(join(root, path), { throwIfNoEntry: false })
    return stat === undefined || !stat.isFile()
      ? undefined
      : { version: `${stat.mtimeMs}:${stat.size}:${stat.ino}`, size: stat.size }
  }
  const read = (path: string): string | undefined => {
    if (!safePath(path)) return undefined
    const now = versionOf(path)
    if (now === undefined) return undefined
    if (now.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`)
    const known = held.get(path)
    if (known?.version === now.version) return known.text
    reads++
    const text = readFileSync(join(root, path), "utf8")
    held.delete(path)
    held.set(path, { version: now.version, text })
    if (held.size > 512) held.delete(held.keys().next().value!)
    return text
  }

  let listing: {
    readonly at: number
    readonly paths: Array<string>
    readonly named: Map<string, Array<string>>
    /** The answers `successors` already gave from this listing. */
    readonly successors: Map<string, ReadonlyArray<string>>
  } | undefined
  const listed = () => {
    if (listing !== undefined && performance.now() - listing.at < relistMs) return listing
    const paths: Array<string> = []
    const named = new Map<string, Array<string>>()
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) {
          if (!skipped.test(entry.name)) visit(path)
        } else if (entry.isFile()) {
          const own = relative(root, path)
          paths.push(own)
          const same = named.get(entry.name)
          if (same === undefined) named.set(entry.name, [own])
          else same.push(own)
        }
      }
    }
    visit(root)
    listing = { at: performance.now(), paths, named, successors: new Map() }
    refreshed = false
    return listing
  }

  let database: DatabaseSync | undefined
  let refreshed = false
  const index = () => {
    if (database !== undefined) return database
    database = new DatabaseSync(options.index ?? ":memory:")
    database.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, version TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS names (word TEXT, path TEXT, PRIMARY KEY (word, path)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS names_path ON names (path);`)
    return database
  }
  const refresh = (): number => {
    const { paths } = listed()
    if (refreshed) return 0
    const started = performance.now()
    const db = index()
    const known = new Map(
      (db.prepare("SELECT path, version FROM files").all() as Array<{ path: string; version: string }>)
        .map(({ path, version }) => [path, version])
    )
    const [forget, drop] = [
      db.prepare("DELETE FROM names WHERE path = ?"),
      db.prepare("DELETE FROM files WHERE path = ?")
    ]
    const [keep, name] = [
      db.prepare("INSERT OR REPLACE INTO files (path, version) VALUES (?, ?)"),
      db.prepare("INSERT OR IGNORE INTO names (word, path) VALUES (?, ?)")
    ]
    let changed = 0
    db.exec("BEGIN IMMEDIATE")
    try {
      for (const path of paths) {
        if (!indexable.test(path)) continue
        const now = versionOf(path)
        const before = known.get(path)
        known.delete(path)
        if (now === undefined || now.version === before) continue
        if (before !== undefined) forget.run(path)
        keep.run(path, now.version)
        changed++
        if (now.size > 512 * 1024) continue
        const words = new Set<string>()
        for (const match of readFileSync(join(root, path), "utf8").matchAll(naming)) {
          if (match[1]!.length >= shortest) words.add(match[1]!)
        }
        for (const word of words) name.run(word, path)
      }
      for (const path of known.keys()) {
        forget.run(path)
        drop.run(path)
      }
      db.exec("COMMIT")
    } catch (cause) {
      db.exec("ROLLBACK")
      throw cause
    }
    refreshed = true
    indexMs += performance.now() - started
    return changed
  }

  return {
    read,
    refresh,
    successors: (path) => {
      const { named, successors } = listed()
      let known = successors.get(path)
      if (known === undefined) {
        const parts = new Set(path.split("/"))
        known = (named.get(basename(path)) ?? [])
          .map((other) => ({ other, shared: other.split("/").filter((part) => parts.has(part)).length }))
          .sort((a, b) => b.shared - a.shared || (a.other < b.other ? -1 : 1))
          .slice(0, 400).map(({ other }) => other)
        successors.set(path, known)
      }
      return known
    },
    naming: (word) => {
      if (word.length < shortest) return []
      refresh()
      const query = index().prepare("SELECT path FROM names WHERE word = ? ORDER BY path LIMIT ?")
      const paths = (query.all(word, widest + 1) as Array<{ path: string }>).map(({ path }) => path)
      return paths.length > widest ? [] : paths
    },
    spent: () => {
      const spent = { reads, stats, indexMs }
      ;[reads, stats, indexMs] = [0, 0, 0]
      return spent
    },
    close: () => database?.close()
  }
}
