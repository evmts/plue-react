/**
 * Program-order dependence over declared resources.
 *
 * Steps arrive in the order the author wrote them, each with the regions it
 * reads and writes. The result is the smallest set of waits that keeps every
 * pair of conflicting steps in that order and lets every other pair overlap.
 *
 * A region is a path prefix: it stands for one resource and everything beneath
 * it. That is coarser than `Effects.overlaps`, on purpose. A tool that lists
 * `src` declares the literal `src`, and a step that creates `src/new.ts`
 * changes what the listing returns, so the two must stay ordered.
 */
import type { Effects } from "@smthrs/core"
import { FileSet } from "@smthrs/plan"

/** A resource prefix. `[]` is everything, files and the outside world. */
export type Region = ReadonlyArray<string>

export interface Access {
  readonly reads: ReadonlyArray<Region>
  readonly writes: ReadonlyArray<Region>
  /**
   * The regions are a ceiling, not the truth: the real ones depend on a value
   * no step has produced yet. Every wait to or from this step is `gated`.
   */
  readonly late?: boolean | undefined
  /** Nothing may be undone after this step, so it waits for every earlier one. */
  readonly commit?: boolean | undefined
}

export type Reason = "reads what it wrote" | "overwrites it" | "changes what it read" | "commits after it"

export interface Wait {
  /** A step index, or `steps + n` for `Order.joins[n]`. */
  readonly on: number
  readonly why: Reason
  readonly at: string
  /** Wait only if the real regions, known at run time, turn out to conflict. */
  readonly gated: boolean
}

export interface Order {
  readonly steps: number
  readonly waits: ReadonlyArray<ReadonlyArray<Wait>>
  /**
   * Shared waits. Forty readers of a tree after a thousand writers would need
   * 40,000 edges; one join that waits for the writers makes it 1,040.
   */
  readonly joins: ReadonlyArray<ReadonlyArray<number>>
}

const files = "fs"

export const workspace: Region = [files]

/**
 * The region of one `Effects` path or pattern. Everything from the first
 * wildcard segment on is dropped, which only ever widens the region. A path
 * that climbs out of the workspace is treated as touching all of it.
 */
export const regionOf = (pattern: string, root = ""): Region => {
  let path = FileSet.folded(pattern)
  const base = FileSet.folded(root).replace(/\/+$/, "")
  if (base !== "" && (path === base || path.startsWith(`${base}/`))) path = path.slice(base.length)
  // Without a known root an absolute path may name any workspace file.
  else if (path.startsWith("/") && !/^\/\**$/.test(path)) return [files]
  const region: Array<string> = [files]
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (region.length === 1) return [files]
      region.pop()
      continue
    }
    if (segment.includes("*")) break
    region.push(segment)
  }
  return region
}

/**
 * What a declaration lets a step do. `expected` means "these are the effects
 * worth naming", so it proves nothing about the rest: unless the caller vouches
 * for the list, such a step is a barrier. An irreversible step also touches the
 * outside world, which keeps two of them in program order.
 */
export const accessOf = (
  declaration: Effects.Declaration,
  options: { readonly root?: string | undefined; readonly complete?: boolean | undefined } = {}
): Access => {
  const irreversible = declaration.tier === "irreversible"
  if (declaration.mode !== "hermetic" && options.complete !== true) {
    return { reads: [[]], writes: [[]], commit: irreversible }
  }
  const region = (pattern: string) => regionOf(pattern, options.root)
  return {
    reads: declaration.reads.map(region),
    writes: [...declaration.writes.map(region), ...(irreversible ? [["world"]] : [])],
    commit: irreversible
  }
}

export const covers = (outer: Region, inner: Region): boolean =>
  outer.length <= inner.length && outer.every((segment, index) => segment === inner[index])

export const overlaps = (a: Region, b: Region): boolean => covers(a, b) || covers(b, a)

const anyOverlap = (left: ReadonlyArray<Region>, right: ReadonlyArray<Region>): boolean =>
  left.some((a) => right.some((b) => overlaps(a, b)))

/** Whether two steps may not run at once: one of them writes what the other touches. */
export const conflicts = (a: Access, b: Access): boolean =>
  anyOverlap(a.writes, b.writes) || anyOverlap(a.writes, b.reads) || anyOverlap(a.reads, b.writes)

/** Regions of `claimed` that no region of `ceiling` covers. */
export const outside = (ceiling: ReadonlyArray<Region>, claimed: ReadonlyArray<Region>): ReadonlyArray<Region> =>
  claimed.filter((region) => !ceiling.some((allowed) => covers(allowed, region)))

export const show = (region: Region): string =>
  region.length === 0 ? "everything" : region.length === 1 ? `${region[0]}:**` : region.slice(1).join("/")

/** Steps that touched one place, split by whether their regions are certain. */
interface Touch {
  known: Array<number>
  late: Array<number>
}

/**
 * One resource prefix. `readers`/`writers` name steps that declared exactly
 * this prefix; the `within` lists name every step that declared it or something
 * beneath it. A certain write empties its cell: whatever conflicts with an
 * emptied entry also conflicts with the write, which already waits for it.
 */
