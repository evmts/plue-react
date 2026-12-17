import { Effect, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { assert, beforeEach, expect, it } from "vitest"
import * as Flows from "../Flows.vibe"
import { judgeSeat } from "../github/test/fixtures.ts"
import { runFlow } from "../test/flowHost.ts"
import { testFile } from "../test/harness.ts"
import * as Performance from "./CiPerformance.vibe"
import { trend } from "./CiTrend.ts"

const runtime = testFile("ci_performance")
const sample = (seconds: number) => ({ failed: false, seconds })
const baseline = Array.from({ length: 7 }, () => sample(100))
const slowdown = { signal: "slowdown", baseline: 100, current: 150, failures: 0 } as const
const failures = { signal: "failures", baseline: 100, current: 1, failures: 3 } as const

it("requires comparable green history, a majority of slow runs and both floors", () => {
  const recent = [1, 150, 180].map(sample)
  expect(trend([...recent, ...baseline])).toEqual(slowdown)
  expect(trend([...recent, ...baseline.slice(1)])).toBeUndefined()
  expect(trend([...recent, ...baseline.slice(1), sample(NaN)])).toBeUndefined()
  expect(trend([1, 29, 45, 0, 0, 0, 0, 0, 0, 0].map(sample))).toBeUndefined()
  expect(trend([1, 30, 45, 0, 0, 0, 0, 0, 0, 0].map(sample))?.signal).toBe("slowdown")
  expect(trend([sample(1), sample(149), sample(600), ...baseline])).toBeUndefined()
})

it("exhaustively checks all failure placements and all recent slow subsets against the decision table", () => {
  for (let failures = 0; failures < 1024; failures++) {
    for (let slow = 0; slow < 8; slow++) {
      const rows = Array.from({ length: 10 }, (_, index) => ({
        failed: Boolean(failures & (1 << index)), seconds: slow & (1 << index) ? 150 : 100,
      }))
      const expected = failures === 7 ? "failures"
        : failures === 0 && [3, 5, 6, 7].includes(slow) ? "slowdown" : undefined
      expect(trend(rows)?.signal).toBe(expected)
    }
  }
})

it("keeps reports useful without a model and excludes identifiers", async () => {
  for (const measurements of [slowdown, failures]) {
    const { exit, status } = await runFlow(Performance.Review, { runId: "private", measurements }, Performance.registration())
    expect(status).toBe("completed")
    assert(exit._tag === "Success")
    const report = exit.value
    expect(report).toMatchObject({ decision: "rules", experiment: measurements === failures ? "reproduce" : "measure", measurements })
    expect(JSON.stringify(report)).not.toContain("private")
    expect(report.commands.length).toBeGreaterThan(0)
  }
})

beforeEach(() => runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`TRUNCATE runs`)))
it("isolates histories, deduplicates parallel settlements and contains a remote host outage", async () => {
  const starts = new Map<string, unknown>()
  const starter = Flows.FlowStarter.of({
    start: (flow, { executionId, payload }) => Effect.suspend(() => {
      expect(flow).toBe(Performance.Review)
      if (starts.has(executionId)) return Effect.fail(new Flows.StartConflict())
      starts.set(executionId, payload)
      return Effect.void
    }),
  })
  const engine = Layer.effect(SqlClient.SqlClient, SqlClient.SqlClient)
  const inspect = () => runtime.runPromise(Performance.inspect("ci:1", starter, engine))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`
    CREATE TABLE flows_runs AS SELECT 'ci:' || n AS run_id, 1000000 AS started_at_ms,
      1000000 + CASE WHEN n < 4 THEN 150000 ELSE 100000 END AS finished_at_ms
    FROM generate_series(1, 10) n`))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`
    INSERT INTO runs (id, flow, status, launched_by, repo_id, sha, ref, event, execution, created_at, updated_at)
    SELECT gen_random_uuid(), 'ci', 'done', 'github', 'github/org/shop', repeat('a', 40), 'main',
      CASE WHEN n = 10 THEN 'pull_request' ELSE 'push' END, 'ci:' || n,
      now() - n * interval '1 hour',
      now() - n * interval '1 hour' + interval '1 day'
    FROM generate_series(1, 10) n`))
  await inspect()
  expect(starts.size).toBe(0)
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`UPDATE runs SET event = 'push'`))
  await Promise.all([inspect(), inspect(), inspect()])
  expect([...starts.values()]).toEqual([{ runId: expect.any(String), measurements: slowdown }])
  await runtime.runPromise(Performance.inspect("ci:1", Flows.FlowStarter.of({
    start: () => Effect.fail(new Flows.StartUnavailable({ errorCode: "offline" })),
  }), engine))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`DELETE FROM flows_runs WHERE run_id = 'ci:9'`))
  starts.clear()
  await inspect()
  expect(starts.size).toBe(0)
})

it.each([
  ["split", 1, "model", "split"],
  ["split", 0.6, "rules", "measure"],
  ["reproduce", 1, "rules", "measure"],
] as const)("meters a %s decision at confidence %s and only exposes aggregates", async (choice, confidence, decision, experiment) => {
  const judge = await judgeSeat(runtime, () => Stream.make(
    { type: "text-delta" as const, id: "t", text: JSON.stringify({ answers: {
      experiment: { type: "choice", choice, probabilities: {
        split: 0, setup: 0, reproduce: 0, measure: 1 - confidence, [choice]: confidence,
      } },
    } }) },
    { type: "usage" as const, inputTokens: 40, outputTokens: 2 },
    { type: "settle" as const, stopReason: "stop" as const },
  ))
  const { exit, status } = await runFlow(Performance.Review, {
    runId: "private-id-123", measurements: slowdown,
  }, Performance.registration(judge.seat))
  expect(status).toBe("completed")
  expect(exit).toMatchObject({ _tag: "Success", value: { decision, experiment, measurements: slowdown } })
  expect(judge.requests).toHaveLength(1)
  const sent = JSON.stringify(judge.requests[0]!.messages)
  expect(sent).not.toContain("private-id-123")
  expect(sent).toContain("150")
})

it("spends no model quota when consecutive failures always require reproduction", async () => {
  const judge = await judgeSeat(runtime, () => Stream.die("unexpected model call"))
  const { exit } = await runFlow(Performance.Review, {
    runId: "failed", measurements: failures,
  }, Performance.registration(judge.seat))
  expect(exit).toMatchObject({ _tag: "Success", value: { decision: "rules", experiment: "reproduce" } })
  expect(judge.requests).toHaveLength(0)
})
