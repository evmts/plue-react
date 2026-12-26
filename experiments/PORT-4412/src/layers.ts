/**
 * Approach C, part 1: what a step saw, and whether a different history would
 * have shown it the same thing.
 *
 * A finished step is a layer: the files it wrote, the names it removed, the
 * directories it made. A view is the base workspace under a list of layers in
 * plan order. Nothing here touches a filesystem: a host supplies each layer's
 * and the base's fingerprints, so the same rules hold for real files and for
 * the in-memory ones the property tests use.
 */

/** `opaque` is a directory that hides everything beneath it in older layers. */
export type Kind = "file" | "directory" | "opaque" | "link" | "removed"

export interface Entry {
  readonly kind: Kind
  readonly mode: number
  /** A file with more than one name. Layers keep each name as a separate file. */
  readonly linked?: boolean
  /**
   * A directory the step only wrote beneath. It is in the layer as the step
   * found it, so over a different history it would still turn whatever is
   * there into that directory.
   */
  readonly kept?: boolean
}

export interface Layer {
  readonly entries: ReadonlyMap<string, Entry>
  /** Content identity of a file, or a link's target. */
  readonly fingerprint: (path: string) => string
}

export interface Base {
  readonly entry: (path: string) => Entry | undefined
  readonly fingerprint: (path: string) => string
  readonly names: (directory: string) => ReadonlyArray<string>
}

/**
 * Which part of a path a step looked at. Narrower aspects are what keep two
 * steps independent when one merely created a file the other overwrote.
 *
 * - `value`: kind, bytes, mode and link target
 * - `exists`, `directory`: that one fact
 * - `target`: only what an overwrite keeps, which is an existing file's mode
 * - `names`: a directory's listing
 * - `listed`: what one name in a listing is; never observed alone
 */
export type Aspect = "value" | "exists" | "directory" | "target" | "names" | "listed"

export interface Reads {
  readonly aspects: ReadonlyMap<string, ReadonlySet<Aspect>>
  /** Every directory above an observed path. */
  readonly above: ReadonlySet<string>
  /** The mode each overwritten file ended with. */
  readonly modes: ReadonlyMap<string, number>
}

export const parentOf = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash === -1 ? "." : path.slice(0, slash)
}

export const makeReads = (
  observed: Iterable<readonly [path: string, aspect: Aspect]>,
  made: ReadonlyMap<string, Entry>
): Reads => {
  const modes = new Map<string, number>()
  const aspects = new Map<string, Set<Aspect>>()
  const above = new Set<string>()
  for (const [path, aspect] of observed) {
    const entry = aspect === "target" ? made.get(path) : undefined
    if (entry?.kind === "file") modes.set(path, entry.mode)
    const known = aspects.get(path)
    if (known !== undefined) {
      known.add(aspect)
      continue
    }
    aspects.set(path, new Set([aspect]))
    for (let up = parentOf(path); up !== "." && !above.has(up); up = parentOf(up)) above.add(up)
  }
  return { aspects, above, modes }
}

/**
 * One finished attempt: what it saw on `view`, and the layer it left. A
 * directory it only wrote beneath is in the layer too, so it counts as seen.
 */
export const attemptOf = (
  base: Base,
  view: ReadonlyArray<Layer>,
  observed: ReadonlyArray<readonly [path: string, aspect: Aspect]>,
  left: ReadonlyMap<string, Entry>
): { readonly reads: Reads; readonly entries: ReadonlyMap<string, Entry> } => {
  const entries = new Map(left)
  const seen = [...observed]
  for (const [path, entry] of left) {
    if (entry.kind !== "directory") continue
    const found = lookup(base, view, path)
    if (kindOf(found) !== "directory") continue
    seen.push([path, "value"])
    if (found!.entry.mode === entry.mode) entries.set(path, { ...entry, kept: true })
  }
  return { reads: makeReads(seen, entries), entries }
}

const hides = (entry: Entry | undefined): boolean => entry !== undefined && entry.kind !== "directory"

