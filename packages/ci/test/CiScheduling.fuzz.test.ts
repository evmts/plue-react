import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { analyzeSchedule, type ConflictEdge } from "../src/generate/Schedule.ts"
import type { StepTarget } from "../src/generate/Steps.vibe"
import { canPassLabels, packPriorityEnv } from "../src/live/Platform.ts"
import { selected, verified } from "../src/live/Selection.vibe"
import { groupChronologically, ingestCompletedBefore, toPendingChange } from "../src/predictive/Chronology.ts"
import type { PredictiveObservation } from "../src/predictive/Contract.ts"
import { evaluateFrozenCurveAndBars } from "../src/predictive/Curve.ts"
import { type CalibrationSample, evaluateCutoffs, groupSamplesByRun } from "../src/predictive/Cutoffs.ts"
import { HistoryIndex } from "../src/predictive/Features.ts"
import { check } from "./replay/fuzz.ts"

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))
const bit = Arbitrary.schema(Schema.Boolean)

const graph = Arbitrary.all({
  narrowed: bit,
  nodes: Arbitrary.array(
    Arbitrary.all({
      kind: Arbitrary.schema(Schema.Literals(["read", "setup", "cache", "wide", "machine"])),
      host: Arbitrary.schema(Schema.Literals(["linux", "darwin", "win32", "any"])),
      weight: Arbitrary.schema(Schema.Literals([-1, 0, 1, 2, 4, 12])),
      predecessors: Arbitrary.array(integer(0, 8), { maxLength: 5 })
    }),
    { minLength: 5, maxLength: 10 }
  )
})

