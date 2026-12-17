import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { trainPredictiveModel } from "../../src/predictive/Calibrate.ts"
import { evaluateDrift, type VerificationRecord } from "../../src/predictive/Drift.ts"
import { analyzeGraphImpact, parseTargetGraph } from "../../src/predictive/Impact.ts"
import { planChange } from "../../src/predictive/Policy.ts"
import { check } from "../replay/fuzz.ts"

const bit = Arbitrary.schema(Schema.Boolean)
const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))
const now = 1_700_000_000_000

it("protects the five highest-density optional checks even when dispatch reorders them", () =>
  check(
    Arbitrary.all({
      stage: Arbitrary.schema(Schema.Literals(["agent", "local", "draft", "pr", "merge"])),
      mode: Arbitrary.schema(Schema.Literals(["prioritize", "shadow", "select"])),
      guards: integer(1, 4),
      jobs: Arbitrary.array(
        Arbitrary.all({
          cost: Arbitrary.schema(Schema.Literals([0, 499, 500, 501, 1000, 2000, 60_000])),
          family: bit,
          prerequisite: integer(0, 15)
        }),
        { minLength: 6, maxLength: 16 }
      ),
      stop: Arbitrary.schema(Schema.Literals(["off", "release", "critical", "unknown", "kill"]))
    }),
    121721,
    ({ stage, mode, guards, jobs, stop }) => {
      // Matrix siblings have the same cold-start probability on an unrelated docs edit.
      // Density order therefore reduces to cost (with a 500ms floor), then label.
      const names = jobs.map(({ family }, i) => `//pkg:test-${family ? "a" : "b"}-node-${i + 10}`)
      const optional = jobs.map(({ cost, prerequisite }, i) => ({
        target: names[i]!,
        project: "pkg",
        graphDistance: -1,
        expectedDurationMs: cost,
        dependencies: [names[prerequisite] ?? "//pkg:outside"]
      }))
      const mandatory = Array.from({ length: guards }, (_, i) => ({
        target: "//pkg:guard-" + i,
        project: "pkg",
        graphDistance: -1,
        expectedDurationMs: 1,
        ...(i === 0 ? { mandatory: true } : i === 1 ? { rule: "Security" } : { tags: ["REQUIRED"] })
      }))
      const candidates = [...optional, ...mandatory]
      const change = { commit: "head", at: now, files: ["docs/overview.md"], candidates }
      const byCost = [...optional].sort((a, b) =>
        Math.max(500, a.expectedDurationMs) - Math.max(500, b.expectedDurationMs) ||
        (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)
      )
      const expected = byCost.slice(5).map((job) => job.target).sort()
      const plan = planChange(change, undefined, { stage, mode })
      expect(plan.effectiveMode).toBe("shadow")
      expect(plan.fallback).toBe(mode === "select")
      expect([...plan.shadowWouldSkipTargets].sort()).toEqual(expected)
      expect([...plan.selectedTargets].sort()).toEqual(candidates.map((job) => job.target).sort())
      expect(plan.decisions.every((item) => item.decision === "run")).toBe(true)
      expect(plan.decisions.slice(0, guards).every((item) => item.mandatory)).toBe(true)

      const stopped = planChange(
        {
          ...change,
          diffUnknown: stop === "unknown",
          files: stop === "critical" ? ["SECURITY.md"] : change.files
        },
        undefined,
        {
          stage: stop === "release" ? "release" : stage,
          mode: stop === "off" ? "off" : mode,
          env: stop === "kill" ? { SMITHERS_CI_PREDICTIVE_OFF: "yes" } : {}
        }
      )
      expect(stopped.shadowWouldSkipTargets).toEqual([])
      expect(stopped.skippedTargets).toEqual([])
      expect([...stopped.selectedTargets].sort()).toEqual(candidates.map((job) => job.target).sort())
      expect(stopped.criticalFileEscalation).toBe(stop === "critical")
      expect(stopped.diffUnavailable).toBe(stop === "unknown")
    }
  ))