/** Whether adding or removing `layer` could change anything in `reads`. Never misses a change. */
export const touches = (layer: Layer, reads: Reads): boolean => anyTouching(layer, reads, false)

/** The same for a layer whose step saw the current history, where a kept directory changes nothing. */
const informs = (layer: Layer, reads: Reads): boolean => anyTouching(layer, reads, true)

const anyTouching = (layer: Layer, reads: Reads, ignoreKept: boolean): boolean => {
  for (const [path, entry] of layer.entries) {
    if (ignoreKept && entry.kept) continue
    if (reads.aspects.has(path)) return true
    if (reads.aspects.get(parentOf(path))?.has("names")) return true
    if (entry.kind !== "directory" && reads.above.has(path)) return true
  }
  return false
}

/**
 * The layers a step needs under it to see what it saw on `view`. Any history
 * holding these, and only layers of `view` besides, shows it the same things:
 * the newest layer that speaks about a path is the one that decides it.
 */
export const influences = (base: Base, reads: Reads, view: ReadonlyArray<Layer>): ReadonlySet<Layer> => {
  const needed = new Set<Layer>()
  const relevant = view.filter((layer) => informs(layer, reads))
  const consider = (path: string, aspect: Aspect) => {
    const speaking = relevant.filter((layer) => touchesPath(layer, path, aspect, true))
    // Layers that each leave this as it was, such as a file they only rewrite, can come at any time.
    if (!speaking.every((layer) => leavesAlone(base, reads, path, aspect, layer))) needed.add(speaking[speaking.length - 1]!)
  }
  for (const [path, aspects] of reads.aspects) {
    for (const aspect of aspects) {
      if (aspect !== "names") {
        consider(path, aspect)
        continue
      }
      // A listing is the directory itself, and then what each changed name in it is.
      consider(path, "directory")
      const changed = new Set<string>()
      for (const layer of relevant) for (const name of layer.entries.keys()) if (parentOf(name) === path) changed.add(name)
      for (const name of changed) consider(name, "listed")
    }
  }
  return needed
}

/** Whether a step would see or do the same with `layer` alone as with nothing. Used for hints only. */
const leavesAlone = (base: Base, reads: Reads, path: string, aspect: Aspect, layer: Layer): boolean =>
  aspect === "target" && lookup(base, [], path) === undefined
    // An overwrite inherits a mode it did not choose, unless that is what a new file gets anyway.
    ? lookup(base, [layer], path)?.entry.mode === 0o644
    : sameAspect(base, reads, path, aspect, [], [layer])

const touchesPath = (layer: Layer, path: string, aspect: Aspect, ignoreKept = false): boolean => {
  const entry = layer.entries.get(path)
  if (entry !== undefined && !(ignoreKept && entry.kept)) return true
  for (let up = parentOf(path); up !== "."; up = parentOf(up)) if (hides(layer.entries.get(up))) return true
  if (aspect !== "names") return false
  for (const [name, below] of layer.entries) if (parentOf(name) === path && !(ignoreKept && below.kept)) return true
  return false
}

type Found = { readonly entry: Entry; readonly from: Layer | Base } | undefined

/** What `path` is in a view: the newest layer that says anything about it decides. */
export const lookup = (base: Base, view: ReadonlyArray<Layer>, path: string): Found => {
  for (let index = view.length - 1; index >= 0; index--) {
    const layer = view[index]!
    const entry = layer.entries.get(path)
    if (entry !== undefined) return entry.kind === "removed" ? undefined : { entry, from: layer }
    for (let up = parentOf(path); up !== "."; up = parentOf(up)) if (hides(layer.entries.get(up))) return undefined
  }
  const entry = base.entry(path)
  return entry === undefined ? undefined : { entry, from: base }
}

