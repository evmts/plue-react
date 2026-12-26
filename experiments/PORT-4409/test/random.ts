/** Small random workloads for the property tests: few checks, much contention, every kind of trouble. */

import type { Change, Foreign, Workload } from "../sim/world.ts"
import { chance } from "../sim/world.ts"

export const randomWorkload = (seed: number, flake = 0): Workload => {
  let calls = 0
  const draw = (): number => chance(seed, `draw ${calls++}`)
  const below = (limit: number): number => Math.floor(draw() * limit)
  const checks = Array.from({ length: 1 + below(6) }, () => 10 + below(600))
  const some = (density: number): ReadonlyArray<number> => checks.flatMap((_, check) => draw() < density ? [check] : [])
  const density = 0.15 + draw() * 0.85
  const count = 1 + below(14)
  const gap = below(3) * 200
  const changes: Array<Change> = []
  let at = 0
  for (let id = 1; id <= count; id++) {
    at += below(gap + 1)
    const reads = some(density)
    const breaks = reads.length > 0 && draw() < 0.25 ? reads[below(reads.length)] : undefined
    const rival = changes.filter((other) => other.reads.some((check) => reads.includes(check)))[0]
    const clash = breaks === undefined && rival !== undefined && draw() < 0.25
      ? { with: rival.id, check: rival.reads.find((check) => reads.includes(check))! }
      : undefined
    changes.push({ id, proposed: Math.max(0, at - below(500)), at, reads, breaks, clash })
  }
  const foreign: Array<Foreign> = []
  if (draw() < 0.4) {
    const reads = some(0.6)
    if (reads.length > 0) {
      const when = below(at + 600)
      const breaks = reads[below(reads.length)]
      foreign.push({ id: 900_000, at: when, reads, breaks, repairs: undefined })
      foreign.push({ id: 900_001, at: when + 1 + below(3000), reads, breaks: undefined, repairs: 900_000 })
    }
  }
  return {
    name: `random ${seed}`,
    seed,
    checks,
    changes,
    foreign,
    flake,
    machines: 1 + below(12),
    setup: below(2) * 15,
    fixSeconds: 300,
    fixRate: 0.7,
    maxAttempts: 2
  }
}
