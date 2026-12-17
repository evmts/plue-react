/**
 * Synthetic, warm, in-process measurements. Fixture construction and checks of the final
 * measured result stay outside the timer. No runner startup, I/O, model training or network.
 */
import { createRequire } from "node:module"
import { assert, describe, expect, test } from "vitest"
import type { Plan } from "../src/contract/Plan.vibe"
import type { Row } from "../src/contract/Selection.vibe"
import * as Shard from "../src/contract/Shard.vibe"
import * as Features from "../src/select/Features.vibe"
import * as Scoring from "../src/select/Scoring.vibe"

// This graph is plain TypeScript. Load it natively so Vitest's export getters
// do not add a property lookup to every feature access in the scoring loop.
const { planChange } = createRequire(import.meta.url)(
  "../src/predictive/Policy.ts"
) as typeof import("../src/predictive/Policy.ts")

const opts = { time: 120, warmupTime: 30 }
const now = Date.parse("2026-11-22T00:00:00Z")
const project = (index: number) => `packages/pkg-${String(index).padStart(2, "0")}`
const roles = ["lib", "check", "test", "lint", "bench"]

// Each package builds on the previous one. Its checks also depend on its own library.
// Only adjacent packages have edges, so package i is exactly i hops from a change in package 0.
const graph = (packages: number) => {
  const labels = Array.from({ length: packages }, (_, i) => roles.map((role) => `//${project(i)}:${role}`)).flat()
  const targets = labels.map((label, index) => {
    const role = index % roles.length
    return {
      label,
      rule: roles[role]!,
      key: `key-${index}`,
      cacheable: true,
      dependencies: [
        ...(index >= roles.length ? [labels[index - roles.length]!] : []),
        ...(role > 0 ? [labels[index - role]!] : [])
      ]
    }
  })
  const plan: Plan = { verb: "ci", pattern: "//...", roots: labels.slice(-roles.length), targets }
  const files = [project(0) + "/src/index.ts"]
  const durations = Object.fromEntries(labels.map((label, i) => [label, 150 + ((i * 97) % 4500)]))
  return { labels, plan, files, durations }
}

// Scale the graph by 10x at a fixed shard count, fan-in and number of changed files.
describe.each([40, 400])("@smthrs/ci with %i targets", (size) => {
  const { labels, plan, files, durations } = graph(size / roles.length)
  const shards = 8

  test("balance by recorded duration", async ({ bench }) => {
    let assigned: ReturnType<typeof Shard.assign> | undefined
    await bench(`Shard.assign (${size} labels, 8 shards)`, () => {
      assigned = Shard.assign(labels, shards, durations)
    }).run(opts)
    assert(assigned)
    expect(assigned.size).toBe(size)
    const loads = Array<number>(shards).fill(0)
    for (const label of labels) {
      const index = assigned.get(label)
      assert(index !== undefined && index >= 0 && index < shards)
      loads[index] = loads[index]! + durations[label]!
    }
    expect(Math.min(...loads)).toBeGreaterThan(0)
    expect(loads.reduce((sum, ms) => sum + ms, 0)).toBe(Object.values(durations).reduce((sum, ms) => sum + ms, 0))
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...Object.values(durations)))
  })

  test("filter one shard in plan order", async ({ bench }) => {
    const shard = { index: 3, count: shards }
    let selected: ReadonlyArray<string> | undefined
    await bench(`Shard.labelsOf (${size} labels)`, () => {
      selected = Shard.labelsOf(labels, shard)
    }).run(opts)
    expect(selected?.length).toBeGreaterThan(0)
    expect(selected).toEqual(labels.filter((label) => Shard.shardOf(label, shards) === shard.index))
  })

  test("propagate affected distances through the whole graph", async ({ bench }) => {
    let distances: ReadonlyMap<string, number> | undefined
    await bench(`Features.graphDistances (${size} nodes)`, () => {
      distances = Features.graphDistances(files, labels, plan)
    }).run(opts)
    const observed = distances
    assert(observed)
    expect(observed.size).toBe(size)
    expect(labels.map((label) => observed.get(label))).toEqual(
      labels.map((_, index) => Math.floor(index / roles.length))
    )
  })

  test("prioritize every check on a cold start", async ({ bench }) => {
    const change = {
      commit: "a".repeat(40),
      files,
      at: now,
      candidates: plan.targets.map(({ label, dependencies }, i) => ({
        target: label,
        dependencies,
        expectedDurationMs: durations[label]!,
        mandatory: i === size - 1,
        project: Features.projectOf(label),
        graphDistance: Math.floor(i / roles.length)
      }))
    }
    let result: ReturnType<typeof planChange> | undefined
    await bench(`planChange (cold model, ${size} targets)`, () => {
      result = planChange(change, undefined, { mode: "select", stage: "pr" })
    }).run(opts)
    assert(result)
    expect(result.effectiveMode).toBe("shadow")
    expect(result.priorityOrder[0]).toBe(labels.at(-1))
    expect(result.selectedTargets).toEqual(result.priorityOrder)
    expect(result.decisions.map((item) => item.decision)).toEqual(Array(size).fill("run"))
    expect([...result.priorityOrder].sort()).toEqual([...labels].sort())
  })
})

const sampleFeatures = {
  extensions: [".ts", ".vibe"],
  fileChanges: { d3: 2, d14: 6, d56: 14 },
  failureRates: { d7: 0.05, d14: 0.04, d28: 0.03, d56: 0.02 },
  project: project(0),
  testCount: 2,
  graphDistance: 1
}

describe("@smthrs/ci selection", () => {
  // Two runs per day, with older history outside the 56-day window.
  for (const count of [120, 1200]) {
    test(`compute failure rates over ${count} observations`, async ({ bench }) => {
      const observations: Features.Observation[] = Array.from({ length: count }, (_, index) => {
        const age = index + 1
        const at = now - age * Features.day / 2
        const failed = age % 11 === 0
        const flaky = !failed && age % 17 === 0
        const row: Row = {
          commit: age.toString(16).padStart(40, "0"),
          target: "//packages/pkg-00:test",
          attempts: flaky ? [false, true] : [!failed],
          failed,
          flaky,
          at,
          features: sampleFeatures
        }
        return { at, row }
      })
      let rates: ReturnType<typeof Features.failureRates> | undefined
      await bench(`Features.failureRates (${count} obs)`, () => {
        rates = Features.failureRates(now, observations)
      }).run(opts)
      expect(rates).toEqual({ d7: 1 / 14, d14: 2 / 28, d28: 5 / 56, d56: 10 / 112 })
    })
  }

  // Hold the number of labels constant and vary how many share one classifier request.
  for (const projects of [16, 64]) {
    test(`prepare 64 targets with ${projects} distinct feature sets`, async ({ bench }) => {
      const rows: Row[] = Array.from({ length: 64 }, (_, i) => {
        const owner = project(i % projects)
        return {
          commit: "a".repeat(40),
          target: `//${owner}:test-${i}`,
          attempts: [true],
          failed: false,
          flaky: false,
          at: now,
          features: { ...sampleFeatures, project: owner }
        }
      })
      let states: Array<ReturnType<typeof Scoring.stateOf>> | undefined
      await bench(`Scoring.batches + stateOf (64 targets, ${projects} distinct)`, () => {
        states = Scoring.batches(rows).map(Scoring.stateOf)
      }).run(opts)
      assert(states)
      expect(states).toHaveLength(Math.ceil(projects / Scoring.batchSize))
      expect(states.flatMap((state) => state.items.map((item) => item.targetProject))).toEqual(
        Array.from({ length: projects }, (_, i) => project(i))
      )
    })
  }
})
