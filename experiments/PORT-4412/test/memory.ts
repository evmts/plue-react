/**
 * Random programs on an in-memory filesystem, and the one-by-one run that says
 * what the right answer is.
 *
 * The filesystem is a plain map. It knows nothing about views, layers or
 * validity, so when a speculative run and a serial run end with equal maps,
 * the agreement was not produced by the code under test.
 */
import { createHash } from "node:crypto"
import { type Aspect, attemptOf, type Base, type Entry, type Kind, type Layer, parentOf } from "../src/layers.ts"
import type { Host, Outcome, Step } from "../src/speculate.ts"
import { random } from "./random.ts"

interface Node {
  readonly kind: "file" | "directory"
  readonly mode: number
  readonly data: string
}
export type Files = Map<string, Node>

export type Op =
  | { readonly do: "read" | "exists" | "list" | "append" | "write" | "remove" | "clear" | "makeOnly"; readonly path: string }
  | { readonly do: "rename"; readonly path: string; readonly to: string }
  | { readonly do: "mode"; readonly path: string; readonly mode: number }
  | { readonly do: "branch"; readonly yes: ReadonlyArray<Op>; readonly no: ReadonlyArray<Op> }
  | { readonly do: "failSometimes" }

export interface Program extends Step {
  readonly ops: ReadonlyArray<Op>
}

const hash = (...parts: ReadonlyArray<string>): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12)
const under = (path: string, root: string) => root === "." || path.startsWith(`${root}/`)
const childNames = (files: Files, directory: string) => [...files.keys()].filter((path) => parentOf(path) === directory).sort()

/** Runs one program in place. Its only state is a digest of everything it saw, so any difference spreads. */
export const execute = (files: Files, program: Program, look: (path: string, aspect: Aspect) => void, wrote: (path: string) => void): number => {
  let state = hash(program.id)
  const see = (path: string, aspect: Aspect, value: string) => {
    look(path, aspect)
    state = hash(state, path, value)
  }
  const node = (path: string) => files.get(path)
  const describe = (path: string) => JSON.stringify(node(path) ?? null)
  const makeParents = (path: string): boolean => {
    const parent = parentOf(path)
    if (parent === ".") return true
    look(parent, "directory")
    if (node(parent)?.kind === "directory") return true
    if (!makeParents(parent)) return false
    see(parent, "exists", String(files.has(parent)))
    if (files.has(parent)) return false
    files.set(parent, { kind: "directory", mode: 0o755, data: "" })
    wrote(parent)
    return true
  }
  const erase = (path: string) => {
    for (const below of [...files.keys()]) if (below === path || under(below, path)) files.delete(below)
    wrote(path)
  }
  const overwrite = (path: string) => {
    if (!makeParents(path)) return
    look(path, "target")
    const old = node(path)
    if (old?.kind === "directory") {
      state = hash(state, "is a directory")
      return
    }
    files.set(path, { kind: "file", mode: old?.mode ?? 0o644, data: state })
    wrote(path)
  }
  const perform = (ops: ReadonlyArray<Op>): number => {
    for (const op of ops) {
      switch (op.do) {
        case "read":
          see(op.path, "value", describe(op.path))
          break
        case "exists":
          see(op.path, "exists", String(files.has(op.path)))
          break
        case "list":
          look(op.path, "value")
          see(op.path, "names", JSON.stringify(childNames(files, op.path).map((path) => [path, node(path)!.kind])))
          break
        case "write":
          overwrite(op.path)
          break
        case "append": {
          if (!makeParents(op.path)) break
          see(op.path, "value", describe(op.path))
          const old = node(op.path)
          if (old?.kind === "directory") break
          files.set(op.path, { kind: "file", mode: old?.mode ?? 0o644, data: `${old?.data ?? ""}+${state}` })
          wrote(op.path)
          break
        }
        case "makeOnly":
          if (!makeParents(op.path)) break
          see(op.path, "exists", String(files.has(op.path)))
          if (files.has(op.path)) break
          files.set(op.path, { kind: "directory", mode: 0o755, data: "" })
          wrote(op.path)
          break
        case "remove":
          see(op.path, "value", describe(op.path))
          if (node(op.path)?.kind === "file") erase(op.path)
          break
        case "clear": {
          // Lists and removes a directory and everything in it.
          const walk = (path: string) => {
            look(path, "value")
            if (node(path)?.kind !== "directory") return
            see(path, "names", JSON.stringify(childNames(files, path)))
            for (const child of childNames(files, path)) walk(child)
          }
          walk(op.path)
          if (files.has(op.path)) erase(op.path)
          break
        }
        case "rename": {
          see(op.path, "value", describe(op.path))
          const from = node(op.path)
          if (from?.kind !== "file" || op.path === op.to || !makeParents(op.to)) break
          look(op.to, "directory")
          if (node(op.to)?.kind === "directory") break
          files.set(op.to, from)
          wrote(op.to)
          erase(op.path)
          break
        }
        case "mode": {
          see(op.path, "value", describe(op.path))
          const old = node(op.path)
          if (old === undefined) break
          files.set(op.path, { ...old, mode: op.mode })
          wrote(op.path)
          break
        }
        case "branch": {
          const code = perform(Number.parseInt(state, 16) % 2 === 0 ? op.yes : op.no)
          if (code !== 0) return code
          break
        }
        case "failSometimes":
          if (Number.parseInt(state, 16) % 5 === 0) return 3
      }
    }
    return 0
  }
  return perform(program.ops)
}

