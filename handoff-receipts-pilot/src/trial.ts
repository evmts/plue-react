/** The counterbalanced test: who sees what, the answer key, and the go/kill rule. */
import type { Agent, Spec } from "../fixtures/specs.ts"

export type Arm = "log" | "receipts"
export const volunteers = [1, 2, 3, 4, 5, 6] as const
export const fields = ["who", "where", "saved"] as const
export type Field = typeof fields[number]
export type Answer = Readonly<Record<Field, string>>

export interface Trial {
  readonly volunteer: number
  readonly position: number
  readonly trace: string
  readonly arm: Arm
}

/**
 * Six volunteers, twelve traces, each trace once per volunteer (a second look
 * would leak the answer). Arms alternate, so practice affects both equally:
 * per volunteer 6 + 6, per trace 3 + 3, per position 3 + 3.
 */
export const schedule = (traces: ReadonlyArray<string>): ReadonlyArray<Trial> =>
  volunteers.flatMap((volunteer) =>
    traces.map((_, position) => ({
      volunteer,
      position,
      trace: traces[(position + 2 * (volunteer - 1)) % traces.length]!,
      arm: (position + volunteer) % 2 === 0 ? "log" as const : "receipts" as const
    }))
  )

const nothing = "Nothing confirmed saved"
const path = (agent: Agent, file: string) => `${agent.folder}/${file}`
const savedBy = (agent: Agent) => [
  ...new Set(agent.work.filter((bundle) => bundle.saved).flatMap((bundle) => bundle.files.map((file) => path(agent, file))))
]
const label = (paths: ReadonlyArray<string>) => paths.length === 0 ? nothing : [...paths].sort().join(" and ")

export const answer = (spec: Spec): Answer => {
  const agent = spec.agents[spec.target - 1]!
  return { who: agent.name, where: agent.folder, saved: label(savedBy(agent)) }
}

/** The same options, in the same order, in both arms. */
export const options = (spec: Spec): Readonly<Record<Field, ReadonlyArray<string>>> => {
  const agent = spec.agents[spec.target - 1]!
  const every = [...new Set(agent.work.flatMap((bundle) => bundle.files.map((file) => path(agent, file))))]
  const saved = [
    label(savedBy(agent)), label(every), nothing, ...spec.agents.map((other) => label(savedBy(other))), ...every
  ]
  return {
    who: spec.agents.map((other) => other.name).sort(),
    where: spec.agents.map((other) => other.folder).sort(),
    saved: [...new Set(saved)].slice(0, 5).sort()
  }
}

export interface Result extends Trial {
  readonly answer: Answer
  readonly ms: number
}
export interface Score {
  readonly verdict: "GO" | "KILL" | "INCOMPLETE"
  readonly problems: ReadonlyArray<string>
  readonly log: ArmScore
  readonly receipts: ArmScore
}
export interface ArmScore {
  readonly trials: number
  readonly correct: number
  readonly medianMs: number | undefined
}

export const median = (values: ReadonlyArray<number>): number | undefined => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2
}

const keyOf = (trial: Trial) => [trial.volunteer, trial.position, trial.trace, trial.arm].join("/")

/**
 * Scores against the key, never against a score the page reports. No verdict
 * without all 72 scheduled trials: a partial test is INCOMPLETE, not a result.
 */
export const score = (specs: ReadonlyArray<Spec>, results: ReadonlyArray<Result>): Score => {
  const planned = new Set(schedule(specs.map((spec) => spec.id)).map(keyOf))
  const keys = new Map(specs.map((spec) => [spec.id, answer(spec)]))
  const problems: Array<string> = []
  const accepted = new Map<string, Result>()
  for (const result of results) {
    const key = keyOf(result)
    if (!planned.has(key)) problems.push(`not in the schedule: ${key}`)
    else if (accepted.has(key)) problems.push(`answered twice: ${key}`)
    else if (!Number.isFinite(result.ms) || result.ms <= 0) problems.push(`no valid time: ${key}`)
    else accepted.set(key, result)
  }
  for (const key of planned) if (!accepted.has(key)) problems.push(`missing: ${key}`)
  const of = (arm: Arm): ArmScore => {
    const rows = [...accepted.values()].filter((result) => result.arm === arm)
    return {
      trials: rows.length,
      correct: rows.filter((row) => fields.every((field) => row.answer?.[field] === keys.get(row.trace)![field])).length,
      medianMs: median(rows.map((row) => row.ms))
    }
  }
  const log = of("log")
  const receipts = of("receipts")
  if (problems.length > 0) return { verdict: "INCOMPLETE", problems, log, receipts }
  // Whole numbers, so 90% and 20 points are exact. Both arms hold the same number of trials here.
  const go = receipts.correct * 10 >= receipts.trials * 9 &&
    (receipts.correct - log.correct) * 5 >= receipts.trials &&
    receipts.medianMs! <= log.medianMs!
  return { verdict: go ? "GO" : "KILL", problems, log, receipts }
}
