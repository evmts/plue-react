/** The workloads: the representative one, drawn from the Smithers repository's own record, and the adverse ones. */

import { readFileSync } from "node:fs"
import type { Change, Foreign, Workload } from "./world.ts"
import { chance } from "./world.ts"

interface Recorded {
  /** For each project, the projects it depends on. */
  readonly projects: ReadonlyArray<ReadonlyArray<number>>
  /** For each check, its project and its seconds. */
  readonly checks: ReadonlyArray<readonly [project: number, seconds: number]>
  /** For each change, the projects it touches, or every check. */
  readonly changes: ReadonlyArray<ReadonlyArray<number> | "all">
}

const recorded: Recorded = JSON.parse(readFileSync(new URL("../data/smithers.json", import.meta.url), "utf8"))

/** For each project, itself and everything it depends on, followed to the end. */
const inputs = recorded.projects.map((_, project) => {
  const seen = new Set([project])
  for (const next of seen) for (const other of recorded.projects[next]!) seen.add(other)
  return seen
})

const every = recorded.checks.map((_, check) => check)

/** The checks that read a project any of these are. */
export const readers = (projects: ReadonlyArray<number> | "all"): ReadonlyArray<number> =>
  projects === "all"
    ? every
    : every.filter((check) => projects.some((project) => inputs[recorded.checks[check]![0]]!.has(project)))

export interface Options {
  readonly name: string
  readonly seed: number
  readonly changes?: number
  /** Changes handed in per hour, at random moments. */
  readonly perHour?: number
  /** The share of changes that really break one check. */
  readonly broken?: number
  /** The share of changes that clash with the change just before them. */
  readonly clashing?: number
  readonly flake?: number
  readonly machines?: number
  readonly setup?: number
  /** Hours a change is open for review before a person approves it. */
  readonly review?: number
  /** Which projects changes touch: as recorded, or every check always (nothing is independent of anything). */
  readonly footprint?: "recorded" | "everything"
  /** Commits past the queue that break a check, and the hours until someone repairs each. */
  readonly foreign?: { readonly count: number; readonly repairHours: number }
}

export const workload = (options: Options): Workload => {
  const {
    broken = 0.1,
    changes: count = 150,
    clashing = 0.02,
    flake = 0.001,
    footprint = "recorded",
    machines = 208,
    name,
    perHour = 8,
    review = 0,
    seed,
    setup = 20
  } = options
  const draw = (what: string): number => chance(seed, what)
  const pick = <A>(from: ReadonlyArray<A>, what: string): A => from[Math.floor(draw(what) * from.length)]!
  const changes: Array<Change> = []
  let at = 0
  for (let id = 1; id <= count; id++) {
    at += -Math.log(1 - draw(`gap ${id}`)) * (3600 / perHour)
    const reads = footprint === "everything" ? every : readers(pick(recorded.changes, `files ${id}`))
    const before = changes.at(-1)
    const shared = before === undefined || before.clash !== undefined || before.breaks !== undefined
      ? []
      : reads.filter((check) => before.reads.includes(check))
    const breaks = reads.length > 0 && draw(`broken ${id}`) < broken ? pick(reads, `check ${id}`) : undefined
    const clash = breaks === undefined && shared.length > 0 && draw(`clash ${id}`) < clashing
      ? { with: before!.id, check: pick(shared, `clash check ${id}`) }
      : undefined
    changes.push({ id, proposed: Math.max(0, at - review * 3600), at, reads, breaks, clash })
  }
  const foreign: Array<Foreign> = []
  const damage = options.foreign ?? { count: 0, repairHours: 0 }
  for (let index = 0; index < damage.count; index++) {
    const reads = readers(
      pick(recorded.changes.filter((files) => files !== "all" && files.length > 0), `past ${index}`)
    )
    const when = (at * (index + 0.5)) / damage.count
    const breaks = pick(reads, `past check ${index}`)
    foreign.push({ id: 900_000 + index * 2, at: when, reads, breaks, repairs: undefined })
    foreign.push({
      id: 900_001 + index * 2,
      at: when + damage.repairHours * 3600,
      reads,
      breaks: undefined,
      repairs: 900_000 + index * 2
    })
  }
  return {
    name,
    seed,
    checks: recorded.checks.map(([, seconds]) => seconds),
    changes,
    foreign,
    flake,
    machines,
    setup,
    fixSeconds: 900,
    fixRate: 0.8,
    maxAttempts: 2
  }
}

export const quantile = (numbers: ReadonlyArray<number>, at: number): number => {
  const sorted = [...numbers].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))] ?? Number.NaN
}