/** Applies a layer to a plain map, newest over oldest. */
export const apply = (files: Files, layer: Layer): void => {
  const hide = (root: string) => {
    for (const path of [...files.keys()]) if (under(path, root)) files.delete(path)
  }
  const entries = [...layer.entries].sort(([left], [right]) => left.split("/").length - right.split("/").length)
  for (const [path, entry] of entries) {
    if (entry.kind !== "directory" || files.get(path)?.kind === "file") {
      hide(path)
      files.delete(path)
    }
    if (entry.kind === "removed") continue
    const isFile = entry.kind === "file"
    files.set(path, { kind: isFile ? "file" : "directory", mode: entry.mode, data: isFile ? layer.fingerprint(path) : "" })
  }
}

/** What a finished run left, as a layer. */
const layerOf = (before: Files, after: Files, written: ReadonlySet<string>, replaced: ReadonlySet<string>): Layer => {
  const entries = new Map<string, Entry>()
  const data = new Map<string, string>()
  for (const path of written) {
    const now = after.get(path)
    if (now === undefined) {
      if (before.has(path)) entries.set(path, { kind: "removed", mode: 0 })
      continue
    }
    const kind: Kind = now.kind === "file" ? "file" : before.get(path)?.kind === "directory" && !replaced.has(path) ? "directory" : "opaque"
    entries.set(path, { kind, mode: now.mode })
    data.set(path, now.data)
  }
  // Every directory above a change is in the layer too, exactly as the step found it.
  for (const path of [...entries.keys()]) {
    for (let up = parentOf(path); up !== "." && !entries.has(up); up = parentOf(up)) {
      const found = after.get(up)
      if (found?.kind === "directory") entries.set(up, { kind: "directory", mode: found.mode })
    }
  }
  return { entries, fingerprint: (path) => data.get(path)! }
}

export const baseOf = (files: Files): Base => ({
  entry: (path) => files.get(path),
  fingerprint: (path) => files.get(path)!.data,
  names: (directory) => childNames(files, directory).map((path) => path.slice(directory === "." ? 0 : directory.length + 1))
})

export interface Serial {
  readonly files: Files
  readonly failed: { readonly id: string; readonly code: number } | undefined
}

