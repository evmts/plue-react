/**
 * Divides one run across machines.
 *
 * `--shard <index>/<count>` gives a machine one share of the planned targets
 * and every dependency they need; a dependency another shard owns is replayed
 * when the cache already holds it and run again when it does not. Without
 * timings, a target belongs to the shard its label hashes to: 32-bit FNV-1a
 * over the label's UTF-16 code units, modulo `count`. The rule is the one
 * `smithers-ci` declares in its `Shard` contract; both packages test against
 * the same label and shard pairs.
 *
 * When `--timings` supplies measured durations from earlier `--results-file`
 * records or a committed `{ durationMs }` map, {@link select} assigns
 * dependency closures longest-first, counting shared prerequisites once
 * per machine and breaking ties deterministically.
 * Every machine plans the same commit and reads the same timings, so each
 * derives the same split with no coordinator.
 *
 * `ci --remote` uses the same {@link split} and {@link measure} helpers.
 *
 * @since 1.0.0
 */

import * as Data from "effect/Data"
import type * as Executor from "../Executor.ts"
import type { PackagePlan } from "./PackageOptions.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * One machine's share: shard `index` of `count`, counted from zero.
 *
 * @category models
 * @since 1.0.0
 */
export interface Shard {
  readonly index: number
  readonly count: number
}

/** A `--shard` or `--timings` input the run cannot use; the message names it and says why. */
class ShardRefused extends Data.TaggedError("smithers-build/ShardRefused")<{ readonly message: string }> {}

/** The most shards one run may have. */
const maxCount = 1024

/**
 * Parses `--shard <index>/<count>`, counted from zero.
 *
 * @category parsing
 * @since 1.0.0
 */
export const parse = (text: string): Shard => {
  const match = /^(0|[1-9]\d{0,3})\/([1-9]\d{0,3})$/.exec(text)
  const index = Number(match?.[1])
  const count = Number(match?.[2])
  if (match === null || index >= count || count > maxCount) {
    throw new ShardRefused({
      message: `--shard expects <index>/<count> with 0 <= index < count <= ${maxCount}, received ${
        JSON.stringify(text)
      }`
    })
  }
  return { index, count }
}

/**
 * The shard a label belongs to among `count` shards: 32-bit FNV-1a over the
 * label's UTF-16 code units, modulo `count`.
 *
 * @category planning
 * @since 1.0.0
 */
export const shardOf = (label: string, count: number): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < label.length; index++) {
    hash ^= label.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash % count
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Reads measured durations, in milliseconds by label, out of one
 * `--results-file` document (`{ results: [...] }`) or committed timings
 * document (`{ durationMs: { [label]: number } }`) and into `measured`.
 *
 * In a results document, only a target that ran counts: a cache hit's duration
 * is the replay, a skipped or cancelled target has none. A label a later
 * document measures again takes the later duration.
 *
 * @category parsing
 * @since 1.0.0
 */
export const measure = (source: string, content: string, measured: Map<string, number>): void => {
  let document: unknown
  try {
    document = JSON.parse(content)
  } catch (cause) {
    throw new ShardRefused({ message: `${source}: timings are not JSON (${(cause as Error).message})` })
  }
  if (!isRecord(document)) {
    throw new ShardRefused({ message: `${source}: timings need a results array, as --results-file writes` })
  }
  if (!Object.hasOwn(document, "results") && Object.hasOwn(document, "durationMs")) {
    const durations = document["durationMs"]
    if (!isRecord(durations)) {
      throw new ShardRefused({ message: `${source}: durationMs must be an object mapping labels to milliseconds` })
    }
    for (const [label, durationMs] of Object.entries(durations)) {
      if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
        throw new ShardRefused({
          message: `${source}: durationMs[${JSON.stringify(label)}] needs a duration in milliseconds`
        })
      }
      measured.set(label, durationMs)
    }
    return
  }
  if (!Array.isArray(document["results"])) {
    throw new ShardRefused({ message: `${source}: timings need a results array, as --results-file writes` })
  }
  for (const [position, row] of (document["results"] as ReadonlyArray<unknown>).entries()) {
    if (!isRecord(row)) throw new ShardRefused({ message: `${source}: results[${position}] is not an object` })
    const { durationMs, label, status } = row
    if (typeof label !== "string" || typeof status !== "string") {
      throw new ShardRefused({ message: `${source}: results[${position}] needs a label and a status` })
    }
    if (status !== "ran" && status !== "failed") continue
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
      throw new ShardRefused({ message: `${source}: results[${position}] (${label}) needs a duration in milliseconds` })
    }
    measured.set(label, durationMs)
  }
}

