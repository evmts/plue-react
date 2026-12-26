/**
 * A checkout as a map from path to Git object, and the changes that turn one map into another on disk.
 *
 * Both walks are generators that yield between files, so the host that drives them can let timers and other fibers
 * run. `true` marks a point where the caller may still give up; a restore that has begun yields `false`.
 */
import * as fs from "node:fs"
import { join } from "node:path"
import { GitCheckout, isIgnored, parseRules, type Rules, type Tracked } from "./GitCheckout.ts"
import { type FileEntry, type Files, objectId } from "./ObjectStore.ts"

export type Steps<A> = Generator<boolean, A, void>

/** A file the snapshot cannot capture. Nothing is recorded: a silent omission would be a lie about the tree. */
export class Refusal extends Error {}
/** Something on disk that no snapshot holds stands where a restore must write. */
export class Obstruction extends Error {}

/** What the last scan saw at a path. `hashedAt` is when its content was read. */
export interface Seen extends FileEntry {
  readonly size: number
  readonly mtime: number
  readonly ctime: number
  readonly ino: number
  readonly hashedAt: number
}

export const TEMPORARY = ".smithers-restore-"
const RESERVED: ReadonlySet<string> = new Set([".git", ".jj"])
const errno = (cause: unknown): string | undefined => (cause as NodeJS.ErrnoException | undefined)?.code
const absent = (cause: unknown): boolean => errno(cause) === "ENOENT" || errno(cause) === "ENOTDIR"

export const lstat = (path: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(path)
  } catch (cause) {
    if (absent(cause)) return undefined
    throw cause
  }
}

const see = (entry: FileEntry, stats: fs.Stats, hashedAt: number): Seen => ({
  mode: entry.mode,
  oid: entry.oid,
  size: stats.size,
  mtime: stats.mtimeMs,
  ctime: stats.ctimeMs,
  ino: stats.ino,
  hashedAt
})

/**
 * Whether `seen` still describes the file, without reading it. An edit in the same clock tick as the read leaves the
 * timestamps equal, so a file is believed only when it was read well after its last change: 50 ms where the file
 * system keeps fractions of a millisecond, past two seconds where it does not. ctime is compared because a tool can
 * set mtime back, as `cp -p` and `tar` do, but not ctime.
 */
const unchanged = (seen: Seen | undefined, stats: fs.Stats): seen is Seen => {
  if (
    seen === undefined || seen.size !== stats.size || seen.mtime !== stats.mtimeMs || seen.ctime !== stats.ctimeMs
    || seen.ino !== stats.ino
  ) return false
  const fine = stats.mtimeMs % 1 !== 0 || stats.ctimeMs % 1 !== 0
  return seen.hashedAt - Math.max(stats.mtimeMs, stats.ctimeMs) > (fine ? 50 : 2100)
}

const isExecutable = (mode: number): boolean => (mode & 0o100) !== 0
const modeOf = (stats: fs.Stats, known: FileEntry | undefined): "100644" | "100755" =>
  // Windows has no executable bit; the last recorded mode stands.
  (process.platform === "win32" ? known?.mode === "100755" : isExecutable(stats.mode)) ? "100755" : "100644"

/** Reads one regular file whole, again if it changed underneath. */
const readStable = (path: string): { readonly content: Buffer; readonly stats: fs.Stats; readonly stable: boolean } => {
  for (let attempt = 0;; attempt++) {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const before = fs.fstatSync(fd)
      const content = fs.readFileSync(fd)
      const stats = fs.fstatSync(fd)
      const still = before.mtimeMs === stats.mtimeMs && before.ctimeMs === stats.ctimeMs
      const stable = still && content.length === stats.size
      if (stable || attempt === 2) return { content, stats, stable }
    } finally {
      fs.closeSync(fd)
    }
  }
}

export interface ScanOptions {
  readonly root: string
  /** Paths relative to `root` that hold Smithers' own state. */
  readonly exclude: ReadonlySet<string>
  /** A file that marks a directory as another workspace of the same store. */
  readonly laneMarker: string
  readonly git: GitCheckout | undefined
  readonly seen: ReadonlyMap<string, Seen>
  /** Paths captured even if a rule ignores them. */
  readonly also: Iterable<string>
  readonly write: (oid: string, content: Buffer) => void
}
export interface Scan {
  readonly files: Map<string, Seen>
  readonly temporaries: ReadonlyArray<string>
  readonly hashed: number
}

