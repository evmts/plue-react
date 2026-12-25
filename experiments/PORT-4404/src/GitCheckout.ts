/**
 * What a snapshot needs to know about the user's own Git checkout, read without a `git` command and never written:
 * the commit `HEAD` names, the paths the index tracks, and the ignore rules.
 */
import * as fs from "node:fs"
import { isAbsolute, join, resolve } from "node:path"

const text = (path: string): string | undefined => {
  try {
    return fs.readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** The commit a working copy sits on: a commit id, `null` when there is none yet, or why it cannot be read. */
export type Base = { readonly oid: string | null } | { readonly unreadable: string }

export interface Tracked {
  readonly paths: ReadonlySet<string>
  /** Submodules: the path and the commit the index records for it. */
  readonly links: ReadonlyMap<string, string>
}
const NOTHING: Tracked = { paths: new Set(), links: new Map() }

/** One checkout's Git directory; `undefined` when the root is not one. */
export class GitCheckout {
  readonly gitDirectory: string
  readonly commonDirectory: string
  private index: { readonly stamp: string; readonly tracked: Tracked } | undefined

  private constructor(gitDirectory: string) {
    this.gitDirectory = gitDirectory
    const common = text(join(gitDirectory, "commondir"))?.trim()
    this.commonDirectory = common === undefined ? gitDirectory : resolve(gitDirectory, common)
  }

  static at(root: string): GitCheckout | undefined {
    const dotGit = join(root, ".git")
    const pointer = text(dotGit)?.match(/^gitdir: (.+)/)?.[1]?.trim()
    const directory = pointer === undefined ? dotGit : isAbsolute(pointer) ? pointer : resolve(root, pointer)
    return fs.existsSync(join(directory, "HEAD")) ? new GitCheckout(directory) : undefined
  }

  get objects(): string {
    return join(this.commonDirectory, "objects")
  }

  /** Resolves `HEAD` through loose and packed refs. */
  head(): Base {
    let value = text(join(this.gitDirectory, "HEAD"))?.trim() ?? ""
    for (let hop = 0; hop < 5; hop++) {
      if (/^[0-9a-f]{40}$/.test(value)) return { oid: value }
      const ref = /^ref: (refs\/.+)$/.exec(value)?.[1]
      if (ref === undefined) return { unreadable: "HEAD names no SHA-1 commit" }
      if (ref === "refs/heads/.invalid") return { unreadable: "the repository keeps its refs in a reftable" }
      const loose = text(join(this.gitDirectory, ref)) ?? text(join(this.commonDirectory, ref))
      const packed = loose ?? text(join(this.commonDirectory, "packed-refs"))?.split("\n")
        .find((line) => line.slice(41) === ref)?.slice(0, 40)
      if (packed === undefined) return { oid: null }
      value = packed.trim()
    }
    return { unreadable: "HEAD is a chain of symbolic refs" }
  }

  /** The paths Git tracks, so a committed file stays in the snapshot even when a rule ignores it. */
  tracked(): Tracked {
    const path = join(this.gitDirectory, "index")
    let stamp: string
    try {
      const stats = fs.statSync(path)
      stamp = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    } catch {
      return NOTHING
    }
    if (this.index?.stamp !== stamp) this.index = { stamp, tracked: parseIndex(fs.readFileSync(path)) }
    return this.index.tracked
  }
}

/** Reads path names and submodule commits from a version 2, 3 or 4 index. */
export const parseIndex = (index: Buffer): Tracked => {
  const version = index.length < 12 || index.toString("latin1", 0, 4) !== "DIRC" ? 0 : index.readUInt32BE(4)
  if (version < 2 || version > 4) throw new Error(`the Git index has an unsupported version ${version}`)
  const paths = new Set<string>(), links = new Map<string, string>()
  let at = 12, previous: Buffer = Buffer.alloc(0)
  for (let left = index.readUInt32BE(8); left > 0; left--) {
    const start = at
    const extended = (index.readUInt16BE(at + 60) & 0x4000) !== 0
    at += extended ? 64 : 62
    let name: Buffer
    if (version === 4) {
      let byte = index[at++]!, strip = byte & 0x7f
      while (byte & 0x80) {
        byte = index[at++]!
        strip = (strip + 1) * 128 + (byte & 0x7f)
      }
      const end = index.indexOf(0, at)
      name = Buffer.concat([previous.subarray(0, previous.length - strip), index.subarray(at, end)])
      previous = name
      at = end + 1
    } else {
      const end = index.indexOf(0, at)
      name = index.subarray(at, end)
      at = start + ((end - start + 8) & ~7)
    }
    const type = index.readUInt32BE(start + 24) >>> 12
    if (type === 0o16) links.set(name.toString("utf8"), index.toString("hex", start + 40, start + 60))
    else if (type !== 0o4) paths.add(name.toString("utf8"))
  }
  return { paths, links }
}

interface Rule {
  readonly ignore: boolean
  readonly directoryOnly: boolean
  readonly wholePath: boolean
  readonly matches: (subject: string) => boolean
}
/** One ignore file's rules, last first, and the directory (`""` or ending in `/`) they are relative to. */
export interface Rules {
  readonly prefix: string
  readonly rules: ReadonlyArray<Rule>
}

const literal = (character: string): string => character.replace(/[\\^$.*+?()[\]{}|/-]/, "\\$&")

/** Compiles one glob, in the dialect of gitignore(5). */
const compile = (glob: string): (subject: string) => boolean => {
  if (!/[*?[\\]/.test(glob)) return (subject) => subject === glob
  if (/^\*[^*?[\\/]+$/.test(glob)) return (subject) => subject.endsWith(glob.slice(1))
  let source = ""
  for (let at = 0; at < glob.length;) {
    const rest = glob.slice(at)
    const bracket = /^\[([!^]?)(\]?(?:\\.|\[:[a-z]+:\]|[^\]\\])*)\]/.exec(rest)
    if (rest.startsWith("**/") && (at === 0 || glob[at - 1] === "/")) {
      source += "(?:.*/)?"
      at += 3
    } else if (rest === "**" && glob[at - 1] === "/") {
      source += ".+"
      at += 2
    } else if (rest[0] === "*") {
      source += "[^/]*"
      at += /^\*+/.exec(rest)![0].length
    } else if (rest[0] === "?") {
      source += "[^/]"
      at += 1
    } else if (bracket !== null) {
      const members = bracket[2]!.replace(/\[:([a-z]+):\]/g, (all, name: string) =>
        ({ alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", upper: "A-Z", lower: "a-z", space: "\\s" })[name] ?? all)
        .replace(/^\]/, "\\]").replace(/\[/g, "\\[").replace(/^\^/, "\\^")
      source += `(?!/)[${bracket[1] === "" ? "" : "^"}${members}]`
      at += bracket[0].length
    } else {
      const escaped = rest[0] === "\\" && rest.length > 1
      source += literal(rest[escaped ? 1 : 0]!)
      at += escaped ? 2 : 1
    }
  }
  try {
    const pattern = new RegExp(`^${source}$`, "su")
    return (subject) => pattern.test(subject)
  } catch {
    // A pattern Git could not compile either matches nothing.
    return () => false
  }
}

export const parseRules = (content: string, prefix: string): Rules => {
  const rules: Array<Rule> = []
  for (const raw of content.replace(/^\uFEFF/, "").split("\n")) {
    let line = raw.replace(/\r$/, "").replace(/(?<!\\)((?:\\\\)*)[ \t]+$/, "$1")
    if (line === "" || line.startsWith("#")) continue
    const ignore = !line.startsWith("!")
    if (!ignore) line = line.slice(1)
    const directoryOnly = line.endsWith("/")
    if (directoryOnly) line = line.slice(0, -1)
    const wholePath = line.includes("/")
    if (line.startsWith("/")) line = line.slice(1)
    if (line !== "") rules.unshift({ ignore, directoryOnly, wholePath, matches: compile(line) })
  }
  return { prefix, rules }
}

/** Whether `path` is ignored: the nearest ignore file with an opinion decides, by its last matching line. */
export const isIgnored = (levels: ReadonlyArray<Rules>, path: string, directory: boolean): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  for (let at = levels.length - 1; at >= 0; at--) {
    const { prefix, rules } = levels[at]!
    for (const rule of rules) {
      if (rule.directoryOnly && !directory) continue
      if (rule.matches(rule.wholePath ? path.slice(prefix.length) : name)) return rule.ignore
    }
  }
  return false
}
