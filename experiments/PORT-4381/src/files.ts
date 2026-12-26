/**
 * What is on disk right now, at the cost of a `stat` per file.
 *
 * A file is read again only when its stamp (device, inode, size, modification and change time) moved. A stamp taken
 * within {@link racyWindowMs} of the modification it describes is not trusted, because a second write inside the clock's
 * granularity could leave it unchanged; that file is hashed again until it has been quiet for long enough.
 */
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

export const racyWindowMs = 2_000

/** Entry files in the order the registry's discovery prefers them. Only the first two are commands. */
const entryPrecedence = ["flow.ts", "flow.vibe", "flow.mdx", "SKILL.md"]
/** Root directories a path-named source never reads as flows (registry `Discovery`). */
const reservedAtRoot = new Set(["channels", "connections"])
const maximumDepth = 32
const maximumEntryBytes = 4 * 1024 * 1024

/** The stamp of a path, or `missing`. */
export const missing = "missing"
export const stampOf = (file: string): string => {
  const info = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return info === undefined ? missing : `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}
const modifiedMs = (stamp: string): number => {
  const parts = stamp.split(":")
  return Math.max(Number(BigInt(parts[3] ?? 0) / 1_000_000n), Number(BigInt(parts[4] ?? 0) / 1_000_000n))
}
/** Whether a stamp was taken so soon after the change it describes that a later change could hide behind it. */
export const isRacy = (stamp: string, takenAt: number): boolean =>
  stamp !== missing && takenAt - modifiedMs(stamp) < racyWindowMs
/** How long ago a path last changed, by its stamp. */
export const ageMs = (stamp: string): number => stamp === missing ? 0 : Date.now() - modifiedMs(stamp)

export const sha256 = (value: string | Uint8Array): string => crypto.createHash("sha256").update(value).digest("hex")

export interface FileRecord {
  readonly path: string
  /** The path without links, which is how Node names a module and what its relative imports start from. */
  readonly real: string
  readonly stamp: string
  readonly takenAt: number
  /** Empty when the file is missing or unreadable. */
  readonly digest: string
}

/** Content digests of files, each valid for as long as its stamp is. */
export class FileTable {
  readonly records = new Map<string, FileRecord>()
  reads = 0

  /** The record for a file now, and its bytes when it had to be read. */
  check(file: string): FileRecord {
    const known = this.records.get(file)
    const stamp = stampOf(file)
    if (known !== undefined && known.stamp === stamp && !isRacy(stamp, known.takenAt)) return known
    const takenAt = Date.now()
    let digest = ""
    let real = file
    if (stamp !== missing) {
      try {
        this.reads++
        digest = sha256(fs.readFileSync(file))
        real = fs.realpathSync(file)
      } catch {
        digest = ""
      }
    }
    const record = { path: file, real, stamp, takenAt, digest }
    this.records.set(file, record)
    return record
  }
}

export interface Entry {
  /** The command name: normalized directory segments under the root. */
  readonly name: string
  readonly directory: string
  readonly file: string
}

interface Directory {
  readonly stamp: string
  readonly takenAt: number
  readonly entry: string | undefined
  readonly children: ReadonlyArray<string>
  /** Children by their normalized name. Two spellings of one name share an entry. */
  readonly named: ReadonlyMap<string, ReadonlyArray<string>>
}

/** The flow directories under a root. A directory is listed again only when its own stamp moved. */
export class FlowTree {
  readonly root: string
  readonly #directories = new Map<string, Directory>()
  #realRoot: string | undefined

  constructor(root: string) {
    this.root = path.resolve(root)
  }

  #list(directory: string, atRoot: boolean): Directory | undefined {
    const stamp = stampOf(directory)
    if (stamp === missing) {
      this.#directories.delete(directory)
      return undefined
    }
    const known = this.#directories.get(directory)
    if (known !== undefined && known.stamp === stamp && !isRacy(stamp, known.takenAt)) return known
    const takenAt = Date.now()
    let listed: Array<fs.Dirent> = []
    try {
      listed = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      // An unreadable directory holds no flows this process could run.
    }
    const files = new Set<string>()
    const children: Array<string> = []
    for (const item of listed) {
      const location = path.join(directory, item.name)
      let isDirectory = item.isDirectory()
      let isFile = item.isFile()
      if (item.isSymbolicLink()) {
        const target = fs.statSync(location, { throwIfNoEntry: false })
        if (target === undefined || !this.#inside(location)) continue
        isDirectory = target.isDirectory()
        isFile = target.isFile()
      }
      if (isFile && entryPrecedence.includes(item.name)) files.add(item.name)
      if (
        isDirectory && item.name !== "node_modules" && !item.name.startsWith(".") &&
        !(atRoot && reservedAtRoot.has(item.name))
      ) children.push(item.name)
    }
    const named = new Map<string, Array<string>>()
    for (const child of children.sort()) {
      const name = child.normalize("NFC")
      named.set(name, [...named.get(name) ?? [], child])
    }
    const next = { stamp, takenAt, entry: entryPrecedence.find((name) => files.has(name)), children, named }
    this.#directories.set(directory, next)
    return next
  }

  #inside(location: string): boolean {
    this.#realRoot ??= fs.realpathSync(this.root)
    const real = fs.realpathSync(location)
    return real === this.#realRoot || real.startsWith(this.#realRoot + path.sep)
  }

  /** The command entry a directory holds now, if any. */
  entryAt(directory: string): Entry | undefined {
    const listed = this.#list(directory, directory === this.root)
    if (listed?.entry !== "flow.ts" && listed?.entry !== "flow.vibe") return undefined
    const segments = path.relative(this.root, directory).split(path.sep)
    if (segments[0] === "") return undefined
    const file = path.join(directory, listed.entry)
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maximumEntryBytes) return undefined
    return { name: segments.map((segment) => segment.normalize("NFC")).join("/"), directory, file }
  }

  /** The command entries that answer to one name now, by walking only the directories the name spells. */
  find(name: string): ReadonlyArray<Entry> {
    const segments = name.normalize("NFC").split("/")
    if (segments.length > maximumDepth) return []
    let directories = [this.root]
    for (const segment of segments) {
      directories = directories.flatMap((directory) =>
        (this.#list(directory, directory === this.root)?.named.get(segment) ?? []).map((child) => path.join(directory, child))
      )
    }
    return directories.flatMap((directory) => this.entryAt(directory) ?? [])
  }

  /** Every command entry under the root now, in name order. */
  entries(): ReadonlyArray<Entry> {
    const found: Array<Entry> = []
    const visited = new Set<string>()
    const visit = (directory: string, depth: number) => {
      const listed = this.#list(directory, depth === 0)
      if (listed === undefined) return
      const identity = listed.stamp.split(":").slice(0, 2).join(":")
      if (visited.has(identity)) return
      visited.add(identity)
      const entry = this.entryAt(directory)
      if (entry !== undefined) found.push(entry)
      if (depth < maximumDepth) for (const child of listed.children) visit(path.join(directory, child), depth + 1)
    }
    visit(this.root, 0)
    return found.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  }
}