/** Captures every file that is tracked or not ignored, as jj does: nested repositories are left alone. */
export function* scan(options: ScanOptions): Steps<Scan> {
  const { also, exclude, git, laneMarker, root, seen, write } = options
  const state = laneMarker.slice(0, laneMarker.indexOf("/"))
  const files = new Map<string, Seen>(), temporaries: Array<string> = []
  const index: Tracked = git?.tracked() ?? { paths: new Set(), links: new Map() }
  const extra = new Set(also)
  const isTracked = (path: string): boolean => seen.has(path) || index.paths.has(path) || extra.has(path)
  let ancestors: Set<string> | undefined
  // Built only when an ignored directory turns up: the directories that hold a tracked path.
  const holdsTracked = (path: string): boolean => {
    if (ancestors === undefined) {
      ancestors = new Set()
      for (const paths of [seen.keys(), index.paths, extra]) {
        for (const tracked of paths) {
          for (let at = tracked.lastIndexOf("/"); at > 0; at = tracked.lastIndexOf("/", at - 1)) {
            const parent = tracked.slice(0, at)
            if (ancestors.has(parent)) break
            ancestors.add(parent)
          }
        }
      }
    }
    return ancestors.has(path)
  }
  const outer: Array<Rules> = []
  if (git !== undefined) {
    const rules = join(git.commonDirectory, "info", "exclude")
    if (fs.existsSync(rules)) outer.push(parseRules(fs.readFileSync(rules, "utf8"), ""))
  }
  let hashed = 0, steps = 0
  const pending: Array<{ readonly path: string; readonly levels: ReadonlyArray<Rules>; readonly ignored: boolean }> = [
    { path: "", levels: outer, ignored: false }
  ]
  while (pending.length > 0) {
    const { ignored, levels: above, path: directory } = pending.pop()!
    const prefix = directory === "" ? "" : `${directory}/`
    let listed: Array<fs.Dirent>
    try {
      listed = fs.readdirSync(join(root, directory), { withFileTypes: true })
    } catch (cause) {
      if (directory !== "" && absent(cause)) continue
      if (errno(cause) === "EACCES") throw new Refusal(`cannot list ${JSON.stringify(directory)}`)
      throw cause
    }
    const isOther = (entry: fs.Dirent): boolean =>
      RESERVED.has(entry.name) || (entry.name === state && fs.existsSync(join(root, directory, laneMarker)))
    if (directory !== "" && listed.some(isOther)) continue
    let levels = above
    if (listed.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      levels = [...above, parseRules(fs.readFileSync(join(root, directory, ".gitignore"), "utf8"), prefix)]
    }
    for (const entry of listed) {
      const path = prefix + entry.name
      if (RESERVED.has(entry.name) || exclude.has(path) || index.links.has(path)) continue
      if (entry.name.startsWith(TEMPORARY)) {
        temporaries.push(path)
        continue
      }
      if (++steps % 32 === 0) yield true
      if (entry.isDirectory()) {
        const skip = ignored || isIgnored(levels, path, true)
        if (!skip || holdsTracked(path)) pending.push({ path, levels, ignored: skip })
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if ((ignored || isIgnored(levels, path, false)) && !isTracked(path)) continue
      const file = join(root, path)
      const stats = lstat(file)
      if (stats === undefined) {
        // Listed and gone is a race; listed under a name that decoding replaced is a file no path here can name.
        if (entry.name.includes("\uFFFD")) throw new Refusal(`the name of ${JSON.stringify(path)} is not UTF-8`)
        continue
      }
      const known = seen.get(path)
      if (unchanged(known, stats) && stats.isSymbolicLink() === (known.mode === "120000")) {
        const mode = known.mode === "120000" ? known.mode : modeOf(stats, known)
        files.set(path, mode === known.mode ? known : { ...known, mode })
        continue
      }
      hashed++
      const hashedAt = Date.now()
      try {
        if (stats.isSymbolicLink()) {
          const content = fs.readlinkSync(file, { encoding: "buffer" })
          const oid = objectId("blob", content)
          write(oid, content)
          files.set(path, see({ mode: "120000", oid }, stats, hashedAt))
        } else if (stats.isFile()) {
          const { content, stable, stats: read } = readStable(file)
          const oid = objectId("blob", content)
          write(oid, content)
          files.set(path, see({ mode: modeOf(read, known), oid }, read, stable ? hashedAt : 0))
        }
      } catch (cause) {
        if (absent(cause)) continue
        throw new Refusal(`cannot read ${JSON.stringify(path)}: ${(cause as Error).message}`)
      }
      yield true
    }
  }
  for (const [path, oid] of index.links) {
    files.set(path, { mode: "160000", oid, size: 0, mtime: 0, ctime: 0, ino: 0, hashedAt: 0 })
  }
  return { files, hashed, temporaries }
}

export const same = (a: FileEntry | undefined, b: FileEntry | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.mode === b.mode && a.oid === b.oid)

/** The paths two trees disagree on, in path order. */
export const changedPaths = (from: Files, to: Files): Array<string> => {
  const paths: Array<string> = []
  for (const [path, entry] of from) if (!same(entry, to.get(path))) paths.push(path)
  for (const path of to.keys()) if (!from.has(path)) paths.push(path)
  return paths.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

const parentsOf = (path: string): Array<string> => {
  const parents: Array<string> = []
  for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) parents.push(path.slice(0, at))
  return parents
}

/** The files a restore writes and removes. */
export interface Plan {
  readonly writes: ReadonlyArray<string>
  readonly removals: ReadonlyArray<string>
}

/**
 * Plans how to make `paths` match `to`, given that they hold what `now` says. Everything that could refuse is checked
 * here, before the first change: what stands in the way, and that every object is present and intact.
 */
export function* plan(
  root: string,
  now: Files,
  to: Files,
  paths: ReadonlyArray<string>,
  read: (oid: string) => Buffer
): Steps<Plan> {
  const writes = paths.filter((path) => to.has(path) && to.get(path)!.mode !== "160000")
  const removals = paths.filter((path) => now.has(path) && !to.has(path) && now.get(path)!.mode !== "160000")
  const going = new Set(removals)
  const directories = new Set<string>()
  for (const path of writes) {
    for (const parent of parentsOf(path)) {
      if (directories.has(parent)) continue
      const stats = lstat(join(root, parent))
      if (stats !== undefined && !stats.isDirectory() && !going.has(parent)) {
        throw new Obstruction(`${JSON.stringify(parent)} is ignored and stands where the snapshot has a directory`)
      }
      directories.add(parent)
    }
    if (!now.has(path) && lstat(join(root, path))?.isDirectory()) {
      const held: Array<string> = [path]
      while (held.length > 0) {
        const directory = held.pop()!
        for (const entry of fs.readdirSync(join(root, directory), { withFileTypes: true })) {
          const child = `${directory}/${entry.name}`
          if (entry.isDirectory()) held.push(child)
          else if (!going.has(child)) {
            throw new Obstruction(`${JSON.stringify(child)} is ignored and stands where the snapshot has a file`)
          }
        }
      }
    }
    const { mode, oid } = to.get(path)!
    if (objectId("blob", read(oid)) !== oid) throw new Error(`object ${oid} (${mode} ${path}) is damaged`)
    yield true
  }
  return { removals, writes }
}

/** Carries a plan out. Each file is replaced by a rename, so a reader or a crash sees the old file or the new one. */
export function* apply(
  root: string,
  { removals, writes }: Plan,
  to: Files,
  read: (oid: string) => Buffer,
  token: string
): Steps<Map<string, Seen>> {
  const seen = new Map<string, Seen>()
  for (const path of removals) {
    // A parent that became a link would lead the removal outside the checkout; what it named is already gone.
    if (parentsOf(path).some((parent) => !(lstat(join(root, parent))?.isDirectory() ?? false))) continue
    try {
      fs.unlinkSync(join(root, path))
    } catch (cause) {
      if (!absent(cause)) throw cause
    }
    for (const parent of parentsOf(path).reverse()) {
      try {
        fs.rmdirSync(join(root, parent))
      } catch {
        break
      }
    }
    yield false
  }
  const made = new Set<string>()
  for (const path of writes) {
    const entry = to.get(path)!, target = join(root, path)
    for (const parent of parentsOf(path)) {
      if (made.has(parent)) continue
      const stats = lstat(join(root, parent))
      if (stats === undefined) fs.mkdirSync(join(root, parent))
      else if (!stats.isDirectory()) throw new Obstruction(`${JSON.stringify(parent)} stopped being a directory`)
      made.add(parent)
    }
    const slash = path.lastIndexOf("/")
    const temporary = join(root, path.slice(0, slash + 1), `${TEMPORARY}${token}`)
    const content = read(entry.oid)
    const before = lstat(target)
    try {
      if (entry.mode === "120000") {
        fs.symlinkSync(content, temporary)
      } else {
        // Keeps an existing file's own permissions, within the umask, changing only whether it can be executed.
        const kept = before?.isFile() ? before.mode & 0o666 : 0o666
        const mode = entry.mode === "100755" ? kept | ((kept & 0o444) >> 2) : kept
        fs.writeFileSync(temporary, content, { flag: "wx", mode })
      }
      // Only empty directories can be left here: the plan refused any other.
      if (before?.isDirectory()) emptyOut(target)
      fs.renameSync(temporary, target)
    } catch (cause) {
      if (lstat(temporary) !== undefined) fs.unlinkSync(temporary)
      throw cause
    }
    seen.set(path, see(entry, fs.lstatSync(target), Date.now()))
    yield false
  }
  return seen
}

/** Removes a directory that holds nothing but directories. */
const emptyOut = (directory: string): void => {
  for (const name of fs.readdirSync(directory)) emptyOut(join(directory, name))
  fs.rmdirSync(directory)
}
