/** The observer reads only settled hosted runs, newest first. Keep red
 * and green timing populations separate. A fast failure isn't a speedup. */
export interface Sample {
  readonly failed: boolean
  readonly seconds: number
}

export const sampleSize = 10
/** Reject mixed recent outcomes and failed baselines before reading engine timestamps.
 * @throws {never}
 */
export const comparable = (samples: ReadonlyArray<Pick<Sample, "failed">>) =>
  samples.length === sampleSize && samples.every((s, i) => i < 3 ? s.failed === samples[0]!.failed : !s.failed)

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

/** At least two independent slow runs in the latest three, against seven
 * clean, comparable runs, with an absolute floor to ignore timer noise.
 * @throws {never}
 */
export function trend(samples: ReadonlyArray<Sample>) {
  if (!comparable(samples) || samples.some(s => !Number.isSafeInteger(s.seconds) || s.seconds < 0)) {
    return undefined
  }
  const recent = samples.slice(0, 3)
  const prior = samples.slice(3)
  const failures = recent.filter(s => s.failed).length
  const baseline = median(prior.map(s => s.seconds))
  const current = median(recent.map(s => s.seconds))
  if (failures === 3) return { signal: "failures" as const, baseline, current, failures }
  if (failures || current < baseline + 30 || current * 2 < baseline * 3) return undefined
  return { signal: "slowdown" as const, baseline, current, failures }
}

export type Trend = NonNullable<ReturnType<typeof trend>>

/** A closed catalog of changes that an operator can measure. Never turn
 * arbitrary model output into a patch or a command. */
export const experiments = {
  split: {
    change: "Measure two independent shards on identical runners. Retain both as required checks.",
    commands: ["smthrs ci //... --shard 0/2 --ui plain", "smthrs ci //... --shard 1/2 --ui plain"],
  },
  setup: {
    change: "For pnpm projects, separate fetching from frozen installation. Reuse the package store keyed by the lockfile.",
    commands: ["pnpm fetch --frozen-lockfile", "pnpm install --offline --frozen-lockfile"],
  },
  reproduce: {
    change: "Compare the first failing target with a cold verification on the same revision before tuning.",
    commands: ["smithers-ci reproduce", "smithers-ci check --no-cache --json"],
  },
  measure: {
    change: "Compare cold and warm checks in an isolated workspace. Inspect the slowest checks and their dependencies.",
    commands: ["smithers-ci check --no-cache --json", "smithers-ci check --json", "smithers-ci check --json"],
  },
} as const
