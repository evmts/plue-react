/**
 * Approach C, part 3: real commands on real files, on Linux.
 *
 * Each attempt runs in its own ordinary copy of the workspace, holding the
 * finished layers its view names, and is watched through `native/observe`.
 * What it changed is found by comparing the copy with what it started from.
 * The workspace itself is never written. Everything runs as the current user:
 * no namespace, no mount, no change of any file's permissions.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  type BigIntStats, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, symlinkSync,
  utimesSync, writeFileSync
} from "node:fs"
import { availableParallelism } from "node:os"
import { join, relative, resolve } from "node:path"
import { type Aspect, attemptOf, type Base, type Entry, type Layer, lookup, parentOf } from "./layers.ts"
import { type Host, type Options, type Report, speculate, type Step } from "./speculate.ts"

export const observer = join(import.meta.dirname, "../native/observe")

export interface CommandStep extends Step {
  readonly command: ReadonlyArray<string>
}

interface DiskLayer extends Layer {
  /** The copy the step left, which holds the content of its entries. */
  readonly root: string
}

/** Everything in a directory, and which file on disk holds each path's content. */
type Tree = Map<string, { readonly entry: Entry; readonly file: string }>

const statOf = (file: string): BigIntStats => lstatSync(file, { bigint: true })

const entryOf = (path: string, found: BigIntStats): Entry => {
  const kind = found.isDirectory() ? "directory" : found.isSymbolicLink() ? "link" : found.isFile() ? "file" : undefined
  if (kind === undefined) throw new Error(`not a file, directory or link: ${path}`)
  return { kind, mode: Number(found.mode & 0o7777n), linked: kind === "file" && found.nlink > 1n }
}

const walk = (root: string, visit: (path: string, found: BigIntStats) => void): void => {
  const within = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory)) {
      const found = statOf(join(directory, name))
      visit(prefix + name, found)
      if (found.isDirectory()) within(join(directory, name), `${prefix}${name}/`)
    }
  }
  within(root, "")
}

const digest = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex")

const fingerprinter = (root: string) => {
  const known = new Map<string, string>()
  return (path: string): string => {
    let value = known.get(path)
    if (value === undefined) {
      const file = join(root, path)
      known.set(path, value = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : digest(file))
    }
    return value
  }
}

const baseOf = (workspace: string, tree: Tree): Base => {
  const names = new Map<string, Array<string>>()
  for (const path of tree.keys()) {
    const parent = parentOf(path)
    const name = path.slice(parent === "." ? 0 : parent.length + 1)
    names.get(parent)?.push(name) ?? names.set(parent, [name])
  }
  return {
    entry: (path) => tree.get(path)?.entry,
    fingerprint: fingerprinter(workspace),
    names: (directory) => names.get(directory) ?? []
  }
}

const isDirectory = (entry: Entry): boolean => entry.kind === "directory" || entry.kind === "opaque"
const depthOf = (path: string): number => path.split("/").length

/** The workspace with layers put on it, oldest first. */
const merge = (base: Tree, view: ReadonlyArray<Layer>): Tree => {
  const tree: Tree = new Map(base)
  for (const layer of view) {
    for (const [path, entry] of [...layer.entries].sort(([left], [right]) => depthOf(left) - depthOf(right))) {
      const under = tree.get(path)
      if (under !== undefined && isDirectory(under.entry) && entry.kind !== "directory") {
        for (const below of [...tree.keys()]) if (below.startsWith(`${path}/`)) tree.delete(below)
      }
      if (entry.kind === "removed") tree.delete(path)
      else tree.set(path, { entry, file: join((layer as DiskLayer).root, path) })
    }
  }
  return tree
}

/** Writes a tree into a new directory. Modes are given when a file is made and never changed afterwards. */
const writeTree = (tree: Tree, target: string): ReadonlyMap<string, BigIntStats> => {
  mkdirSync(target)
  const written = new Map<string, BigIntStats>()
  for (const [path, { entry, file }] of [...tree].sort(([left], [right]) => left < right ? -1 : 1)) {
    const to = join(target, path)
    if (isDirectory(entry)) mkdirSync(to, { mode: entry.mode })
    else if (entry.kind === "link") symlinkSync(readlinkSync(file), to)
    else {
      const { atime, mtime } = lstatSync(file)
      writeFileSync(to, readFileSync(file), { flag: "wx", mode: entry.mode })
      utimesSync(to, atime, mtime)
    }
    const found = statOf(to)
    if (entry.kind !== "link" && Number(found.mode & 0o7777n) !== entry.mode) {
      throw new Error(`cannot copy ${path}: the umask does not allow mode ${entry.mode.toString(8)}`)
    }
    written.set(path, found)
  }
  return written
}