const names = (base: Base, view: ReadonlyArray<Layer>, directory: string): string => {
  const decided = new Map<string, boolean>()
  let open = true
  for (let index = view.length - 1; index >= 0 && open; index--) {
    const layer = view[index]!
    for (const [path, entry] of layer.entries) {
      if (parentOf(path) === directory && !decided.has(path)) decided.set(path, entry.kind !== "removed")
    }
    for (let up = directory; up !== "."; up = parentOf(up)) if (hides(layer.entries.get(up))) open = false
  }
  if (open) {
    for (const name of base.names(directory)) {
      const path = directory === "." ? name : `${directory}/${name}`
      if (!decided.has(path)) decided.set(path, true)
    }
  }
  return JSON.stringify(
    [...decided].flatMap(([path, present]) => present ? [[path, kindOf(lookup(base, view, path))]] : []).sort()
  )
}

const kindOf = (found: Found): string =>
  found === undefined ? "absent" : found.entry.kind === "opaque" ? "directory" : found.entry.kind

/** The observed fact, as text two histories can be compared by. */
const fact = (
  base: Base,
  view: ReadonlyArray<Layer>,
  path: string,
  aspect: Exclude<Aspect, "target">
): string => {
  if (aspect === "names") return names(base, view, path)
  const found = lookup(base, view, path)
  const kind = kindOf(found)
  switch (aspect) {
    case "exists":
      return String(found !== undefined)
    case "directory":
      return String(kind === "directory")
    case "listed":
      return kind
    case "value":
      return found === undefined || kind === "directory"
        ? `${kind} ${found?.entry.mode}`
        : `${kind} ${found.entry.mode} ${found.from.fingerprint(path)}`
  }
}

/**
 * Overwriting a file keeps its mode, and creating one picks a mode. So an
 * overwrite is unchanged when the file had the same mode in both histories, or
 * when it is new and an earlier step now makes it with the mode it was given.
 */
const sameTarget = (before: Found, after: Found, made: number | undefined): boolean => {
  if (before === undefined) return after === undefined || (after.entry.kind === "file" && after.entry.mode === made)
  return after !== undefined && kindOf(after) === kindOf(before) && after.entry.mode === before.entry.mode
}

/**
 * The first symlink above `path`, if one is in the way. Observed names are
 * already resolved, so a link that appears above one means it now leads
 * somewhere else, whatever is or is not recorded at the name itself.
 */
const linkAbove = (base: Base, view: ReadonlyArray<Layer>, path: string): string | undefined => {
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    const parent = path.slice(0, slash)
    const found = lookup(base, view, parent)
    if (found?.entry.kind === "link") return `${parent} ${found.from.fingerprint(parent)}`
    if (kindOf(found) !== "directory") return undefined
  }
  return undefined
}

const sameAspect = (
  base: Base,
  reads: Reads,
  path: string,
  aspect: Aspect,
  before: ReadonlyArray<Layer>,
  after: ReadonlyArray<Layer>
): boolean =>
  linkAbove(base, before, path) !== linkAbove(base, after, path)
    ? false
    : aspect === "target"
    ? sameTarget(lookup(base, before, path), lookup(base, after, path), reads.modes.get(path))
    : fact(base, before, path, aspect) === fact(base, after, path, aspect)

/**
 * Whether a step that ran on `before` would have seen exactly the same things
 * on `after`. This is the whole correctness argument: a step is a function of
 * what it observes, so equal observations mean its recorded layer is the layer
 * a run on `after` would have produced.
 */
export const sameObservations = (
  base: Base,
  reads: Reads,
  before: ReadonlyArray<Layer>,
  after: ReadonlyArray<Layer>
): boolean => {
  const kept = new Set(before)
  const later = new Set(after)
  const changed = [...before.filter((layer) => !later.has(layer)), ...after.filter((layer) => !kept.has(layer))]
    .filter((layer) => touches(layer, reads))
  if (changed.length === 0) return true
  for (const [path, aspects] of reads.aspects) {
    for (const aspect of aspects) {
      if (!changed.some((layer) => touchesPath(layer, path, aspect))) continue
      if (!sameAspect(base, reads, path, aspect, before, after)) return false
    }
  }
  return true
}