/** The right answer: one program at a time, no layers, no speculation. */
export const serial = (base: Files, programs: ReadonlyArray<Program>): Serial => {
  let files: Files = new Map(base)
  for (const program of programs) {
    const trial: Files = new Map(files)
    const code = execute(trial, program, () => {}, () => {})
    if (code !== 0) return { files, failed: { id: program.id, code } }
    files = trial
  }
  return { files, failed: undefined }
}

/** Finishes running attempts in a random order, one at a time. */
export const memoryHost = (base: Files, seed: number) => {
  const next = random(seed)
  const pending = new Map<number, () => void>()
  let ticket = 0
  let peak = 0
  const workspace = baseOf(base)
  const outcomeOf = (program: Program, view: ReadonlyArray<Layer>): Outcome => {
    const files: Files = new Map(base)
    for (const layer of view) apply(files, layer)
    const before: Files = new Map(files)
    const observed: Array<readonly [string, Aspect]> = []
    const written = new Set<string>()
    const erased = new Set<string>()
    const code = execute(files, program, (path, aspect) => observed.push([path, aspect]), (path) => {
      written.add(path)
      if (!files.has(path)) erased.add(path)
    })
    const left = layerOf(before, files, written, erased)
    const { entries, reads } = attemptOf(workspace, view, observed, left.entries)
    return { code, reads, layer: { ...left, entries } }
  }
  const host: Host<Program> = {
    base: workspace,
    start: (program, view) => {
      const outcome = outcomeOf(program, view)
      const id = ticket++
      const done = new Promise<Outcome>((resolve) => pending.set(id, () => resolve(outcome)))
      peak = Math.max(peak, pending.size)
      return { done, cancel: () => void pending.delete(id) }
    }
  }
  const drive = async <A>(work: Promise<A>): Promise<A> => {
    let settled = false
    const watched = work.finally(() => { settled = true })
    watched.catch(() => {})
    while (!settled) {
      const ids = [...pending.keys()]
      if (ids.length > 0) {
        const id = next.pick(ids)
        const resolve = pending.get(id)!
        pending.delete(id)
        resolve()
      }
      await new Promise((resume) => setImmediate(resume))
    }
    return watched
  }
  return { host, drive, outcomeOf, peak: () => peak }
}

const places = ["a", "b", "d/x", "d/y", "d/e/z", "e/x", "d", "e"]

export const randomCase = (seed: number): { readonly base: Files; readonly programs: ReadonlyArray<Program> } => {
  const next = random(seed)
  const path = () => next.pick(places)
  const op = (depth: number): Op => {
    const kind = next.pick([
      "read", "read", "exists", "list", "append", "write", "write", "remove", "clear", "makeOnly", "rename", "mode", "branch"
    ] as const)
    if (kind === "rename") return { do: kind, path: path(), to: path() }
    if (kind === "mode") return { do: kind, path: path(), mode: next.pick([0o644, 0o755]) }
    if (kind === "branch") return depth > 1 ? { do: "read", path: path() } : { do: kind, yes: ops(depth + 1), no: ops(depth + 1) }
    return { do: kind, path: path() }
  }
  const ops = (depth: number): Array<Op> => Array.from({ length: 1 + next.below(3) }, () => op(depth))
  const base: Files = new Map()
  for (const place of places) {
    if (next.below(2) === 0 || base.has(place)) continue
    for (let up = parentOf(place); up !== "."; up = parentOf(up)) base.set(up, { kind: "directory", mode: 0o755, data: "" })
    if (place !== "d" && place !== "e") base.set(place, { kind: "file", mode: next.pick([0o644, 0o755]), data: `base ${place}` })
  }
  const programs = Array.from({ length: 2 + next.below(7) }, (_, index): Program => ({
    id: `s${index}`,
    ops: next.below(12) === 0 ? [...ops(0), { do: "failSometimes" }] : ops(0),
    once: next.below(10) === 0,
    after: index > 0 && next.below(6) === 0 ? [`s${next.below(index)}`] : []
  }))
  return { base, programs }
}