describe("CI scheduling properties", () => {
  it("covers every unordered writer conflict and ranks by exhaustive downstream path cost", () =>
    check(graph, 121701, ({ narrowed, nodes }) => {
      const labels = nodes.map((_, index) => "//:t" + index)
      const targets = nodes.map(({ kind, host, predecessors }, i): StepTarget => ({
        label: labels[i]!,
        job: labels[i]!,
        title: labels[i]!,
        step: "check",
        part: undefined,
        variant: {},
        script: "true",
        rule: kind === "setup" ? "setup" : "check",
        env: {},
        inheritEnv: [],
        runEnv: [],
        host: host === "any" ? undefined : host,
        dependencies: labels.filter((_, j) => j < i && predecessors.includes(j)),
        inputs: kind === "wide" || kind === "machine" ? undefined : ["src/**"],
        keeps: kind === "cache",
        machine: kind === "machine" ? labels[i] : undefined,
        outputs: undefined,
        shares: [],
        also: [],
        atOnce: false
      }))
      const plan = { targets, notes: [], legs: [], triggers: [], runners: [], toolchains: [] }
      const durations = new Map(nodes.map(({ weight }, i) => [labels[i]!, weight]))
      const schedule = analyzeSchedule(plan, narrowed, durations)

      // Enumerate paths, counting a diamond's shared descendants once for fan-out.
      const reachable = labels.map(() => new Set<number>())
      const costs = labels.map((_, start) => {
        let best = 0
        const visit = (index: number, cost: number) => {
          const total = cost + Math.max(1, nodes[index]!.weight)
          best = Math.max(best, total)
          for (let child = index + 1; child < nodes.length; child++) {
            if (!nodes[child]!.predecessors.includes(index)) continue
            reachable[start]!.add(child)
            visit(child, total)
          }
        }
        visit(start, 0)
        return best
      })
      expect(labels.map((label) => schedule.criticalPath.get(label))).toEqual(costs)
      const rank = labels.map((_, i) => i).sort((a, b) =>
        costs[b]! - costs[a]! || reachable[b]!.size - reachable[a]!.size
      )
      expect(schedule.rankedLabels).toEqual(rank.map((i) => labels[i]))

      const edges: Array<ConflictEdge> = []
      const exclusive = new Set<string>()
      let parallelPairs = 0
      const reads = (i: number) => narrowed && nodes[i]!.kind === "read"
      const isolated = (i: number) => reads(i) || nodes[i]!.kind === "machine"
      for (const [i, left] of labels.entries()) {
        for (let j = i + 1; j < nodes.length; j++) {
          const right = labels[j]!
          const a = nodes[i]!
          const b = nodes[j]!
          if (reachable[i]!.has(j) || (a.host !== "any" && b.host !== "any" && a.host !== b.host)) continue
          // Each `machine` node in this generator gets its own distinct label as `machine`, so distinct isolated
          // checkouts (and isolated-checkout vs confined) do not conflict.
          if (isolated(i) && isolated(j)) continue
          if (!reads(i)) exclusive.add(left)
          if (!reads(j)) exclusive.add(right)
          const reason = reads(i) || reads(j) ? "writer-reader" : "shared-tree"
          edges.push({ left, right, reason })
        }
      }
      for (const [i, left] of labels.entries()) {
        if (exclusive.has(left) || nodes[i]!.host === "win32") continue
        for (let j = i + 1; j < nodes.length; j++) {
          const right = labels[j]!
          if (exclusive.has(right) || nodes[j]!.host === "win32") continue
          const a = nodes[i]!
          const b = nodes[j]!
          if (reachable[i]!.has(j) || (a.host !== "any" && b.host !== "any" && a.host !== b.host)) continue
          parallelPairs++
        }
      }
      expect(schedule.conflicts).toEqual(edges)
      // Merge equivalence classes for every conflict, then inspect each
      // component's ordering constraints independently of the traversal.
      const component = [...labels]
      for (const { left, right } of edges) {
        const from = component[labels.indexOf(left)]!
        const to = component[labels.indexOf(right)]!
        for (const [i, group] of component.entries()) if (group === from) component[i] = to
      }
      const groups = [...new Set(component)].map((key) => labels.filter((_, i) => component[i] === key))
        .filter((members) => members.length > 1)
      expect(schedule.groups.map((g) => g.members)).toEqual(groups)
      for (const [index, members] of groups.entries()) {
        const group = schedule.groups[index]!
        const writers = members.filter((member) => exclusive.has(member))
        expect(group.writers).toEqual(writers)
        expect(group.readers).toEqual(members.filter((member) => !exclusive.has(member)))
        expect(group.orderedWriters).toEqual(
          writers.flatMap((later) =>
            writers.filter((earlier) => reachable[labels.indexOf(earlier)]!.has(labels.indexOf(later)))
              .map((earlier) => ({ earlier, later }))
          )
        )
      }
      expect(schedule.parallelPairs).toBe(parallelPairs)
      const serial = edges.length > 0 && parallelPairs === 0
      expect(schedule.mode).toBe(!edges.length ? "parallel" : serial ? "serial" : "exclusive-writers")
      expect(schedule.workflowSerial).toBe(serial)
      expect(schedule.maxJobs).toBe(serial ? 1 : undefined)
      expect(schedule.exclusiveLabels).toEqual(serial ? new Set() : exclusive)
      expect(schedule.parallelLabels).toEqual(serial ? [] : labels.filter((label) => !exclusive.has(label)))
    }))

  it("preserves exact label order and fits whole UTF-8 labels at the argument and priority limits", () =>
    check(
      Arbitrary.all({
        prefix: Arbitrary.schema(Schema.Literals(["", "é", "e\u0301", "🚦", "验证", "a/b"])),
        count: integer(1, 110),
        cut: integer(0, 110)
      }),
      121702,
      ({ prefix, count, cut }) => {
        const targets = Array.from({ length: count }, (_, i) => ({ label: "//" + prefix + ":test-" + i }))
        const labels = targets.map(({ label }) => label)
        const actual = Effect.runSync(selected({ targets: [...targets, ...targets.slice().reverse()] }))
        expect(actual).toEqual(labels)
        const length = Math.min(count, cut)
        const bytes = new TextEncoder().encode(labels.slice(0, length).join("\0") + "\0").length
        expect(packPriorityEnv(actual, bytes)).toBe(labels.slice(0, Math.min(100, length)).join("\n"))
        expect(packPriorityEnv(actual, bytes - 1)).toBe(
          labels.slice(0, Math.max(0, Math.min(100, length - 1))).join("\n")
        )
        expect(canPassLabels(actual, count, bytes)).toBe(length === count)
        expect(canPassLabels(actual, count, bytes - 1)).toBe(false)
        expect(canPassLabels(actual, count - 1, Number.MAX_SAFE_INTEGER)).toBe(false)
      }
    ))

  it("requires a unique successful receipt for every selected target, independent of result order", () =>
    check(
      Arbitrary.array(Arbitrary.all({ required: bit, hit: bit }), { minLength: 1, maxLength: 24 }),
      121703,
      (rows) => {
        const results = rows.map(({ hit }, i) => ({ label: "//:check-" + i, status: hit ? "hit" : "ran" }))
        const required = results.filter((_, i) => rows[i]!.required).map(({ label }) => label)
        const passes = (items: typeof results) => verified(0, { ok: true, results: items }, required)
        expect(passes(results.slice().reverse())).toBe(true)
        expect(verified(1, { ok: true, results }, required)).toBe(false)
        expect(verified(0, { ok: false, results }, required)).toBe(false)
        for (const [i, row] of results.entries()) {
          expect(passes([...results, row])).toBe(false)
          const remainder = results.filter((item) => item !== row)
          expect(passes(remainder)).toBe(!rows[i]!.required)
          for (const status of ["failed", "skipped", "unknown"]) {
            expect(passes([...remainder, { ...row, status }])).toBe(false)
          }
        }
      }
    ))
})

