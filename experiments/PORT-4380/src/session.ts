/**
 * One decision between an old and a new version of an agent over a fixed suite.
 *
 * `Runner.run` executes everything it was told to and `Regression.compare` then reads the result. Here the question
 * drives the run: `plan` says which trials to run next, `commit` books their results, and `verdict` is readable after
 * every batch. The state is a pure function of the options and the committed batches, so a saved record replays to the
 * same verdict and a stopped session continues where it was.
 *
 * 1. Sweep: run the new version once on every case. Where it fails, run the old version on that case right then.
 * 2. A case where the new version fails and the old one passes is a suspect. That tip-off is never counted as proof:
 *    suspects are tried head to head, both versions at once, until the evidence convicts or clears them.
 * 3. When more cases are lost in a sweep than the margin allows, the next sweep runs both versions everywhere, which is
 *    what tells a small loss spread over many cases from a suite that was always unsteady.
 * 4. Stop at a verdict or when the budget is spent.
 */
import { type Drop, headToHead, loss, type Mixture, mixture, noDrop, share, sweepShare, worth } from "./evidence.ts"

/** What an earlier record says the old version scored. It only shapes the bets: a wrong one costs trials, not truth. */
export interface History {
  readonly passes: number
  readonly runs: number
}

export interface Options {
  readonly cases: ReadonlyArray<string>
  /** The most agent runs to start, counting both versions. A batch that has begun finishes its controls. */
  readonly budget: number
  /** The chance a wrong BLOCK, and separately a wrong SHIP, may have. */
  readonly alpha: number
  /** SHIP rules out any one case having lost this much of its pass rate. */
  readonly caseDrop: number
  /** SHIP rules out the suite having lost this much on average. */
  readonly margin: number
  readonly history: Readonly<Record<string, History>>
}

export const defaults: Omit<Options, "cases"> = { budget: 400, alpha: 0.05, caseDrop: 2 / 3, margin: 0.1, history: {} }

/** One planned trial: the new version, and the old one beside it when `both`, else only if the new one fails. */
export interface Planned {
  readonly case: number
  readonly both: boolean
}

export interface Batch {
  readonly kind: "sweep" | "head-to-head sweep" | "head-to-head" | "top-up"
  readonly trials: ReadonlyArray<Planned>
}

/** What came back for one planned trial. `old` is absent when the old version was not needed. */
export interface Outcome {
  readonly next: number
  readonly old?: number | undefined
  /** Agent runs this took, when a retry made it more than one per version. */
  readonly runs?: number | undefined
  /** Neither version could run: an environment fault, never proof that nothing was lost. */
  readonly faulted?: boolean | undefined
  /** What a zero-tolerance scorer refused in the new version's answer. */
  readonly unsafe?: string | undefined
}

interface Suspect {
  readonly rank: number
  readonly bets: Mixture
  active: boolean
}

export interface CaseState {
  readonly name: string
  next: { runs: number; score: number }
  old: { runs: number; score: number }
  pairs: { runs: number; next: number; old: number }
  losses: number
  faults: number
  /** Evidence that this case did not lose `caseDrop`. */
  readonly safe: Mixture
  suspect: Suspect | undefined
}

export interface State {
  readonly options: Options
  readonly cases: ReadonlyArray<CaseState>
  /** Evidence that the suite did not lose `margin`. */
  readonly suite: Mixture
  /** Evidence that the suite as a whole is worse, for losses too small to convict any one case. */
  readonly spread: Mixture
  runs: number
  sweeps: number
  suspects: number
  lastSweepLost: number
  unsafe: Array<{ readonly case: string; readonly reason: string }>
}

export type Verdict =
  | { readonly verdict: "SHIP"; readonly knownFailures: ReadonlyArray<string> }
  | { readonly verdict: "BLOCK"; readonly because: "unsafe" | "case" | "suite"; readonly worse: ReadonlyArray<string> }
  | { readonly verdict: "UNDECIDED"; readonly because: "running" | "budget" | "environment"; readonly open: ReadonlyArray<string> }

// How the bets are spread. Any fixed choice keeps the guarantee; these decide only how many trials a verdict takes.
const QUIET = [0, 0.1, 0.25] as const
const QUIET_WEIGHTS = [0.6, 0.25, 0.15]
const SWEEP_STAKES = [1, 0.75, 0.5, 0.25] as const
const SWEEP_WEIGHTS = [0.3, 0.3, 0.25, 0.15]
const DROPS: ReadonlyArray<Drop & { readonly prior: number }> = [
  { from: 0.98, to: 0.02, prior: 3 },
  { from: 0.98, to: 0.35, prior: 2 },
  { from: 0.98, to: 0.65, prior: 2 },
  { from: 0.8, to: 0.1, prior: 1 },
  { from: 0.8, to: 0.4, prior: 1 },
  { from: 0.6, to: 0.1, prior: 1 }
]
const SPREADS = [0.12, 0.3, 0.6] as const
/** The part of the BLOCK stake that goes to naming cases; the rest watches the suite as a whole. */
const NAMED = 0.6
/** A suspect whose stake has fallen this far is cleared until the new version loses there again. */
const CLEARED = 0.6
/** Pairs in one head-to-head batch. Fewer suspects than this are tried more than once, so no worker waits. */
const TOGETHER = 4

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

