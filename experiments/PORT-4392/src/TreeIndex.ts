/**
 * A live index of one tree: which files a search admits, and for each file a
 * signature of the three- and five-byte sequences it holds.
 *
 * Nothing in it is trusted. Every use compares each directory and file with
 * `lstat` (ctime included, so a restored mtime does not hide a write) and
 * rereads what moved. A signature can only say "cannot match" or "may match";
 * files that may match are read and scanned. An index can therefore cost
 * time, never an answer.
 */
import { createCipheriv, createHash } from "node:crypto"
import * as fs from "node:fs"
import * as nodePath from "node:path"
import { Contract, Ignore, type Path, type Scope, Walk } from "./base.ts"
import type { Need } from "./pattern.ts"
import { isBinary } from "./scan.ts"

/** Entries changed this recently may change again within one clock tick, so they are reread next time. */
const SETTLE_MS = 50
/** Work done between two chances for the host to interrupt. */
const SLICE_MS = 12
/** Larger files are left to the original peer, which streams them. */
const MAX_FILE_BYTES = 256 * 1024 * 1024

const BINARY = 1
const FOLDS = 2 // Holds a non-ASCII letter that matches an ASCII one when case is ignored.
const UNREADABLE = 4
const UNSETTLED = 8
const OVERSIZE = 16

interface Stamp {
  readonly size: number
  readonly mtime: number
  readonly ctime: number
  readonly ino: number
}
interface Entry extends Stamp {
  readonly flags: number
  /** Word offset into the arena, and log2 of the signature's bits. */
  readonly offset: number
  readonly bits: number
}

const stampOf = (stat: fs.Stats): Stamp => ({
  size: stat.size,
  mtime: stat.mtimeMs,
  ctime: stat.ctimeMs,
  ino: stat.ino
})
const same = (left: Stamp, right: fs.Stats): boolean =>
  left.ctime === right.ctimeMs && left.mtime === right.mtimeMs && left.size === right.size && left.ino === right.ino