const sameFile = (left: BigIntStats, right: BigIntStats): boolean =>
  left.ino === right.ino && left.size === right.size && left.mode === right.mode && left.nlink === right.nlink &&
  left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs

/** What a command changed in its copy, with every directory above a change. */
const changesIn = (root: string, tree: Tree, before: ReadonlyMap<string, BigIntStats>, log: Log): Map<string, Entry> => {
  const entries = new Map<string, Entry>()
  const directories = new Map<string, Entry>()
  const present = new Set<string>()
  walk(root, (path, found) => {
    // A name that is not UTF-8 cannot be compared, so it must not be guessed at.
    if (path.includes("\uFFFD")) throw new Error(`a step used a file name that is not UTF-8: ${path}`)
    present.add(path)
    const entry = entryOf(path, found)
    const was = tree.get(path)
    if (entry.kind === "directory") {
      directories.set(path, entry)
      if (was === undefined || !isDirectory(was.entry)) entries.set(path, { ...entry, kind: "opaque" })
      else if (was.entry.mode !== entry.mode) entries.set(path, entry)
      return
    }
    // Times can be too coarse to show a quick edit, so the log has a say as well.
    const same = was !== undefined && was.entry.kind === entry.kind && sameFile(before.get(path)!, found) && !log.replaced.has(path) &&
      !(log.inPlace.has(path) && digest(was.file) !== digest(join(root, path)))
    if (!same) entries.set(path, entry)
  })
  for (const path of tree.keys()) {
    const parent = parentOf(path)
    if (!present.has(path) && (parent === "." || directories.has(parent))) entries.set(path, { kind: "removed", mode: 0 })
  }
  for (const path of [...entries.keys()]) {
    for (let up = parentOf(path); up !== "." && !entries.has(up); up = parentOf(up)) entries.set(up, directories.get(up)!)
  }
  return entries
}

const aspects: Readonly<Record<string, Aspect>> = {
  V: "value",
  E: "exists",
  D: "directory",
  T: "target",
  N: "names"
}

const unescape = (path: string): string => path.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))

interface Log {
  /** What the command looked at, by thread and in order. `O` marks where a thread replaced a path itself. */
  readonly seen: ReadonlyArray<readonly [tag: string, thread: string, path: string]>
  readonly replaced: ReadonlySet<string>
  /** Files changed in place rather than replaced. */
  readonly inPlace: ReadonlySet<string>
  readonly outside: ReadonlySet<string>
}

const readLog = (text: string): Log => {
  const seen: Array<readonly [string, string, string]> = []
  const replaced = new Set<string>()
  const inPlace = new Set<string>()
  const outside = new Set<string>()
  for (const line of text.split("\n")) {
    if (line === "") continue
    const [tag, thread] = line.split(" ", 2) as [string, string]
    const path = unescape(line.slice(tag.length + thread.length + 2))
    if (path.includes("\uFFFD")) throw new Error(`a step used a file name that is not UTF-8: ${path}`)
    if (tag === "B") throw new Error(`a step used the original workspace instead of its own copy: ${path}`)
    if (tag === "X") outside.add(path)
    else if (tag === "W") inPlace.add(path)
    else {
      if (tag === "O") replaced.add(path)
      seen.push([tag, thread, path])
    }
  }
  return { seen, replaced, inPlace, outside }
}

/** What a command learned about history. */
const observedIn = (log: Log, tree: Tree, entries: ReadonlyMap<string, Entry>): Array<readonly [string, Aspect]> => {
  // A thread reading back a file it just replaced learns nothing about history.
  const own = new Set<string>()
  const observed: Array<readonly [string, Aspect]> = []
  for (const [tag, thread, path] of log.seen) {
    const mine = `${thread} ${path}`
    if (tag === "O") {
      if (entries.get(path)?.kind === "file") own.add(mine)
    } else if (tag === "M") {
      // Moving a directory carries everything in it along, seen or not.
      for (const [below, { entry }] of tree) {
        if (below !== path && !below.startsWith(`${path}/`)) continue
        observed.push([below, "value"])
        if (isDirectory(entry)) observed.push([below, "names"])
      }
    } else if (tag === "N" || !own.has(mine)) observed.push([path, aspects[tag]!])
  }
  return observed
}