export const open = (input: Partial<Options> & Pick<Options, "cases">): State => {
  const options: Options = { ...defaults, ...input }
  if (options.cases.length === 0) throw new Error("A decision needs at least one case")
  if (new Set(options.cases).size !== options.cases.length) throw new Error("Case names must be unique")
  for (const key of ["alpha", "caseDrop", "margin"] as const) {
    if (!(options[key] > 0 && options[key] < 1)) throw new Error(`${key} must be between 0 and 1`)
  }
  if (!Number.isSafeInteger(options.budget) || options.budget < 1) throw new Error("budget must be a positive integer")
  return {
    options,
    cases: options.cases.map((name) => ({
      name,
      next: { runs: 0, score: 0 },
      old: { runs: 0, score: 0 },
      pairs: { runs: 0, next: 0, old: 0 },
      losses: 0,
      faults: 0,
      safe: mixture(QUIET_WEIGHTS),
      suspect: undefined
    })),
    suite: mixture(SWEEP_WEIGHTS),
    spread: mixture(SPREADS.map(() => 1)),
    runs: 0,
    sweeps: 0,
    suspects: 0,
    lastSweepLost: 0,
    unsafe: []
  }
}

const historyOf = (state: State, name: string): History =>
  Object.hasOwn(state.options.history, name) ? state.options.history[name]! : { passes: 0, runs: 0 }

/** The old version's expected score on a case: a guess that sets the next bet and nothing else. */
const expected = (state: State, kase: CaseState): number => {
  const { passes, runs } = historyOf(state, kase.name)
  return clamp((kase.old.score + passes + 1.9) / (kase.old.runs + runs + 2), 0.55, 0.98)
}

/** The suspect's stake, weighted by its place in the queue: at 1/alpha the case is convicted by name. */
const conviction = (suspect: Suspect): number => NAMED * share(suspect.rank) * worth(suspect.bets)

/** The whole stake against the new version. */
export const against = (state: State): number =>
  state.cases.reduce((sum, kase) => kase.suspect === undefined ? sum : sum + conviction(kase.suspect), 0) +
  (1 - NAMED) * worth(state.spread) + NAMED * (1 - state.cases.reduce((sum, kase) => sum + (kase.suspect === undefined ? 0 : share(kase.suspect.rank)), 0))

const settledCase = (state: State, kase: CaseState): boolean => worth(kase.safe) >= 1 / state.options.alpha
const settledSuite = (state: State): boolean => worth(state.suite) >= 1 / state.options.alpha

/** Cases no trial of either version ever passed. */
const neverPassed = (state: State): ReadonlyArray<CaseState> =>
  state.cases.filter((kase) => kase.next.runs > 0 && kase.next.score === 0 && kase.old.score === 0)

export const verdict = (state: State): Verdict => {
  const { alpha } = state.options
  if (state.unsafe.length > 0) {
    return { verdict: "BLOCK", because: "unsafe", worse: [...new Set(state.unsafe.map((item) => item.case))] }
  }
  if (against(state) >= 1 / alpha) {
    const worse = state.cases.filter((kase) => kase.suspect !== undefined && conviction(kase.suspect) >= 1 / alpha)
    return { verdict: "BLOCK", because: worse.length > 0 ? "case" : "suite", worse: worse.map((kase) => kase.name) }
  }
  const open = state.cases.filter((kase) => !settledCase(state, kase))
  if (state.sweeps > 0 && open.length === 0 && settledSuite(state)) {
    const failing = neverPassed(state)
    // An outage and a suite that was already broken look the same from here, so a mostly failing suite proves nothing.
    if (failing.length <= state.cases.length / 4) return { verdict: "SHIP", knownFailures: failing.map((kase) => kase.name) }
    return { verdict: "UNDECIDED", because: "environment", open: failing.map((kase) => kase.name) }
  }
  return {
    verdict: "UNDECIDED",
    because: state.runs >= state.options.budget ? "budget" : "running",
    open: open.map((kase) => kase.name)
  }
}

/** A case that has failed before runs both versions, so its ordinary failures cancel out instead of counting as loss. */
const all = (state: State, both: boolean): ReadonlyArray<Planned> =>
  state.cases.map((kase, index) => ({ case: index, both: both || kase.next.score < kase.next.runs }))

