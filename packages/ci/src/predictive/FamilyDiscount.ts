/**
 * Greedy scheduling priorities for related predictive CI checks.
 *
 * @since 1.0.0
 */

import type { HistoryIndex } from "./Features.ts"
import { compareText } from "./Rules.ts"
import { matrixFamilyOf } from "./Signals.ts"

interface RankedTarget {
  readonly candidate: { readonly target: string }
  readonly mandatory: boolean
  readonly schedulingDensity: number
  dagDensity: number
}

/**
 * Discount redundant matrix and co-failing checks before DAG promotion.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const discountFamilies = (evaluated: ReadonlyArray<RankedTarget>, history: HistoryIndex): void => {
  if (evaluated.every((item) => item.mandatory)) return
  const baseFamilies = evaluated.map((item) => matrixFamilyOf(item.candidate.target))
  const numericPrefixCounts = new Map<string, number>()
  for (const fam of baseFamilies) {
    const stripped = fam.replace(/-\d+$/, "")
    if (stripped !== fam) {
      numericPrefixCounts.set(stripped, (numericPrefixCounts.get(stripped) ?? 0) + 1)
    }
  }
  type Family = { picked: number; members: Array<number> }
  const groups = new Map<string, Family>()
  const optional: Array<number> = []
  const families = baseFamilies.map((fam, idx) => {
    const stripped = fam.replace(/-\d+$/, "")
    const key = stripped !== fam && numericPrefixCounts.get(stripped)! >= 2 ? stripped : fam
    let group = groups.get(key)
    if (group === undefined) {
      group = { picked: 0, members: [] }
      groups.set(key, group)
    }
    if (!evaluated[idx]!.mandatory) {
      optional.push(idx)
      group.members.push(idx)
    }
    return group
  })

  const maxCoFailAlpha = new Float64Array(evaluated.length)
  const picked = new Uint8Array(evaluated.length)
  const pick = (indices: ReadonlyArray<number>): number => {
    let bestIdx = -1
    let bestScore = -1
    for (const idx of indices) {
      if (picked[idx] === 1) continue
      const famRank = families[idx]!.picked + 1
      const score = (evaluated[idx]!.schedulingDensity / famRank) * (1 - maxCoFailAlpha[idx]!)
      if (
        bestIdx === -1 ||
        score > bestScore ||
        (score === bestScore &&
          compareText(evaluated[idx]!.candidate.target, evaluated[bestIdx]!.candidate.target) < 0)
      ) {
        bestIdx = idx
        bestScore = score
      }
    }
    picked[bestIdx] = 1
    evaluated[bestIdx]!.dagDensity = bestScore
    families[bestIdx]!.picked++
    return bestIdx
  }

  const globalPicks = Math.min(optional.length, 64)
  for (let step = 0; step < globalPicks; step++) {
    const bestIdx = pick(optional)
    const pickedTarget = evaluated[bestIdx]!.candidate.target
    for (const otherIdx of optional) {
      if (picked[otherIdx] === 1 || families[otherIdx] === families[bestIdx]) continue
      const alpha = history.coFailureDiscount(pickedTarget, evaluated[otherIdx]!.candidate.target)
      if (alpha > maxCoFailAlpha[otherIdx]!) maxCoFailAlpha[otherIdx] = alpha
    }
  }

  // Co-failure discounts are frozen after pick 64. Only a sibling can now
  // change a remaining score, and the final sort uses scores, not pick order.
  for (const group of groups.values()) {
    while (group.picked < group.members.length) pick(group.members)
  }
}
