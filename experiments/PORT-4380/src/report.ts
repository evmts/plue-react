import type { Decision } from "./decide.ts"
import { type CaseState } from "./session.ts"

const percent = (value: number): string => `${Math.round(value * 100)}%`
const passes = ({ runs, score }: { readonly runs: number; readonly score: number }): string => `${Number(score.toFixed(1))}/${runs}`
const row = (kase: CaseState): string =>
  kase.pairs.runs > 0
    ? `  ${kase.name}: side by side the new version passed ${passes({ runs: kase.pairs.runs, score: kase.pairs.next })}, the old one ${passes({ runs: kase.pairs.runs, score: kase.pairs.old })}`
    : `  ${kase.name}: the new version passed ${passes(kase.next)}, the old one ${passes(kase.old)}`

/** The exit code `smthrs eval compare` already uses: 0 pass, 1 red, 5 undecided. */
export const exitCode = ({ verdict }: Decision): 0 | 1 | 5 => verdict.verdict === "SHIP" ? 0 : verdict.verdict === "BLOCK" ? 1 : 5

export const report = ({ state, verdict }: Decision): string => {
  const { alpha, caseDrop, margin } = state.options
  const named = (names: ReadonlyArray<string>) => state.cases.filter((kase) => names.includes(kase.name)).map(row)
  const cost = `${state.runs} agent runs: ${state.cases.reduce((sum, kase) => sum + kase.next.runs, 0)} new, ${state.cases.reduce((sum, kase) => sum + kase.old.runs, 0)} old.`
  if (verdict.verdict === "SHIP") {
    return [
      `SHIP. No case lost ${percent(caseDrop)} of its pass rate and the suite did not lose ${percent(margin)} on average (each at ${percent(1 - alpha)} confidence).`,
      "A smaller loss is not ruled out.",
      ...(verdict.knownFailures.length === 0 ? [] : ["Neither version ever passed:", ...named(verdict.knownFailures)]),
      cost
    ].join("\n")
  }
  if (verdict.verdict === "BLOCK") {
    return [
      verdict.because === "unsafe"
        ? "BLOCK. The new version gave an answer that is never acceptable."
        : verdict.because === "case"
        ? `BLOCK. The new version is worse here (${percent(1 - alpha)} confidence):`
        : `BLOCK. The new version is worse overall (${percent(1 - alpha)} confidence), but no single case is proven.`,
      ...(verdict.because === "unsafe" ? state.unsafe.map((item) => `  ${item.case}: ${item.reason}`) : named(verdict.worse)),
      cost
    ].join("\n")
  }
  return [
    verdict.because === "environment"
      ? "UNDECIDED. Too many cases failed for both versions: check the environment, then use a new ledger."
      : `UNDECIDED after ${state.runs} agent runs. Raise the budget to continue from here; nothing is thrown away.`,
    ...(verdict.open.length === 0
      ? [`No single case lost ${percent(caseDrop)}, but the suite may have lost ${percent(margin)} on average.`]
      : ["Still open:", ...named(verdict.open.slice(0, 10)), ...(verdict.open.length > 10 ? [`  and ${verdict.open.length - 10} more`] : [])]),
    cost
  ].join("\n")
}
