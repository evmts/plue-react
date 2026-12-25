/**
 * The best improvement on the current stack: evidence behind the existing `Ci` service.
 *
 * The kernel, its Lean proofs and its driver stay exactly as they are. A run still asks for every required check on its
 * tree. This decides, from the ledger, which of them are already answered and which bytes still have to be looked at.
 */

import type { Key, Ledger, View } from "./evidence.ts"

export interface Answered {
  /** Verdicts the kernel can be told now. */
  readonly finished: ReadonlyArray<{ readonly check: number; readonly verdict: "pass" | "fail" }>
  /** Keys to execute, in the order of `open`. `onTip` asks for the check on the run's base instead of its tree. */
  readonly wants: ReadonlyArray<{ readonly check: number; readonly key: Key; readonly onTip: boolean }>
  /** Checks that fail with and without the run's changes. The kernel has no word for this, so it hears nothing. */
  readonly withheld: ReadonlyArray<number>
}

/** What is known, and what is wanted, for the open checks of one run built on `base`. */
export const answers = (
  ledger: Pick<Ledger, "verdict">,
  base: View,
  tree: View,
  open: ReadonlyArray<number>
): Answered => {
  const finished: Array<{ readonly check: number; readonly verdict: "pass" | "fail" }> = []
  const wants: Array<{ readonly check: number; readonly key: Key; readonly onTip: boolean }> = []
  const withheld: Array<number> = []
  for (const check of open) {
    const key = tree.get(check)
    const before = base.get(check)
    if (key === undefined) {
      finished.push({ check, verdict: "fail" })
      continue
    }
    const verdict = ledger.verdict(key)
    if (key === before || verdict === "pass") finished.push({ check, verdict: "pass" })
    else if (verdict !== "fail") wants.push({ check, key, onTip: false })
    else {
      const without = before === undefined ? "pass" : ledger.verdict(before)
      if (without === "pass") finished.push({ check, verdict: "fail" })
      else if (without === "fail") withheld.push(check)
      else wants.push({ check, key: before!, onTip: true })
    }
  }
  return { finished, wants, withheld }
}
