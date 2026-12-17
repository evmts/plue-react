/**
 * Divides one run across machines.
 *
 * `--shard <index>/<count>` gives a machine one share of the planned targets
 * and every dependency they need; a dependency another shard owns is replayed
 * when the cache already holds it and run again when it does not. Without
 * timings, a target belongs to the shard its label hashes to: 32-bit FNV-1a
 * over the label's UTF-16 code units, modulo `count`. Core and Smithers CI use the
 * same scheduler.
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

import { maximumParts, partition, type Shard } from "@smthrs/targets/Scheduler"
import * as Data from "effect/Data"
import type * as Executor from "../Executor.ts"
import type { PackagePlan } from "./PackageOptions.ts"

export { orderLongestFirst, type Shard, shardOf, split } from "@smthrs/targets/Scheduler"

/** A `--shard` or `--timings` input the run cannot use; the message names it and says why. */
class ShardRefused extends Data.TaggedError("smithers-build/ShardRefused")<{ readonly message: string }> {}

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
  if (match === null || index >= count || count > maximumParts) {
    throw new ShardRefused({
      message: `--shard expects <index>/<count> with 0 <= index < count <= ${maximumParts}, received ${
        JSON.stringify(text)
      }`
    })
  }
  return { index, count }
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

/**
 * The merged plan one shard runs. Its roots are the targets it owns; its
 * targets are those and exactly their dependency closure, in plan order.
 *
 * Without `measured`, labels are assigned by {@link shardOf}. With `measured`,
 * labels are placed by {@link partition} so every shard derives the same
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
  const { closure, owned } = partition(plan.targets, shard.count, measured).select(shard.index)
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
  const { closure, owned } = partition(plan.workList, shard.count, measured).select(shard.index)
  return { ...plan, roots: owned, workList: plan.workList.filter((node) => closure.has(node.label)) }
}
