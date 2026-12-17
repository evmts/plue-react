/**
 * Deterministic shard ownership for build plans. Each target has a single
 * owner, but its prerequisites can appear in several machines' run sets.
 * All placement depends only on the plan, the count and the provided timings.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

const countOf = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const checkedCount = Schema.decodeUnknownSync(countOf)

/**
 * One machine's share: shard `index` of `count`, counted from 0.
 *
 * @category models
 * @since 1.0.0
 */
export const Shard = Schema.Struct({
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  count: countOf
}).check(Schema.makeFilter((shard) => shard.index < shard.count, { expected: "an index below the shard count" }))

/**
 * A decoded `Shard`.
 *
 * @category models
 * @since 1.0.0
 */
export type Shard = typeof Shard.Type

/**
 * The unsigned 32-bit FNV-1a hash of a label's UTF-16 code units.
 *
 * @throws {never}
 * @category accessors
 * @since 1.0.0
 */
export const fnv1a32 = (label: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < label.length; index++) {
    hash ^= label.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/**
 * The shard a label belongs to, for a positive integer shard count.
 *
 * @category accessors
 * @since 1.0.0
 */
export const shardOf = (label: string, count: number): number => fnv1a32(label) % checkedCount(count)

/**
 * The labels of `labels` that belong to `shard`, in their given order.
 *
 * @category accessors
 * @since 1.0.0
 */
export const labelsOf = (labels: ReadonlyArray<string>, shard: Shard): ReadonlyArray<string> => {
  const count = checkedCount(shard.count)
  return labels.filter((label) => fnv1a32(label) % count === shard.index)
}

/**
 * The shard of every label when durations are known: the longest label goes
 * first, each onto the shard with the least time so far. A label with no
 * measured duration goes where `shardOf` puts it. Every machine reading the
 * same durations computes the same answer.
 *
 * @category accessors
 * @since 1.0.0
 */
export const assign = (
  labels: ReadonlyArray<string>,
  count: number,
  durations: Readonly<Record<string, number>>
): ReadonlyMap<string, number> => {
  const weight = (label: string): number => {
    const duration = Object.hasOwn(durations, label) ? Number(durations[label]) : 0
    return Number.isFinite(duration) && duration > 0 ? duration : 0
  }
  return balance(labels, checkedCount(count), weight)
}

const byCodeUnit = (left: string, right: string): number => Number(left > right) - Number(left < right)

// A zero weight asks for stable hashing. Positive weights are always placed
// longest first. Only occupied bins consume memory, even for a 2^32 modulus.
const balance = (
  labels: ReadonlyArray<string>,
  bins: number,
  weight: (label: string) => number
): ReadonlyMap<string, number> => {
  const loads: Array<number> = []
  const lightest = (): number =>
    loads.length < bins
      ? loads.length
      : loads.reduce((best, load, index) => load < loads[best]! ? index : best, 0)
  const ordered = [...new Set(labels)].sort((a, b) => weight(b) - weight(a) || byCodeUnit(a, b))
  const assigned = new Map<string, number>()
  for (const label of ordered) {
    const duration = weight(label)
    if (duration === 0) {
      assigned.set(label, fnv1a32(label) % bins)
      continue
    }
    const index = lightest()
    const least = loads[index] ?? 0
    const next = least + duration
    // Only relative loads matter. Remove the common minimum if adding a job would overflow or disappear in rounding.
    if (!Number.isFinite(next) || next === least) {
      for (let shard = 0; shard < loads.length; shard++) loads[shard] = loads[shard]! - least
      loads[index] = duration
    } else {
      loads[index] = next
    }
    assigned.set(label, index)
  }
  return assigned
}

/** The weight of every root: its measured duration, else the measured roots' median, else one. */
const weigh = (roots: ReadonlyArray<string>, measured: ReadonlyMap<string, number>): ReadonlyMap<string, number> => {
  const known = roots.flatMap((root) => {
    const duration = measured.get(root)
    if (duration !== undefined && (!Number.isFinite(duration) || duration < 0)) {
      throw new RangeError(`Invalid duration for ${root}`)
    }
    return duration === undefined ? [] : [duration]
  }).sort((left, right) => left - right)
  const unmeasured = known.length === 0 ? 1 : known[Math.floor((known.length - 1) / 2)]!
  // A zero weight would let one part collect every instant target.
  return new Map(roots.map((root) => [root, Math.max(1, measured.get(root) ?? unmeasured)]))
}

/**
 * Orders unique roots longest estimated duration first, breaking ties by any
 * fallback structural estimate and then by UTF-16 code unit.
 *
 * When `measured` records durations for at least one root in `roots`, each
 * measured root weighs its recorded duration and each unmeasured root weighs
 * the measured roots' median (matching {@link split}). When no root is
 * measured, `fallbackWeights` (such as dependency closure size) supplies the
 * estimate; absent that, every root weighs one.
 *
 * @category planning
 * @since 1.0.0
 */
export const orderLongestFirst = (
  roots: ReadonlyArray<string>,
  measured: ReadonlyMap<string, number>,
  fallbackWeights?: ReadonlyMap<string, number>
): ReadonlyArray<string> => {
  const unique = [...new Set(roots)]
  const hasMeasured = unique.some((root) => measured.has(root))
  const fallbackOf = (root: string): number => {
    const raw = fallbackWeights?.get(root)
    return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : 1
  }
  const weights = hasMeasured
    ? weigh(unique, measured)
    : new Map(unique.map((root) => [root, fallbackOf(root)]))
  return unique.sort((left, right) =>
    weights.get(right)! - weights.get(left)! ||
    fallbackOf(right) - fallbackOf(left) ||
    byCodeUnit(left, right)
  )
}

/**
 * The maximum number of materialized parts in a single run. Sparse
 * assignment and hash functions support larger counts.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumParts = 1024

/**
 * Splits roots into `count` parts of near-equal measured duration. Each part
 * keeps the plan's order; a part may be empty when there are fewer roots than
 * parts. The count must be between 1 and {@link maximumParts}.
 *
 * @category planning
 * @since 1.0.0
 */
export const split = (
  roots: ReadonlyArray<string>,
  measured: ReadonlyMap<string, number>,
  count: number
): ReadonlyArray<ReadonlyArray<string>> => {
  const bins = checkedCount(count)
  if (bins > maximumParts) throw new RangeError(`At most ${maximumParts} parts can be materialized`)
  const unique = [...new Set(roots)]
  const weights = weigh(unique, measured)
  const owners = balance(unique, bins, (label) => weights.get(label)!)
  const parts = Array.from({ length: bins }, (): Array<string> => [])
  for (const root of unique) parts[owners.get(root)!]!.push(root)
  return parts
}

// Place a consumer with its prerequisites. Otherwise each shard can acquire
// a second copy of the same expensive toolchain after the split is balanced.
// Every label has one owner, even if multiple machines need it to run.
const placeClosures = (
  dependencies: ReadonlyMap<string, ReadonlyArray<string>>,
  measured: ReadonlyMap<string, number>,
  count: number
): ReadonlyMap<string, number> => {
  const labels = [...dependencies.keys()]
  const required = new Set<string>()
  for (const deps of dependencies.values()) for (const dep of deps) required.add(dep)
  const weights = weigh(labels, measured)
  const simple = () => balance(labels, count, (label) => weights.get(label)!)
  if (required.size === 0 || !labels.some((label) => measured.has(label))) return simple()
  // Unmeasured internal nodes are typically file groups. Assigning a
  // full test's median to each would make data-heavy targets dominate.
  const weight = (label: string) => required.has(label) && !measured.has(label) ? 1 : weights.get(label)!
  const groups: Array<{ label: string; members: Set<string>; cost: number }> = []
  // Bound work on unusually dense graphs. A fallback must depend only on
  // the graph, never on a particular runner's timing or available memory.
  let budget = 1_000_000
  for (const label of labels) {
    if (required.has(label)) continue
    const members = new Set([label])
    let cost = 0
    for (const member of members) {
      const deps = dependencies.get(member)!
      budget -= 1 + deps.length
      if (budget < 0) return simple()
      cost += weight(member)
      for (const dep of deps) members.add(dep)
    }
    groups.push({ label, members, cost })
  }
  groups.sort((a, b) => b.cost - a.cost || byCodeUnit(a.label, b.label))
  const parts = Array.from({ length: Math.min(count, groups.length) }, () => ({ cost: 0, covered: new Set<string>() }))
  const owner = new Map<string, number>()
  for (const group of groups) {
    let best = 0
    let lightest = Infinity
    for (const [index, part] of parts.entries()) {
      let cost = part.cost
      for (const member of group.members) if (!part.covered.has(member)) cost += weight(member)
      if (cost < lightest) {
        lightest = cost
        best = index
      }
    }
    // Extremely large finite durations may exceed the number range once
    // combined. The flat balancer removes a common minimum to keep progress.
    if (!Number.isFinite(lightest)) return simple()
    const chosen = parts[best]!
    chosen.cost = lightest
    for (const member of group.members) {
      chosen.covered.add(member)
      if (!owner.has(member)) owner.set(member, best)
    }
  }
  if (owner.size !== labels.length) return simple()
  return owner
}

/**
 * One target in a closed plan. Dependencies name other labels in the plan.
 *
 * @category models
 * @since 1.0.0
 */
export interface Target {
  readonly label: string
  readonly dependencies: ReadonlyArray<string>
}

/**
 * Every target owned by a machine in plan order, plus its full run set.
 *
 * @category models
 * @since 1.0.0
 */
export interface Selection {
  readonly owned: ReadonlyArray<string>
  readonly closure: ReadonlySet<string>
}

/**
 * Ownership is computed once and can be recorded with the plan. Each machine
 * can then select its work without another scheduling pass.
 *
 * @category models
 * @since 1.0.0
 */
export interface Partition {
  readonly algorithm: "fnv1a32/v1" | "median-closure/v1"
  readonly count: number
  readonly owners: ReadonlyMap<string, number>
  readonly select: (index: number) => Selection
}

/**
 * Partition a plan using the same rules as `smthrs ci --shard`. Omit timings
 * to hash labels. A timings map (including an empty one) enables balancing
 * with a median fallback for unknown roots and unit cost for unknown
 * prerequisites. Each machine pays for a shared prerequisite once.
 *
 * Use {@link assign} for independent jobs whose unknown durations should
 * instead fall back to stable hashing.
 *
 * @category planning
 * @since 1.0.0
 */
export const partition = (
  targets: ReadonlyArray<Target>,
  count: number,
  measured?: ReadonlyMap<string, number> | undefined
): Partition => {
  const bins = checkedCount(count)
  const dependencies = new Map<string, ReadonlyArray<string>>()
  for (const target of targets) {
    if (dependencies.has(target.label)) throw new TypeError(`Duplicate target ${target.label}`)
    dependencies.set(target.label, [...target.dependencies])
  }
  for (const [label, deps] of dependencies) {
    for (const dep of deps) {
      if (!dependencies.has(dep)) throw new TypeError(`Missing dependency ${dep} of ${label}`)
    }
  }
  const labels = [...dependencies.keys()]
  const owners = measured === undefined
    ? new Map(labels.map((label) => [label, fnv1a32(label) % bins]))
    : placeClosures(dependencies, measured, bins)
  return {
    algorithm: measured === undefined ? "fnv1a32/v1" : "median-closure/v1",
    count: bins,
    owners,
    select(index) {
      if (!Number.isInteger(index) || index < 0 || index >= bins) throw new RangeError("Invalid shard index")
      const owned = labels.filter((label) => owners.get(label) === index)
      const closure = new Set(owned)
      for (const label of closure) {
        for (const dependency of dependencies.get(label)!) closure.add(dependency)
      }
      return { owned, closure }
    }
  }
}