interface Cell {
  readonly children: Map<string, Cell>
  readers: Touch
  writers: Touch
  readersWithin: Touch
  writersWithin: Touch
}

const touch = (): Touch => ({ known: [], late: [] })
const cell = (): Cell => ({
  children: new Map(),
  readers: touch(),
  writers: touch(),
  readersWithin: touch(),
  writersWithin: touch()
})

/** A list this short is cheaper as edges than as a join. */
const joinAbove = 4

export const order = (accesses: ReadonlyArray<Access>): Order => {
  const steps = accesses.length
  const joins: Array<ReadonlyArray<number>> = []
  const waits: Array<ReadonlyArray<Wait>> = []
  const root = cell()
  const earlier = touch()

  /** Replaces a long list by one join of it, so later steps pay for it once. */
  const compress = (list: Touch): ReadonlyArray<number> => {
    if (list.known.length > joinAbove) {
      joins.push(list.known)
      list.known = [steps + joins.length - 1]
    }
    return list.known
  }
  const leaves = (ids: ReadonlyArray<number>): ReadonlyArray<number> =>
    ids.flatMap((id) => id < steps ? [id] : leaves(joins[id - steps]!))

  for (let index = 0; index < steps; index++) {
    const step = accesses[index]!
    const late = step.late === true
    const found = new Map<number, Wait>()
    const add = (on: number, why: Reason, region: Region, gated: boolean) => {
      if (on === index) return
      const known = found.get(on)
      if (known === undefined || (known.gated && !gated)) found.set(on, { on, why, at: show(region), gated })
    }
    /** `certain` says this step's region contains the other's whole ceiling. */
    const collect = (list: Touch, why: Reason, region: Region, certain: boolean) => {
      // A late step needs one gate per rival, so it cannot wait on a join.
      for (const on of late ? leaves(list.known) : compress(list)) add(on, why, region, late)
      for (const on of list.late) add(on, why, region, late || !certain)
    }
    const visit = (region: Region, above: (cell: Cell) => void, at: (cell: Cell) => void) => {
      let current = root
      for (const segment of region) {
        above(current)
        const next = current.children.get(segment)
        if (next === undefined) return
        current = next
      }
      at(current)
    }
    for (const region of step.reads) {
      visit(
        region,
        (cell) => collect(cell.writers, "reads what it wrote", region, false),
        (cell) => collect(cell.writersWithin, "reads what it wrote", region, true)
      )
    }
    for (const region of step.writes) {
      visit(region, (cell) => {
        collect(cell.writers, "overwrites it", region, false)
        collect(cell.readers, "changes what it read", region, false)
      }, (cell) => {
        collect(cell.writersWithin, "overwrites it", region, true)
        collect(cell.readersWithin, "changes what it read", region, true)
      })
    }
    if (step.commit === true) {
      for (const on of [...compress(earlier), ...earlier.late]) add(on, "commits after it", ["world"], false)
      // Whatever waits for this step has now waited for all of those.
      earlier.known = []
      earlier.late = []
    }

    const push = (list: Touch) => {
      const target = late ? list.late : list.known
      if (target[target.length - 1] !== index) target.push(index)
    }
    const path = (region: Region): ReadonlyArray<Cell> => {
      const cells = [root]
      for (const segment of region) {
        const parent = cells[cells.length - 1]!
        let child = parent.children.get(segment)
        if (child === undefined) parent.children.set(segment, child = cell())
        cells.push(child)
      }
      return cells
    }
    for (const region of step.reads) {
      const cells = path(region)
      for (const each of cells) push(each.readersWithin)
      push(cells[cells.length - 1]!.readers)
    }
    for (const region of step.writes) {
      const cells = path(region)
      const target = cells[cells.length - 1]!
      if (!late) {
        target.children.clear()
        target.readers = touch()
        target.writers = touch()
        target.readersWithin = touch()
        target.writersWithin = touch()
      }
      for (const each of cells) push(each.writersWithin)
      push(target.writers)
    }
    push(earlier)
    waits.push([...found.values()].sort((a, b) => a.on - b.on))
  }
  return { steps, waits, joins }
}

/** Every step each step transitively waits for, with joins expanded and gates taken as closed. */
export const closure = (order: Order): ReadonlyArray<ReadonlySet<number>> => {
  const reached: Array<Set<number>> = []
  const joined = new Map<number, ReadonlySet<number>>()
  const from = (id: number): ReadonlySet<number> => {
    if (id < order.steps) return new Set([id, ...reached[id]!])
    let set = joined.get(id)
    if (set === undefined) {
      set = new Set(order.joins[id - order.steps]!.flatMap((each) => [...from(each)]))
      joined.set(id, set)
    }
    return set
  }
  for (let index = 0; index < order.steps; index++) {
    reached.push(new Set(order.waits[index]!.flatMap((wait) => [...from(wait.on)])))
  }
  return reached
}
