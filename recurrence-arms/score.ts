/** Scoring and the go/kill rule, shared by scripted and recorded live runs. */
import { type Arm, arms } from "./arms.ts"
import { cases, failures } from "./cases.ts"

export const repeats = 3
export interface Run {
  readonly case: string
  readonly arm: Arm
  readonly repeat: number
  readonly pass: boolean
  /** The model that served the run, or "scripted". */
  readonly model: string
}
export interface ArmScore {
  readonly failuresPassed: number
  readonly gain: number
  readonly controlsPassed: number
  readonly controlsLost: number
}
export type Verdict = "GO" | "KILL" | "NEITHER"

/** Refuses anything but the complete, single-model grid: a fallback or a gap is not a result. */
export const check = (runs: ReadonlyArray<Run>): void => {
  const wanted = new Set(
    cases.flatMap((c) => arms.flatMap((arm) => Array.from({ length: repeats }, (_, r) => `${c.id}|${arm}|${r}`)))
  )
  for (const run of runs) {
    if (typeof run.pass !== "boolean") throw new Error("pass must be true or false")
    if (typeof run.model !== "string" || run.model === "") throw new Error("every run must name its model")
    const key = `${run.case}|${run.arm}|${run.repeat}`
    if (!wanted.delete(key)) throw new Error(`unknown or repeated run: ${key}`)
  }
  if (wanted.size > 0) throw new Error(`${wanted.size} runs missing`)
  if (new Set(runs.map((run) => run.model)).size !== 1) throw new Error("runs used more than one model")
}

/** A case passes when most of its repeats pass. A control is lost only if it passes with no change. */
export const score = (runs: ReadonlyArray<Run>) => {
  check(runs)
  const wins = new Map<string, number>()
  for (const run of runs) if (run.pass) wins.set(`${run.case}|${run.arm}`, (wins.get(`${run.case}|${run.arm}`) ?? 0) + 1)
  const passes = (id: string, arm: Arm) => (wins.get(`${id}|${arm}`) ?? 0) * 2 > repeats
  const bad = new Set(failures.map((c) => c.id))
  const count = (arm: Arm) => failures.filter((c) => passes(c.id, arm)).length
  const base = count("no_change")
  const good = cases.filter((c) => !bad.has(c.id))
  const byArm = Object.fromEntries(arms.map((arm) => [arm, {
    failuresPassed: count(arm),
    gain: count(arm) - base,
    controlsPassed: good.filter((c) => passes(c.id, arm)).length,
    controlsLost: good.filter((c) => passes(c.id, "no_change") && !passes(c.id, arm)).length
  }])) as Record<Arm, ArmScore>
  const others = arms.filter((arm) => arm !== "no_change").map((arm) => byArm[arm])
  const gaining = others.filter((s) => s.gain >= 3)
  const verdict: Verdict = others.some((s) => s.gain >= 5 && s.controlsLost <= 1)
    ? "GO"
    : gaining.every((s) => s.controlsLost >= 2)
    ? "KILL"
    : "NEITHER"
  return { byArm, verdict }
}