const history = Arbitrary.array(
  Arbitrary.all({
    commit: Arbitrary.schema(Schema.Literals(["a", "b"])),
    run: Arbitrary.schema(Schema.Literals(["", "first", "retry"])),
    minute: integer(0, 60),
    offset: integer(-1, 1),
    durationMs: Arbitrary.schema(Schema.Literals([0, 1, 60_000, 900_000, 2_000_000])),
    failed: bit
  }),
  { minLength: 5, maxLength: 18 }
)

const samples = Arbitrary.array(
  Arbitrary.all({
    run: integer(0, 3),
    score: integer(0, 4),
    estimatedDurationMs: Arbitrary.schema(Schema.Literals([0, 499, 500, 1000, 2000, 4000])),
    actualDurationMs: Arbitrary.schema(Schema.Literals([0, 1, 500, 60_000])),
    failed: bit,
    mandatory: bit
  }),
  { minLength: 6, maxLength: 24 }
)

describe("predictive CI scheduling properties", () => {
  it("groups overlapping runs and withholds every target until its whole run finishes", () =>
    check(history, 121704, (rows) => {
      const observations = rows.map(({ commit, run, minute, offset, durationMs, failed }, i): PredictiveObservation => {
        const at = 1_000_000 + minute * 60_000 + offset
        return {
          commit,
          ...(run ? { runId: run } : {}),
          at,
          completedAt: at + durationMs,
          target: "//pkg:check-" + i,
          project: "pkg",
          files: ["pkg/" + commit],
          graphDistance: 0,
          durationMs,
          attempts: [!failed],
          failed,
          flaky: false
        }
      })
      // For legacy receipts without run IDs, a run is a connected component
      // of execution intervals extended by the inclusive 15-minute grace period.
      const connected = observations.map((a) =>
        observations.map((b) =>
          a.commit === b.commit && a.runId === b.runId &&
          (a.runId !== undefined || Math.max(a.at, b.at) <= Math.min(a.completedAt!, b.completedAt!) + 900_000)
        )
      )
      for (const [k, via] of connected.entries()) {
        for (const row of connected) {
          if (row[k]) {
            via.forEach((linked, j) => {
              if (linked) row[j] = true
            })
          }
        }
      }
      const buckets = groupChronologically(observations)
      expect(groupChronologically(observations.slice().reverse())).toEqual(buckets)
      const outcomesChanged = observations.map((o) => ({
        ...o,
        attempts: [o.failed],
        failed: !o.failed,
        durationMs: o.durationMs + 123
      }))
      expect(groupChronologically(outcomesChanged).map(toPendingChange)).toEqual(buckets.map(toPendingChange))
      const expectedEnd = connected.map((row) =>
        Math.max(...observations.filter((_, j) => row[j]).map((o) => o.completedAt!))
      )
      const partition = buckets.flatMap((bucket) => bucket.items.map((item) => [item.target, bucket.runKey] as const))
      expect(partition).toHaveLength(rows.length)
      const keys = new Map(partition)
      expect(keys.size).toBe(rows.length)
      expect(observations.map((a) => observations.map((b) => keys.get(a.target) === keys.get(b.target)))).toEqual(
        connected
      )

      const index = new HistoryIndex()
      const pending = [...buckets]
      const times = [...new Set(expectedEnd.flatMap((end) => [end, end + 1]))].sort((a, b) => a - b)
      for (const time of times) {
        ingestCompletedBefore(index, pending, time)
        const ready = observations.filter((_, i) => expectedEnd[i]! < time)
        const summary = index.toSummary()
        expect(summary.totalRuns).toBe(ready.length)
        expect(summary.totalFails).toBe(ready.filter((item) => item.failed).length)
        expect(Object.keys(summary.targets)).toEqual(ready.map((item) => item.target).sort())
      }
      expect(pending).toEqual([])
    }))

  it("charges realized cost but ranks optional checks only by pre-run evidence within each rerun", () =>
    check(
      Arbitrary.all({
        samples,
        topK: integer(0, 3),
        threshold: integer(0, 3),
        density: bit
      }),
      121705,
      ({ samples, topK, threshold, density }) => {
        const rows = samples.map(({ run, score, ...rest }, i): CalibrationSample => ({
          ...rest,
          runKey: "run-" + run,
          commit: "same-commit",
          target: "//:test-" + i,
          probability: score / 4,
          flaky: false
        }))
        // Compare each candidate with its competitors without sorting or grouping the stream.
        const rankScore = (row: CalibrationSample) =>
          density ? row.probability * 1000 / Math.max(500, row.estimatedDurationMs) : row.probability
        const thresholdScore = (threshold + 1) / 4
        const picked = rows.filter((row) => {
          const ahead = rows.filter((peer) =>
            peer.runKey === row.runKey && !peer.mandatory && (
              rankScore(peer) > rankScore(row) ||
              (rankScore(peer) === rankScore(row) && (peer.probability > row.probability ||
                (peer.probability === row.probability && peer.target < row.target)))
            )
          )
          return row.mandatory || rankScore(row) >= thresholdScore || ahead.length < topK
        })
        const countRuns = (entries: Array<CalibrationSample>) => new Set(entries.map((row) => row.runKey)).size
        const cost = (entries: Array<CalibrationSample>) =>
          entries.reduce((n, row) => n + Math.max(1, row.actualDurationMs), 0)
        const failed = rows.filter((row) => row.failed)
        const caught = picked.filter((row) => row.failed)
        const stats = {
          failures: failed.length,
          caughtChanges: countRuns(caught),
          failedChanges: countRuns(failed),
          testRecall: failed.length ? caught.length / failed.length : 1,
          changeRecall: failed.length ? countRuns(caught) / countRuns(failed) : 1,
          selectionRate: rows.length ? picked.length / rows.length : 1,
          computeFraction: rows.length ? cost(picked) / cost(rows) : 1
        }
        const densityCutoff = density ? thresholdScore : 0
        const densityExponent = density ? 1 : 0
        const scoreCutoff = density ? 1.01 : thresholdScore
        expect(evaluateCutoffs(groupSamplesByRun(rows), scoreCutoff, densityCutoff, topK, densityExponent)).toEqual(
          stats
        )
        const policy = {
          weeklyScoreCutoff: 0.5,
          facebookScoreCutoff: 0.5,
          facebookCountCutoff: 1,
          curveCutoffs: [{
            scoreCutoff: Math.min(1, scoreCutoff),
            densityCutoff,
            countCutoff: topK,
            densityExponent,
            targetRecall: 0.75,
            maxComputeGoal: 0.5
          }]
        }
        const { curve } = evaluateFrozenCurveAndBars(rows.slice().reverse(), policy)
        expect(curve).toEqual([{
          targetRecall: 0.75,
          maxComputeGoal: 0.5,
          achievedRecall: failed.length ? stats.testRecall : undefined,
          achievedChangeRecall: failed.length ? stats.changeRecall : undefined,
          achievedSelectionRate: stats.selectionRate,
          achievedComputeFraction: stats.computeFraction,
          pointEstimateWithinTarget: failed.length > 0 && stats.testRecall >= 0.75 &&
            stats.changeRecall >= 0.75 && stats.computeFraction <= 0.5
        }])
      }
    ))
})