it("attributes a missed change only when no verified failure on that commit was selected", () => {
  const model = trainPredictiveModel([])
  const digest = model.receipt.modelDigest
  const day = 86_400_000
  // Fewer than 20 records isolates the recall gate from distribution checks.
  return check(
    Arbitrary.array(
      Arbitrary.all({
        revision: integer(0, 4),
        age: Arbitrary.schema(Schema.Literals([-1, 0, 1, day - 1, day, day + 1])),
        source: Arbitrary.schema(Schema.Literals(["current", "partial", "other-stage", "other-model"])),
        failed: bit,
        selected: bit
      }),
      { minLength: 1, maxLength: 16 }
    ),
    121722,
    (rows) => {
      const records: VerificationRecord[] = rows.map(({ revision, age, source, failed, selected }, i) => ({
        commit: String(revision),
        at: now - age,
        stage: source === "other-stage" ? "local" : "pr",
        modelDigest: source === "other-model" ? "old" : digest,
        fullVerification: source !== "partial",
        target: "//:target-" + i,
        probability: 0.1,
        shadowDecision: selected ? "run" : "skip",
        failed,
        flaky: false
      }))
      const relevant = rows.filter((row) => row.source === "current" && row.age >= 0 && row.age <= day)
      const observed = new Set(relevant.map((row) => row.revision))
      const red = new Set(relevant.filter((row) => row.failed).map((row) => row.revision))
      const caught = new Set(relevant.filter((row) => row.failed && row.selected).map((row) => row.revision))
      const drift = evaluateDrift(model, records, "pr", now)
      expect(drift.observedChanges).toBe(observed.size)
      expect(drift.observedFailedChanges).toBe(red.size)
      expect(drift.missedFailedChanges).toBe(red.size - caught.size)
      expect(drift.observedChangeRecall).toBe(red.size ? caught.size / red.size : undefined)
      // One miss among at most five failing changes always exceeds the PR budget.
      expect(drift.status).toBe(!observed.size ? "insufficient-data" : caught.size < red.size ? "drifted" : "healthy")
    }
  )
})

it("prefers exact dependency paths to package hints, including cycles and excluded files", () =>
  check(
    Arbitrary.array(
      Arbitrary.all({
        edit: Arbitrary.schema(Schema.Literals(["none", "source", "vendor", "test"])),
        deps: Arbitrary.array(integer(0, 7), { maxLength: 5 }),
        cacheable: bit
      }),
      { minLength: 3, maxLength: 8 }
    ),
    121723,
    (nodes) => {
      const labels = nodes.map((_, i) => "//p" + i + ":test")
      const targets = nodes.map(({ deps, cacheable }, i) => ({
        label: labels[i]!,
        dependencies: labels.filter((_, j) => j !== i && deps.includes(j)),
        cacheable,
        inputs: [
          { kind: "glob", pattern: `p${i}/src/**/*.{ts,vibe}`, exclude: [`p${i}/src/vendor/**`] },
          { kind: "file", path: `p${i}/package.json` }
        ]
      }))
      const paths = { source: "src/nested/app.vibe", vendor: "src/vendor/lib.ts", test: "test/app.ts" }
      const files = nodes.flatMap(({ edit }, i) => edit === "none" ? [] : [`p${i}/${paths[edit]}`])
      const signals = analyzeGraphImpact(parseTargetGraph({ targets }), files, labels)
      // Compute all-pairs distances in dependency direction, independent of reverse-edge traversal.
      const distances = nodes.map(({ deps }, i) => nodes.map((_, j) => i === j ? 0 : deps.includes(j) ? 1 : Infinity))
      for (const k of nodes.keys()) {
        for (const row of distances) {
          for (const j of nodes.keys()) row[j] = Math.min(row[j]!, row[k]! + distances[k]![j]!)
        }
      }
      for (const [i, row] of distances.entries()) {
        const from = (direct: boolean) =>
          Math.min(...row.filter((_, j) => {
            const edit = nodes[j]!.edit
            return direct ? edit === "source" : edit === "vendor" || edit === "test"
          }))
        const exact = from(true)
        const distance = exact === Infinity ? from(false) : exact
        const direct = nodes[i]!.edit === "source"
        expect(signals.get(labels[i]!)).toMatchObject({
          directInputMatch: direct,
          affectedInputRatio: direct ? 0.5 : 0,
          graphDistance: distance === Infinity ? -1 : distance,
          conservativeSelection: !nodes[i]!.cacheable && distance === Infinity
        })
      }
    }
  ))
