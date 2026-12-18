/**
 * Scaling of policy evaluation and authority intersection with rule count,
 * plus a bounded-latency guard against backtracking-killer globs.
 *
 * - `Permission.evaluate` over 32, 128 and 512 rules. Every rule is matched
 *   once, so the cost per rule must stay flat as the ruleset grows; a
 *   quadratic regression shows up as a per-rule cost that climbs with size.
 *   Each size also checks the decision itself: last match wins, a configured
 *   deny vetoes a later grant, and an unmatched request falls back to `ask`.
 * - `CapabilitySet.intersect` of two N-pattern authorities, then `allows` and
 *   `within` on the result, with the same per-pattern flatness check and a
 *   correctness check that the intersection admits only what both sides do.
 * - The glob matcher backtracks over `*`, so `*a*a*a…*b` against `aaaa…` is its
 *   worst case. `maxMatchWork` bounds pattern length × resource length; the
 *   guard proves a worst case inside the budget finishes in bounded time and
 *   one past it is refused (`deny`) in constant time.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/CapabilityScaling.bench.ts`.
 */
import * as Option from "effect/Option"
import { describe, expect, test } from "vitest"
import { Capability, CapabilitySet, Permission } from "../src/index.ts"

const mustCap = (value: string) => Option.getOrThrow(Capability.parse(value))
const mustPat = (value: string) => Option.getOrThrow(Capability.parsePattern(value))

const sizes = [32, 128, 512] as const
const opts = { time: 150, warmupTime: 30 }

/**
 * A configured ruleset of `size` rules: package grants, a sprinkling of `ask`
 * rules, and one configured deny on `.env` files placed in the middle so a
 * later broad allow cannot lift it.
 */
const configuredRules = (size: number): ReadonlyArray<Permission.Rule> =>
  Array.from({ length: size }, (_, index) => {
    if (index === size - 2) {
      // A broad allow late in the configured ruleset: it supersedes earlier `ask` rules.
      return new Permission.Rule({ pattern: mustPat("fs:read:/workspace/**"), effect: "allow" })
    }
    if (index === size - 1) {
      // The configured deny is the last configured match, so it vetoes any later grant.
      return new Permission.Rule({ pattern: mustPat("fs:*:/workspace/**/.env*"), effect: "deny" })
    }
    return new Permission.Rule({
      pattern: mustPat(`fs:read:/workspace/packages/pkg-${index}/**/*.ts`),
      effect: index % 7 === 0 ? "ask" : "allow"
    })
  })

/**
 * A grant ruleset evaluated after the configured one. Its last rule grants the
 * whole workspace, which the configured `.env` deny must still veto.
 */
const grantRules = (size: number): ReadonlyArray<Permission.Rule> =>
  Array.from({ length: size }, (_, index) =>
    index === size - 1
      ? new Permission.Rule({ pattern: mustPat("fs:*:/workspace/**"), effect: "allow" })
      : new Permission.Rule({
        pattern: mustPat(`net:get:api-${index}.example.com/**`),
        effect: index % 5 === 0 ? "ask" : "allow"
      }))

const hitCapability = mustCap("fs:read:/workspace/packages/pkg-3/src/deep/Module.ts")
const envCapability = mustCap("fs:read:/workspace/packages/pkg-3/.env.local")
const netCapability = (size: number) => mustCap(`net:get:api-${size - 2}.example.com/v1/items`)
const unmatched = mustCap("proc:spawn:cargo")

interface Measured {
  readonly size: number
  readonly meanUs: number
  readonly p50Us: number
  readonly p99Us: number
  /** From the median, which a loaded host disturbs far less than the mean. */
  readonly perUnitNs: number
}

const report = (label: string, rows: ReadonlyArray<Measured>) => {
  console.log(
    `\n${label}\n` +
      rows.map((row) =>
        `  n=${String(row.size).padStart(4)}  mean=${row.meanUs.toFixed(2)}µs  p50=${row.p50Us.toFixed(2)}µs  p99=${
          row.p99Us.toFixed(2)
        }µs  per-unit=${row.perUnitNs.toFixed(1)}ns`
      ).join("\n")
  )
}

/**
 * Asserts the cost per unit at the largest size is within `factor` of the
 * smallest: linear work keeps it near 1, quadratic work grows it by 16×
 * between 32 and 512.
 */
const expectFlatPerUnit = (rows: ReadonlyArray<Measured>, factor: number) => {
  const first = rows[0]!
  const last = rows.at(-1)!
  expect(last.perUnitNs / first.perUnitNs).toBeLessThan(factor)
}

