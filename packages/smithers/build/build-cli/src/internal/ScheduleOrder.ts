/**
 * Critical-path duration weights and deterministic dispatch selection for the
 * target scheduler.
 *
 * @since 1.0.0
 */

const finiteDuration = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : 0

const finitePriority = (value: number | undefined): number => value !== undefined && Number.isFinite(value) ? value : 0

/**
 * Computes each target's longest remaining-duration dependency chain (in
 * milliseconds) over a validated topological order (dependencies before
 * dependents).
 *
 * A target with no finite positive duration contributes `0` of its own while
 * still inheriting the longest remaining chain of its dependents, so an
 * unmeasured prerequisite of a slow target is prioritized ahead of shorter
 * independent work. Returns `undefined` when no target in `order` has finite
 * positive timing data, preserving the default ready-queue order without extra
 * work.
 *
 * @since 1.0.0
 * @private
 */
export const remainingChainDurations = (
  order: ReadonlyArray<string>,
  dependents: ReadonlyMap<string, ReadonlyArray<string>>,
  durations: ReadonlyMap<string, number> | undefined
): ReadonlyMap<string, number> | undefined => {
  if (durations === undefined || durations.size === 0 || order.length === 0) return undefined
  const own = new Map<string, number>()
  for (const label of order) {
    const value = finiteDuration(durations.get(label))
    if (value > 0) own.set(label, value)
  }
  if (own.size === 0) return undefined
  const chain = new Map<string, number>()
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const label = order[index]!
    let longestDependent = 0
    const children = dependents.get(label)
    if (children !== undefined) {
      for (const dependent of children) {
        const dependentChain = chain.get(dependent)!
        if (dependentChain > longestDependent) longestDependent = dependentChain
      }
    }
    chain.set(label, Math.min(Number.MAX_VALUE, (own.get(label) ?? 0) + longestDependent))
  }
  return chain
}

/**
 * Selects the index in `ready` of the next ordinary target to dispatch, or `-1`
 * when every ready target is exclusive.
 *
 * Ordering among runnable ordinary targets:
 * 1. Explicit predictive priority (`priority.get(label) ?? 0`, ignoring
 *    non-finite values), highest first.
 * 2. Longest remaining-duration dependency chain
 *    (`remainingChain.get(label) ?? 0`), highest first.
 * 3. Stable ready-queue position (first ready wins ties).
 *
 * Exclusive targets are never chosen here; callers still drain ready ordinary
 * work before admitting an exclusive target alone.
 *
 * @since 1.0.0
 * @private
 */
export const selectOrdinaryIndex = (
  ready: ReadonlyArray<string>,
  exclusiveLabels: ReadonlySet<string>,
  priority: ReadonlyMap<string, number> | undefined,
  remainingChain: ReadonlyMap<string, number> | undefined
): number => {
  let bestIndex = ready.findIndex((label) => !exclusiveLabels.has(label))
  if (bestIndex < 0) return -1
  const activePriority = priority !== undefined && priority.size > 0 ? priority : undefined
  if (activePriority === undefined && remainingChain === undefined) return bestIndex
  const priorityOf = (label: string): number =>
    activePriority === undefined ? 0 : finitePriority(activePriority.get(label))
  const chainOf = (label: string): number =>
    remainingChain === undefined ? 0 : finiteDuration(remainingChain.get(label))
  let bestPriority = priorityOf(ready[bestIndex]!)
  let bestChain = chainOf(ready[bestIndex]!)
  for (let index = bestIndex + 1; index < ready.length; index += 1) {
    const label = ready[index]!
    if (exclusiveLabels.has(label)) continue
    const candidatePriority = priorityOf(label)
    if (candidatePriority < bestPriority) continue
    const candidateChain = chainOf(label)
    if (candidatePriority > bestPriority || candidateChain > bestChain) {
      bestIndex = index
      bestPriority = candidatePriority
      bestChain = candidateChain
    }
  }
  return bestIndex
}