export interface RunReport extends Report {
  readonly elapsedMs: number
  /** Total time steps ran, thrown-away attempts included: what a paid step would bill for. */
  readonly busyMs: number
  /** Total time spent making copies and comparing them. */
  readonly copyMs: number
  /** Paths outside the workspace any finished attempt wrote. These are neither isolated nor undone. */
  readonly outside: ReadonlyMap<string, ReadonlyArray<string>>
  /** Writes the finished workspace to a new directory. */
  readonly exportTo: (directory: string) => void
}

export interface RunOptions extends Partial<Omit<Options, "learned">> {
  readonly workspace: string
  /** A new directory outside the workspace. The run leaves its copies and logs there. */
  readonly directory: string
  readonly learned?: ReadonlyMap<string, ReadonlyArray<string>> | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
}

export const run = async (steps: ReadonlyArray<CommandStep>, options: RunOptions): Promise<RunReport> => {
  const workspace = resolve(options.workspace)
  const directory = resolve(options.directory)
  if (!relative(workspace, directory).startsWith("..")) throw new Error("the run directory must be outside the workspace")
  mkdirSync(directory, { recursive: true })
  const original: Tree = new Map()
  walk(workspace, (path, found) => original.set(path, { entry: entryOf(path, found), file: join(workspace, path) }))
  const base = baseOf(workspace, original)
  const outside = new Map<string, ReadonlyArray<string>>()
  const position = new Map(steps.map((step, index) => [step.id, index]))
  let busyMs = 0
  let copyMs = 0
  const copying = <A>(work: () => A): A => {
    const began = performance.now()
    try {
      return work()
    } finally {
      copyMs += performance.now() - began
    }
  }

  const host: Host<CommandStep> = {
    base,
    start: (step, view, attempt) => {
      const home = join(directory, `${position.get(step.id)}.${attempt}`)
      const root = join(home, "tree")
      mkdirSync(join(home, "tmp"), { recursive: true })
      const tree = merge(original, view)
      const before = copying(() => writeTree(tree, root))
      const output = openSync(join(home, "output"), "w")
      const began = performance.now()
      const child = spawn(observer, [join(home, "log"), workspace, join(home, "tmp"), "--", ...step.command], {
        cwd: root,
        env: { ...process.env, ...options.env, PWD: root, TMPDIR: join(home, "tmp") },
        stdio: ["ignore", output, output]
      })
      closeSync(output)
      const done = new Promise<number | null>((settle, fail) => {
        child.on("error", fail)
        child.on("close", (code) => {
          busyMs += performance.now() - began
          settle(code)
        })
      }).then((code) => {
        // The observer's own failure or death says nothing about the step, so it is never taken for the step's.
        if (code === null || code === 125) throw new Error(`step ${step.id} could not be observed: ${readFileSync(join(home, "output"), "utf8")}`)
        const log = readLog(readFileSync(join(home, "log"), "utf8"))
        outside.set(step.id, [...new Set([...outside.get(step.id) ?? [], ...log.outside])])
        const changes = copying(() => changesIn(root, tree, before, log))
        for (const path of log.inPlace) {
          // On one plain disk the other names would change too, and here they would not.
          if (changes.get(path)?.kind === "file" && lookup(base, view, path)?.entry.linked) {
            throw new Error(`step ${step.id} changes ${path} in place, and that file has other hard links`)
          }
        }
        const { entries, reads } = attemptOf(base, view, observedIn(log, tree, changes), changes)
        const layer: DiskLayer = { root, entries, fingerprint: fingerprinter(root) }
        return { code, reads, layer }
      })
      return { done, cancel: () => child.kill("SIGKILL") }
    }
  }
  const started = performance.now()
  const report = await speculate(steps, host, { ...options, concurrency: options.concurrency ?? availableParallelism() })
  return {
    ...report,
    elapsedMs: performance.now() - started,
    busyMs,
    copyMs,
    outside,
    exportTo: (target) => void writeTree(merge(original, report.layers), resolve(target))
  }
}