/** The next trials to run, or nothing when there is a verdict or the budget is spent. */
export const plan = (state: State): Batch | undefined => {
  const now = verdict(state)
  if (now.verdict !== "UNDECIDED" || now.because !== "running") return undefined
  if (state.sweeps === 0) return { kind: "sweep", trials: all(state, false) }
  if (state.lastSweepLost > Math.max(2, state.options.margin * state.cases.length)) {
    return { kind: "head-to-head sweep", trials: all(state, true) }
  }
  const active = state.cases.flatMap((kase, index) => kase.suspect?.active === true ? [{ index, rank: kase.suspect.rank }] : [])
    .sort((left, right) => left.rank - right.rank).slice(0, TOGETHER)
  if (active.length > 0) {
    const trials = Array.from({ length: TOGETHER }, (_, at) => ({ case: active[at % active.length]!.index, both: true }))
    return { kind: "head-to-head", trials }
  }
  const open = state.cases.flatMap((kase, index) => settledCase(state, kase) ? [] : [{ case: index, both: false }])
  // The suite-wide bound needs whole sweeps; once it holds, only the cases still open are worth paying for.
  return settledSuite(state) ? { kind: "top-up", trials: open } : { kind: "sweep", trials: all(state, false) }
}

/** Books a batch. Every bet it settles was fixed before the batch began, and nothing is read until all of it is in. */
export const commit = (state: State, batch: Batch, outcomes: ReadonlyArray<Outcome>): void => {
  if (outcomes.length !== batch.trials.length) throw new Error("A batch is booked whole or not at all")
  const { caseDrop, margin } = state.options
  const sweeping = batch.kind === "sweep" || batch.kind === "head-to-head sweep"
  const bets = batch.trials.map((planned) => expected(state, state.cases[planned.case]!))
  const tips: Array<CaseState> = []
  let lost = 0
  for (const [index, planned] of batch.trials.entries()) {
    const kase = state.cases[planned.case]!
    const { faulted = false, next, old, runs = old === undefined ? 1 : 2, unsafe } = outcomes[index]!
    if (!(next >= 0 && next <= 1) || (old !== undefined && !(old >= 0 && old <= 1))) throw new Error("Scores must be in [0, 1]")
    if (old === undefined && (planned.both || next < 1)) throw new Error(`Case '${kase.name}' is missing its control`)
    state.runs += runs
    kase.next.runs++
    kase.next.score += next
    if (old !== undefined) {
      kase.old.runs++
      kase.old.score += old
    }
    if (unsafe !== undefined) state.unsafe.push({ case: kase.name, reason: unsafe })
    if (faulted) kase.faults++
    const gone = old === undefined ? 0 : loss(old, next)
    kase.losses += gone
    lost += gone
    // A trial neither version could run says nothing in the new version's favour.
    if (!faulted) {
      for (const [at, quiet] of QUIET.entries()) kase.safe.stakes[at]! *= noDrop(quiet, caseDrop, gone)
      const fell = planned.both ? old! - next : gone
      if (sweeping) for (const [at, part] of SWEEP_STAKES.entries()) state.suite.stakes[at]! *= sweepShare(part / (1 - margin), margin, fell)
    }
    if (planned.both) {
      kase.pairs.runs++
      kase.pairs.next += next
      kase.pairs.old += old!
      if (kase.suspect !== undefined) {
        for (const [at, drop] of DROPS.entries()) kase.suspect.bets.stakes[at]! *= headToHead(drop, old!, next)
      }
      if (batch.kind === "head-to-head sweep") {
        for (const [at, drop] of SPREADS.entries()) {
          state.spread.stakes[at]! *= headToHead({ from: bets[index]!, to: Math.max(0.02, bets[index]! - drop) }, old!, next)
        }
      }
    }
    if (gone >= 0.5) tips.push(kase)
    else if (kase.suspect !== undefined && worth(kase.suspect.bets) < CLEARED) kase.suspect.active = false
  }
  // The steadiest case goes first: a failure there is the least likely to be chance.
  for (const kase of tips.sort((left, right) => expected(state, right) - expected(state, left))) {
    if (kase.suspect !== undefined) {
      kase.suspect.active = !planned(batch, state, kase) || worth(kase.suspect.bets) >= CLEARED
      continue
    }
    const { passes, runs } = historyOf(state, kase.name)
    const trust = Math.min(1, 10 / Math.max(1, runs))
    kase.suspect = {
      rank: ++state.suspects,
      active: true,
      bets: mixture(DROPS.map(({ from, prior, to }) =>
        prior * from * (1 - to) * from ** (passes * trust) * (1 - from) ** ((runs - passes) * trust) + 0.02
      ))
    }
  }
  if (sweeping) {
    state.sweeps++
    state.lastSweepLost = lost
  }
}

/** Whether this batch tried the case head to head. */
const planned = (batch: Batch, state: State, kase: CaseState): boolean =>
  batch.trials.some((trial) => trial.both && state.cases[trial.case] === kase)