/** The weight of every root: its measured duration, else the measured roots' median, else one. */
const weigh = (roots: ReadonlyArray<string>, measured: ReadonlyMap<string, number>): ReadonlyMap<string, number> => {
  const known = roots.flatMap((root) => {
    const duration = measured.get(root)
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
 * Splits roots into `count` parts of near-equal measured duration. Each part
 * keeps the plan's order; a part may be empty when there are fewer roots than
 * parts.
 *
 * @category planning
 * @since 1.0.0
 */
export const split = (
  roots: ReadonlyArray<string>,
  measured: ReadonlyMap<string, number>,
  count: number
): ReadonlyArray<ReadonlyArray<string>> => {
  const weights = weigh(roots, measured)
  const longestFirst = [...roots].sort((left, right) =>
    weights.get(right)! - weights.get(left)! || byCodeUnit(left, right)
  )
  const totals = Array.from({ length: count }, () => 0)
  const part = new Map<string, number>()
  for (const root of longestFirst) {
    let lightest = 0
    for (let index = 1; index < count; index++) {
      if (totals[index]! < totals[lightest]!) lightest = index
    }
    totals[lightest]! += weights.get(root)!
    part.set(root, lightest)
  }
  return totals.map((_, index) => roots.filter((root) => part.get(root) === index))
}

// Place a consumer with its prerequisites. Otherwise each shard can acquire
// a second copy of the same expensive toolchain after the split is balanced.
// Every label has one owner, even if multiple machines need it to run.
const placeClosures = (
  dependencies: ReadonlyMap<string, ReadonlyArray<string>>,
  measured: ReadonlyMap<string, number>,
  shard: Shard
): ReadonlyArray<string> => {
  const labels = [...dependencies.keys()]
  const required = new Set<string>()
  for (const deps of dependencies.values()) for (const dep of deps) required.add(dep)
  const simple = () => split(labels, measured, shard.count)[shard.index]!
  if (required.size === 0 || !labels.some((label) => measured.has(label))) return simple()
  const weights = weigh(labels, measured)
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
  const parts = Array.from({ length: shard.count }, () => ({ cost: 0, covered: new Set<string>() }))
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
    const chosen = parts[best]!
    chosen.cost = lightest
    for (const member of group.members) {
      chosen.covered.add(member)
      if (!owner.has(member)) owner.set(member, best)
    }
  }
  if (owner.size !== labels.length) return simple()
  return labels.filter((label) => owner.get(label) === shard.index)
}

/** The labels `shard` owns, in plan order, and the closure it runs: those labels and every dependency. */
const closureOf = (
  targets: ReadonlyArray<{ readonly label: string; readonly dependencies: ReadonlyArray<string> }>,
  shard: Shard,
  measured?: ReadonlyMap<string, number> | undefined
): { readonly owned: ReadonlyArray<string>; readonly closure: ReadonlySet<string> } => {
  const labels = targets.map(({ label }) => label)
  const dependencies = new Map(targets.map((target) => [target.label, target.dependencies]))
  const owned = measured === undefined
    ? labels.filter((label) => shardOf(label, shard.count) === shard.index)
    : placeClosures(dependencies, measured, shard)
  const closure = new Set<string>()
  const pending = [...owned]
  while (pending.length > 0) {
    const label = pending.pop()!
    if (closure.has(label)) continue
    closure.add(label)
    pending.push(...dependencies.get(label)!)
  }
  return { owned, closure }
}

/**
 * The merged plan one shard runs. Its roots are the targets it owns; its
 * targets are those and exactly their dependency closure, in plan order.
 *
 * Without `measured`, labels are assigned by {@link shardOf}. With `measured`,
 * labels are placed by {@link placeClosures} so every shard derives the same
 * timing-balanced partition with no coordinator.
 *
 * @category planning
 * @since 1.0.0
 */
export const select = (
  plan: Executor.MergedPlan,
  shard: Shard,
  measured?: ReadonlyMap<string, number> | undefined
): Executor.MergedPlan => {
  const { closure, owned } = closureOf(plan.targets, shard, measured)
  return {
    roots: owned,
    targets: plan.targets.filter((target) => closure.has(target.label)),
    edges: plan.edges.filter((edge) => closure.has(edge.to)),
    warnings: plan.warnings
  }
}

/**
 * The package plan one shard runs, by the same rule as {@link select}.
 * Nodes that are planned but never scheduled stay available to consumers.
 *
 * @category planning
 * @since 1.0.0
 */
export const selectPackage = (
  plan: PackagePlan,
  shard: Shard,
  measured?: ReadonlyMap<string, number> | undefined
): PackagePlan => {
  const { closure, owned } = closureOf(plan.workList, shard, measured)
  return { ...plan, roots: owned, workList: plan.workList.filter((node) => closure.has(node.label)) }
}