const lstat = (path: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}
const stat = (path: string): fs.Stats | undefined => {
  try {
    return fs.statSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

// ASCII letters fold to lower case; line breaks end a sequence, as they end a line.
const FOLD = Uint8Array.from({ length: 256 }, (_, byte) => byte >= 65 && byte <= 90 ? byte + 32 : byte)
FOLD[10] = 0
FOLD[13] = 0
const KELVIN = Buffer.from("\u212a")
const LONG_S = Buffer.from("\u017f")

// Three-byte grams are their 24 bits. Five-byte grams are five classes of five bits: a class for each letter,
// and one each for digits, `_` and `$`, blanks, other ASCII, and the rest. Three finds short texts. Five tells
// `validatePattern` from a file that says both "validate" and "pattern", as a file of any length usually does.
const LONG = 1 << 25
const CLASS = Uint8Array.from({ length: 256 }, (_, byte) => {
  const letter = FOLD[byte]! - 96
  if (letter >= 1 && letter <= 26) return letter
  if (byte >= 48 && byte <= 57) return 27
  if (byte === 95 || byte === 36) return 28
  if (byte === 32 || byte === 9) return 29
  return byte < 128 ? 30 : 31
})
const seen = new Uint32Array(1 << 21)
let grams = new Int32Array(1 << 16)
/** Collects the distinct grams of `bytes` into `grams` and returns how many. */
const collect = (bytes: Uint8Array): number => {
  let count = 0
  let three = 0
  let five = 0
  let run = 0
  const add = (gram: number): void => {
    const mask = 1 << (gram & 31)
    if ((seen[gram >>> 5]! & mask) !== 0) return
    seen[gram >>> 5]! |= mask
    if (count === grams.length) {
      const grown = new Int32Array(count * 2)
      grown.set(grams)
      grams = grown
    }
    grams[count++] = gram
  }
  for (let index = 0; index < bytes.length; index++) {
    const byte = FOLD[bytes[index]!]!
    if (byte === 0) {
      run = 0
      continue
    }
    three = ((three << 8) | byte) & 0xffffff
    five = ((five << 5) | CLASS[byte]!) & 0x1ffffff
    if (++run < 3) continue
    add(three)
    if (run >= 5) add(LONG | five)
  }
  for (let index = 0; index < count; index++) seen[grams[index]! >>> 5] = 0
  return count
}

// Grams crowd together, and a signature needs them spread out. AES under a fixed key does that in bulk, one gram to
// a block. It keeps nothing secret here.
const BLOCKS = 1 << 14
const blocks = new Int32Array(BLOCKS * 4)
const spreader = createCipheriv("aes-128-ecb", Buffer.alloc(16), null).setAutoPadding(false)
let places = new Uint32Array(1 << 16)
/** Fills `places` with 32 evenly spread bits for each of the first `count` grams. */
const place = (count: number): void => {
  if (places.length < count) places = new Uint32Array(grams.length)
  for (let from = 0; from < count; from += BLOCKS) {
    const length = Math.min(BLOCKS, count - from)
    for (let index = 0; index < length; index++) blocks[index * 4] = grams[from + index]!
    const spread = spreader.update(new Uint8Array(blocks.buffer, 0, length * 16))
    for (let index = 0; index < length; index++) places[from + index] = spread.readUInt32LE(index * 16)
  }
}

/** The places of the grams a text needs, or `undefined` when it is too short to have one. */
const placesOf = (text: string): ReadonlyArray<number> | undefined => {
  const count = collect(Buffer.from(text))
  place(count)
  return count === 0 ? undefined : Array.from(places.subarray(0, count))
}

type Test = (entry: Entry) => boolean
const EVERY: Test = () => true
const NO_RULES: ReadonlyArray<Scope> = []

interface Directory {
  readonly path: string
  stamp: Stamp | undefined
  ignoreStamp: Stamp | undefined
  inherited: ReadonlyArray<Scope>
  files: ReadonlyArray<string>
  directories: ReadonlyArray<Directory>
  /** What an ignore rule left out: whether a directory was, and which files. */
  ignoredDirectory: boolean
  ignoredFiles: ReadonlyArray<string>
}

interface View {
  readonly root: Directory
  files: ReadonlyArray<string>
  stale: boolean
}

/** One look at the tree: the files a search admits, and those that may match. */
export interface Look {
  readonly files: ReadonlyArray<string>
  readonly candidates: ReadonlyArray<string>
  readonly binary: number
  readonly ignored: boolean
  /** A file only the original peer streams is present. */
  readonly oversize: boolean
}

export interface Counters {
  /** Files read and signed since the index was made. */
  signed: number
  /** Directories listed since the index was made. */
  listed: number
}

export class TreeIndex {
  readonly counters: Counters = { signed: 0, listed: 0 }
  private readonly path: Path
  private readonly entries = new Map<string, Entry>()
  private readonly views = new Map<string, View>()
  private arena = new Uint32Array(1 << 18)
  private used = 0
  private live = 0

  constructor(path: Path) {
    this.path = path
  }

  get size(): { readonly files: number; readonly bytes: number } {
    return { files: this.entries.size, bytes: this.live * 4 }
  }

  /**
   * Brings the tree under `root` up to date and names the files `need` may
   * hold in. Yields so its caller can be interrupted.
   */
  *look(options: {
    readonly root: string
    readonly hidden: boolean
    readonly noIgnore?: boolean | undefined
    readonly globs: ReadonlyArray<string>
    /** Leave out to list the tree without looking inside its files. */
    readonly need?: Need | undefined
    readonly insensitive?: boolean | undefined
  }): Generator<void, Look> {
    const { globs, hidden, noIgnore = false, root } = options
    const key = JSON.stringify([root, hidden, noIgnore, root.startsWith("/") ? "" : process.cwd()])
    const view = this.views.get(key) ??
      { root: this.directory(root), files: [], stale: true }
    this.views.delete(key)
    this.views.set(key, view)
    if (this.views.size > 8) this.views.delete(this.views.keys().next().value!)

    let slice = performance.now()
    const pending: Array<{ directory: Directory; inherited: ReadonlyArray<Scope> }> = [{
      directory: view.root,
      inherited: NO_RULES
    }]
    const visited: Array<Directory> = []
    while (pending.length > 0) {
      const { directory, inherited } = pending.pop()!
      const scopes = this.refresh(view, directory, inherited, hidden, noIgnore)
      visited.push(directory)
      for (const child of directory.directories) pending.push({ directory: child, inherited: scopes })
      if (performance.now() - slice > SLICE_MS) {
        yield
        slice = performance.now()
      }
    }
    if (view.stale) {
      view.files = visited.flatMap((directory) => directory.files).sort()
      view.stale = false
    }
    const admits = (file: string): boolean =>
      Contract.includedByGlobs(globs, Walk.relativeForPattern(this.path, root, file), this.path.basename(file))
    const files = globs.length === 0 ? view.files : view.files.filter(admits)
    const ignored = visited.some((directory) =>
      directory.ignoredDirectory || directory.ignoredFiles.some((file) => globs.length === 0 || admits(file))
    )
    if (options.need === undefined) return { files, candidates: [], binary: 0, ignored, oversize: false }

    const test = this.test(options.need, options.insensitive ?? false)
    const candidates: Array<string> = []
    let binary = 0
    let oversize = false
    for (let index = 0; index < files.length; index++) {
      const file = files[index]!
      const entry = this.entry(file)
      if ((entry.flags & BINARY) !== 0) binary++
      else if ((entry.flags & OVERSIZE) !== 0) oversize = true
      else if ((entry.flags & UNREADABLE) === 0 && test(entry)) candidates.push(file)
      if ((index & 63) === 0 && performance.now() - slice > SLICE_MS) {
        yield
        slice = performance.now()
      }
    }
    return { files, candidates, binary, ignored, oversize }
  }

  /** Those of `files`, which a look just brought up to date, that `need` may hold in. */
  *recall(files: ReadonlyArray<string>, need: Need): Generator<string> {
    const test = this.test(need, false)
    for (const file of files) {
      const entry = this.entries.get(file)
      if (entry !== undefined && (entry.flags & (BINARY | UNREADABLE | OVERSIZE)) === 0 && test(entry)) yield file
    }
  }

  private directory(path: string): Directory {
    return {
      path,
      stamp: undefined,
      ignoreStamp: undefined,
      inherited: NO_RULES,
      files: [],
      directories: [],
      ignoredDirectory: false,
      ignoredFiles: []
    }
  }

  /** Relists `directory` when it, its ignore file or an inherited rule changed. Returns the rules below it. */
  private refresh(
    view: View,
    directory: Directory,
    inherited: ReadonlyArray<Scope>,
    hidden: boolean,
    noIgnore: boolean
  ): ReadonlyArray<Scope> {
    const { path } = this
    const now = directory === view.root ? stat(directory.path) : lstat(directory.path)
    const ignoreFile = path.join(directory.path, ".gitignore")
    const ignoreNow = noIgnore ? undefined : stat(ignoreFile)
    const settled = (stamp: fs.Stats | undefined) => stamp === undefined || Date.now() - stamp.ctimeMs > SETTLE_MS
    if (
      now !== undefined && directory.stamp !== undefined && same(directory.stamp, now) &&
      directory.inherited === inherited &&
      (ignoreNow === undefined
        ? directory.ignoreStamp === undefined
        : directory.ignoreStamp !== undefined && same(directory.ignoreStamp, ignoreNow))
    ) return this.scopes.get(directory) ?? inherited

    this.counters.listed++
    view.stale = true
    let children: Array<fs.Dirent> = []
    try {
      children = fs.readdirSync(directory.path, { withFileTypes: true })
    } catch {
      // Below the root, an unlistable directory is an empty one, as in the original walk.
    }
    let scopes = inherited
    if (!noIgnore && children.some((child) => child.name === ".gitignore")) {
      let content = ""
      try {
        content = new TextDecoder().decode(fs.readFileSync(ignoreFile))
      } catch {
        // An unreadable ignore file holds no rules.
      }
      const scope = Ignore.parse(directory.path, content)
      if (scope.rules.length > 0) scopes = [...inherited, scope]
    }
    const known = new Map(directory.directories.map((child) => [child.path, child]))
    const files: Array<string> = []
    const directories: Array<Directory> = []
    const ignoredFiles: Array<string> = []
    let ignoredDirectory = false
    for (const child of children) {
      if (Walk.skippedDirectories.has(child.name) || (!hidden && child.name.startsWith("."))) continue
      const candidate = path.join(directory.path, child.name)
      const link = child.isSymbolicLink()
      const target = link ? stat(candidate) : child
      if (target === undefined || (!target.isDirectory() && !target.isFile())) continue
      if (
        scopes.length > 0 &&
        Ignore.ignored(scopes, candidate, path.basename(candidate), target.isDirectory(), (from, to) =>
          Walk.relativeForPattern(path, from, to))
      ) {
        if (target.isDirectory()) ignoredDirectory = true
        else ignoredFiles.push(candidate)
        continue
      }
      // Neither peer follows a link it meets.
      if (link) continue
      if (target.isDirectory()) directories.push(known.get(candidate) ?? this.directory(candidate))
      else files.push(path.normalize(candidate))
    }
    directory.stamp = now === undefined || !settled(now) || !settled(ignoreNow) ? undefined : stampOf(now)
    directory.ignoreStamp = ignoreNow === undefined ? undefined : stampOf(ignoreNow)
    directory.inherited = inherited
    directory.files = files
    directory.directories = directories
    directory.ignoredDirectory = ignoredDirectory
    directory.ignoredFiles = ignoredFiles
    this.scopes.set(directory, scopes)
    return scopes
  }
  private readonly scopes = new WeakMap<Directory, ReadonlyArray<Scope>>()

  /** The file's entry, signed again when the file changed. */
  private entry(file: string): Entry {
    const known = this.entries.get(file)
    const before = lstat(file)
    if (known !== undefined && before !== undefined && (known.flags & UNSETTLED) === 0 && same(known, before)) {
      return known
    }
    const entry = this.sign(file, before)
    if (known !== undefined) this.live -= wordsOf(known)
    this.live += wordsOf(entry)
    this.entries.set(file, entry)
    return entry
  }

  private sign(file: string, before: fs.Stats | undefined): Entry {
    this.counters.signed++
    const none = { offset: 0, bits: 0 }
    if (before === undefined) return { size: 0, mtime: 0, ctime: 0, ino: 0, flags: UNREADABLE | UNSETTLED, ...none }
    const stamp = stampOf(before)
    if (before.size > MAX_FILE_BYTES) return { ...stamp, flags: OVERSIZE, ...none }
    let bytes: Buffer
    try {
      bytes = fs.readFileSync(file)
    } catch {
      return { ...stamp, flags: UNREADABLE | UNSETTLED, ...none }
    }
    const after = lstat(file)
    const steady = after !== undefined && same(stamp, after) && Date.now() - before.ctimeMs > SETTLE_MS
    let flags = steady ? 0 : UNSETTLED
    if (isBinary(bytes, () => new TextDecoder().decode(bytes))) return { ...stamp, flags: flags | BINARY, ...none }
    if (bytes.includes(KELVIN) || bytes.includes(LONG_S)) flags |= FOLDS
    const count = collect(bytes)
    // Three to six bits for each distinct gram.
    const bits = Math.max(6, Math.ceil(Math.log2(count * 3 + 1)))
    const words = 1 << (bits - 5)
    if (this.used + words > this.arena.length) this.reserve(words)
    const offset = this.used
    this.used += words
    place(count)
    for (let index = 0; index < count; index++) {
      const at = places[index]! >>> (32 - bits)
      this.arena[offset + (at >>> 5)]! |= 1 << (at & 31)
    }
    return { ...stamp, flags, offset, bits }
  }

  /** Makes room for `words`, dropping the signatures no entry uses any more. */
  private reserve(words: number): void {
    const next = new Uint32Array(Math.max(this.arena.length, (this.live + words) * 2))
    let used = 0
    for (const [file, entry] of this.entries) {
      const length = wordsOf(entry)
      next.set(this.arena.subarray(entry.offset, entry.offset + length), used)
      this.entries.set(file, { ...entry, offset: used })
      used += length
    }
    this.arena = next
    this.used = used
  }

  private test(need: Need, insensitive: boolean): Test {
    if (need.kind === "any") return EVERY
    if (need.kind === "text") {
      const wanted = placesOf(need.text)
      if (wanted === undefined) return EVERY
      const foldable = insensitive && /[ks]/i.test(need.text)
      return (entry) => {
        if (foldable && (entry.flags & FOLDS) !== 0) return true
        for (const wide of wanted) {
          const at = wide >>> (32 - entry.bits)
          if ((this.arena[entry.offset + (at >>> 5)]! & (1 << (at & 31))) === 0) return false
        }
        return true
      }
    }
    const tests = need.needs.map((part) => this.test(part, insensitive))
    return need.kind === "all"
      ? (entry) => tests.every((test) => test(entry))
      : (entry) => tests.some((test) => test(entry))
  }

  /** Writes the signatures beside a digest, replacing `target` in one rename. */
  save(target: string): void {
    for (const [file, entry] of this.entries) {
      const now = lstat(file)
      if (now !== undefined && same(entry, now) && (entry.flags & UNSETTLED) === 0) continue
      this.live -= wordsOf(entry)
      this.entries.delete(file)
    }
    this.reserve(0)
    const files = [...this.entries]
    const head = Buffer.from(JSON.stringify({
      format: FORMAT,
      files: files.map(([file, entry]) => [
        file,
        entry.size,
        entry.mtime,
        entry.ctime,
        entry.ino,
        entry.flags,
        entry.offset,
        entry.bits
      ])
    }))
    const body = Buffer.from(this.arena.buffer, 0, this.used * 4)
    const length = Buffer.alloc(4)
    length.writeUInt32LE(head.length)
    const digest = createHash("sha256").update(length).update(head).update(body).digest()
    fs.mkdirSync(nodePath.dirname(target), { recursive: true })
    const partial = `${target}.${process.pid}.partial`
    fs.writeFileSync(partial, Buffer.concat([digest, length, head, body]), { mode: 0o600 })
    fs.renameSync(partial, target)
  }

  /** Reads a saved index. Answers `false`, and starts empty, for one that is missing, torn or of another format. */
  load(target: string): boolean {
    try {
      const bytes = fs.readFileSync(target)
      const digest = createHash("sha256").update(bytes.subarray(32)).digest()
      if (!digest.equals(bytes.subarray(0, 32))) return false
      const length = bytes.readUInt32LE(32)
      const head = JSON.parse(bytes.toString("utf8", 36, 36 + length)) as {
        readonly format: string
        readonly files: ReadonlyArray<[string, number, number, number, number, number, number, number]>
      }
      if (head.format !== FORMAT) return false
      const body = Uint8Array.from(bytes.subarray(36 + length))
      this.arena = new Uint32Array(body.buffer)
      this.used = this.arena.length
      this.live = 0
      this.entries.clear()
      for (const [file, size, mtime, ctime, ino, flags, offset, bits] of head.files) {
        const entry = { size, mtime, ctime, ino, flags, offset, bits }
        this.live += wordsOf(entry)
        this.entries.set(file, entry)
      }
      return true
    } catch {
      return false
    }
  }
}

const FORMAT = "gram-signatures/2"
const wordsOf = (entry: Entry): number => entry.bits === 0 ? 0 : 1 << (entry.bits - 5)