describe("@smthrs/capability scaling", () => {
  test("Permission.evaluate scales linearly in rules (32, 128, 512)", async ({ bench }) => {
    const rows: Array<Measured> = []
    for (const size of sizes) {
      const rulesets = [configuredRules(size), grantRules(size)] as const
      const net = netCapability(size)
      // Correctness at every size before timing it.
      expect(Permission.evaluate(rulesets, hitCapability)).toBe("allow")
      expect(Permission.evaluate(rulesets, envCapability)).toBe("deny")
      expect(Permission.evaluate(rulesets, net)).toBe((size - 2) % 5 === 0 ? "ask" : "allow")
      expect(Permission.evaluate(rulesets, unmatched)).toBe("ask")
      expect(Permission.evaluate(rulesets, mustCap("fs:read:/workspace/a/../.env"))).toBe("deny")

      let sink = 0
      const result = await bench(`Permission.evaluate (${size}+${size} rules)`, () => {
        if (Permission.evaluate(rulesets, hitCapability) === "allow") sink++
        if (Permission.evaluate(rulesets, envCapability) === "deny") sink++
      }).run(opts)
      expect(sink).toBeGreaterThan(0)
      const p50Us = result.latency.p50 * 1_000
      rows.push({
        size,
        meanUs: result.latency.mean * 1_000,
        p50Us,
        p99Us: result.latency.p99 * 1_000,
        // Two evaluations of 2·size rules each.
        perUnitNs: (p50Us * 1_000) / (4 * size)
      })
    }
    report("Permission.evaluate", rows)
    expectFlatPerUnit(rows, 4)
  })

  test("CapabilitySet.intersect + allows and within scale with patterns (32, 128, 512)", async ({ bench }) => {
    const rows: Array<Measured> = []
    const withinRows: Array<Measured> = []
    for (const size of sizes) {
      const parent = CapabilitySet.fromPatterns(
        Array.from({ length: size }, (_, index) => mustPat(`fs:read:/workspace/pkg-${index}/**`))
      )
      const child = CapabilitySet.fromPatterns(
        Array.from({ length: size }, (_, index) => mustPat(`fs:read:/workspace/pkg-${index * 2}/src/**`))
      )
      const intersected = CapabilitySet.intersect(parent, child)
      // Admits only what both sides admit.
      expect(CapabilitySet.allows(intersected, mustCap("fs:read:/workspace/pkg-2/src/a.ts"))).toBe(true)
      expect(CapabilitySet.allows(intersected, mustCap("fs:read:/workspace/pkg-2/README.md"))).toBe(false)
      expect(CapabilitySet.allows(intersected, mustCap("fs:read:/workspace/pkg-1/src/a.ts"))).toBe(false)
      expect(
        CapabilitySet.allows(intersected, mustCap(`fs:read:/workspace/pkg-${2 * size + 2}/src/a.ts`))
      ).toBe(false)
      expect(CapabilitySet.within(intersected, parent)).toBe(true)
      expect(CapabilitySet.within(parent, intersected)).toBe(false)
      expect(CapabilitySet.intersect(intersected, intersected)).toBe(intersected)

      // The last parent pattern: the worst position for a linear `allows` scan.
      const probe = mustCap(`fs:read:/workspace/pkg-${size - 2}/src/deep/file.ts`)
      let admitted = 0
      const result = await bench(`intersect+allows (${size} patterns/side)`, () => {
        if (CapabilitySet.allows(CapabilitySet.intersect(parent, child), probe)) admitted++
      }).run(opts)
      expect(admitted).toBeGreaterThan(0)
      const p50Us = result.latency.p50 * 1_000
      rows.push({
        size,
        meanUs: result.latency.mean * 1_000,
        p50Us,
        p99Us: result.latency.p99 * 1_000,
        perUnitNs: (p50Us * 1_000) / size
      })

      let contained = 0
      const within = await bench(`within (${size} patterns/side)`, () => {
        if (CapabilitySet.within(intersected, parent)) contained++
      }).run(size === 512 ? { iterations: 20, warmupIterations: 2, time: 0, warmupTime: 0 } : opts)
      expect(contained).toBeGreaterThan(0)
      const withinUs = within.latency.p50 * 1_000
      withinRows.push({
        size,
        meanUs: within.latency.mean * 1_000,
        p50Us: withinUs,
        p99Us: within.latency.p99 * 1_000,
        // `within` compares pattern pairs: per pair, not per pattern.
        perUnitNs: (withinUs * 1_000) / (size * size)
      })
    }
    report("CapabilitySet.intersect + allows (per pattern)", rows)
    report("CapabilitySet.within (per outer×inner pattern pair)", withinRows)
    // intersect sorts and dedupes groups, allows scans one group: n log n at worst.
    expectFlatPerUnit(rows, 4)
    // within proves containment pairwise by `subsumes`, so it is quadratic by
    // design; the cost per pair must stay flat, so it is never worse than that.
    expectFlatPerUnit(withinRows, 4)
  })

  test("ReDoS guard: backtracking-killer globs stay bounded", async ({ bench }) => {
    // 4 KiB of `a`, the longest resource a capability may name.
    const resource = `/${"a".repeat(Capability.maxResourceLength - 1)}`
    const killer = mustCap(`fs:read:${resource}`)

    // The matcher backtracks only to the most recent `*`, so `*a*a*…*b` fails
    // in one linear pass. Its quadratic case is one star before a long literal
    // that almost matches at every offset: `*aaaa…ab` against `aaaa…`. A
    // literal of half the resource maximises offsets × literal length.
    const literal = Math.floor(resource.length / 2)
    const insidePattern = mustPat(`fs:read:/*${"a".repeat(literal)}b`)
    expect(insidePattern.resource.length * resource.length).toBeLessThanOrEqual(Capability.maxMatchWork)
    expect(Capability.withinMatchBudget(insidePattern, killer)).toBe(true)
    expect(Capability.matches(insidePattern, killer)).toBe(false)
    // The same shape at a quarter of the length does 1/16 of the work.
    const quarterResource = mustCap(`fs:read:/${"a".repeat(resource.length / 4 - 1)}`)
    const quarterPattern = mustPat(`fs:read:/*${"a".repeat(literal / 4)}b`)
    expect(Capability.matches(quarterPattern, quarterResource)).toBe(false)
    const multiStar = mustPat(`fs:read:/${"*a".repeat(2_000)}*b`)
    expect(Capability.matches(multiStar, killer)).toBe(false)

    // Past the budget: a resource longer than any decoded capability (an
    // unchecked value from an untrusted source) against the same killer glob.
    // Undecidable, so `evaluate` vetoes rather than skipping a deny.
    const oversized = new Capability.Capability({ action: "fs:read", resource: `/${"a".repeat(100_000)}` }, {
      disableChecks: true
    })
    expect(insidePattern.resource.length * oversized.resource.length).toBeGreaterThan(Capability.maxMatchWork)
    expect(Capability.withinMatchBudget(insidePattern, oversized)).toBe(false)
    expect(Capability.matches(insidePattern, oversized)).toBe(false)
    const overRules = [[
      new Permission.Rule({ pattern: insidePattern, effect: "deny" }),
      new Permission.Rule({ pattern: mustPat("fs:read:/**"), effect: "allow" })
    ]]
    expect(Permission.evaluate(overRules, oversized)).toBe("deny")

    // A matching worst case: the trailing `*` lets the final star absorb the rest.
    const matchingPattern = mustPat(`fs:read:/${"*a".repeat(64)}*`)
    expect(Capability.matches(matchingPattern, killer)).toBe(true)

    const inside = await bench("glob worst case inside budget (no match)", () => {
      Capability.matches(insidePattern, killer)
    }).run({ iterations: 20, warmupIterations: 3, time: 0, warmupTime: 0 })
    const quarter = await bench("glob worst case at 1 KiB (no match)", () => {
      Capability.matches(quarterPattern, quarterResource)
    }).run({ iterations: 40, warmupIterations: 3, time: 0, warmupTime: 0 })
    const stars = await bench("glob 2,000 stars (no match)", () => {
      Capability.matches(multiStar, killer)
    }).run(opts)
    const over = await bench("glob past budget (refused)", () => {
      Permission.evaluate(overRules, oversized)
    }).run(opts)
    const matching = await bench("glob 64 stars matching 4 KiB", () => {
      Capability.matches(matchingPattern, killer)
    }).run(opts)

    console.log(
      `\nReDoS guard (resource ${resource.length} chars, budget ${Capability.maxMatchWork} steps)\n` +
        `  inside budget (${insidePattern.resource.length}-char pattern): p50=${inside.latency.p50.toFixed(3)}ms p99=${
          inside.latency.p99.toFixed(3)
        }ms min=${inside.latency.min.toFixed(3)}ms\n` +
        `  same shape at 1 KiB: p50=${quarter.latency.p50.toFixed(3)}ms min=${
          quarter.latency.min.toFixed(3)
        }ms (work ratio 16×, min-time ratio ${(inside.latency.min / quarter.latency.min).toFixed(1)}×)\n` +
        `  2,000-star pattern: mean=${(stars.latency.mean * 1_000).toFixed(2)}µs\n` +
        `  past budget refusal: mean=${(over.latency.mean * 1_000).toFixed(2)}µs p99=${
          (over.latency.p99 * 1_000).toFixed(2)
        }µs\n` +
        `  64-star match: mean=${(matching.latency.mean * 1_000).toFixed(2)}µs`
    )
    // The budget caps the worst case at about 4M character steps: bounded, and
    // polynomial (16× the work costs about 16× the time, never the exponential
    // blow-up of a backtracking regex). Minimums are the least load-sensitive.
    expect(inside.latency.min).toBeLessThan(250)
    expect(inside.latency.p50).toBeLessThan(1_000)
    expect(inside.latency.min / quarter.latency.min).toBeLessThan(48)
    // Many stars still fail in one pass.
    expect(stars.latency.p50).toBeLessThan(5)
    // Refusal is a length check, not a match: sub-millisecond.
    expect(over.latency.p50).toBeLessThan(1)
  })
})
