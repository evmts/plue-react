/**
 * `bench/predictive-ci` through the real `@smthrs/flow` API:
 *   - verifies 4-step durable flow composition, schema decoding and `stepArgv`
 *   - executes all 4 real step modules end-to-end on a clean temporary corpus
 *   - verifies repeatable canonical `reportDigest`, zero hidden exclusions and
 *     non-certifying preview-only enforcement
 *   - verifies refusal of forbidden `eliza` repos and refusal of `self-local`
 *     for third-party repositories.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Graph, Interpreter } from "@smthrs/flow"
import { Effect, Exit, Layer, Schema } from "effect"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { compareBenchmarkReports } from "../../../../packages/ci/src/predictive/BenchmarkReport.ts"
import { PredictiveBenchmarkReport } from "../../../../packages/ci/src/predictive/BenchmarkReportSchema.ts"
import PredictiveBench, { layer, type Request, stepArgv } from "./flow.ts"

const decodeReport = Schema.decodeUnknownSync(PredictiveBenchmarkReport)
const readReport = (dir: string) => decodeReport(JSON.parse(readFileSync(join(dir, "report.json"), "utf8")))

const hex40 = (n: number) => n.toString(16).padStart(40, "0")

const runFlow = (payload: typeof Request.Type, executionId: string) =>
  Effect.runPromiseExit(
    PredictiveBench.execute(payload, { executionId }).pipe(
      Effect.provide(
        Interpreter.layerWithImplementations(PredictiveBench, layer).pipe(
          Layer.provideMerge(FlowEngine.layerMemory),
          Layer.provideMerge(NodeCrypto.layer)
        )
      )
    )
  )

const withTempFixture = async (body: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "bench-predictive-ci-flow-"))
  try {
    await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("graph declares all four durable benchmark steps and stepArgv maps options cleanly", () => {
  const calls = [...Graph.nodes(Graph.build(PredictiveBench, { out: "/tmp/out" }))]
    .filter((node) => node.kind === "ActionCall")
    .map((node) => (node.ast as { action: string }).action)
  assert.deepEqual(calls, [
    "bench/predictive-ci/build-smithers",
    "bench/predictive-ci/prepare-corpus",
    "bench/predictive-ci/execute",
    "bench/predictive-ci/evaluate-report"
  ])

  assert.deepEqual(
    stepArgv({
      out: "/tmp/out",
      mode: "fresh-paired",
      scope: "full",
      backend: "container",
      repos: ["Effect-TS/effect", "wevm/viem"],
      skipBuild: true,
      failOnRedGates: true
    }),
    [
      "--out",
      "/tmp/out",
      "--mode",
      "fresh-paired",
      "--scope",
      "full",
      "--backend",
      "container",
      "--repos",
      "Effect-TS/effect,wevm/viem",
      "--skip-build",
      "--fail-on-red-gates"
    ]
  )
})

test("runs all four durable steps end-to-end with repeatable reports and preview-only guard", async () => {
  await withTempFixture(async (dir) => {
    const corpusDir = join(dir, "corpus")
    mkdirSync(join(corpusDir, "gh-runs"), { recursive: true })
    const startAt = Date.UTC(2026, 10, 1)
    const runs = Array.from({ length: 12 }, (_, i) => ({
      repo: "Effect-TS/effect",
      workflowId: 777,
      runId: i + 1,
      runAttempt: 1,
      commit: hex40(i + 1),
      baseCommit: hex40(i),
      status: "completed",
      conclusion: i === 2 ? "cancelled" : i === 10 ? "failure" : "success",
      createdAt: startAt + i * 3_600_000,
      updatedAt: startAt + i * 3_600_000 + 25_000,
      changedFiles: i === 10 ? ["packages/effect/src/Fiber.ts"] : ["docs/README.md"],
      changedLines: 14,
      jobs: [
        {
          jobId: i * 10 + 1,
          name: "unit",
          status: "completed",
          conclusion: i === 2 ? "cancelled" : i === 10 ? "failure" : "success",
          durationMs: 2000,
          project: "packages/effect"
        },
        {
          jobId: i * 10 + 2,
          name: "integration",
          status: "completed",
          conclusion: i === 2 ? "cancelled" : "success",
          durationMs: 20_000,
          project: "packages/integration"
        }
      ]
    }))
    writeFileSync(
      join(corpusDir, "gh-runs", "Effect-TS__effect.jsonl"),
      `${runs.map((r) => JSON.stringify(r)).join("\n")}\n`
    )

    // A project with no usable schedule must retain every excluded run.
    writeFileSync(
      join(corpusDir, "gh-runs", "wevm__viem.jsonl"),
      JSON.stringify({ ...runs[2], repo: "wevm/viem" }) + "\n"
    )
    const corpusPath = join(corpusDir, "predictive-repos.json")
    writeFileSync(
      corpusPath,
      JSON.stringify([
        {
          repo: "Effect-TS/effect",
          commit: hex40(12),
          workflowId: 777,
          runIds: Array.from({ length: 12 }, (_, i) => i + 1),
          fastSubset: true
        },
        { repo: "wevm/viem", commit: hex40(3), workflowId: 777, runIds: [3], fastSubset: true }
      ])
    )

    const outA = join(dir, "run-a")
    const outB = join(dir, "run-b")
    const exitA = await runFlow(
      {
        out: outA,
        corpus: corpusPath,
        mode: "historical-replay",
        scope: "fast",
        seed: 20261215,
        skipBuild: true
      },
      "predictive-bench-run-a"
    )
    assert.ok(Exit.isSuccess(exitA), JSON.stringify(Exit.isFailure(exitA) ? exitA.cause : undefined))

    const reportA = readReport(outA)
    assert.equal(reportA.schemaVersion, "predictive-ci-benchmark/v1")
    assert.equal(reportA.certification.eligible, false)
    assert.equal(reportA.certification.status, "preview-only")
    assert.equal(reportA.certification.liveRequiredChecksMandatory, true)
    assert.equal(reportA.aggregate.totalRawRuns, 13)
    assert.equal(reportA.repos.length, 2)
    assert.equal(reportA.aggregate.repositoriesEvaluated, 1)
    assert.equal(reportA.aggregate.totalIncludedRuns, 11)
    assert.equal(reportA.aggregate.totalExcludedRuns, 2)
    assert.ok(existsSync(join(outA, "summary.md")))
    assert.ok(existsSync(join(outA, "exclusions.json")))
    const receipt = JSON.parse(readFileSync(join(outA, "build-receipt.json"), "utf8"))
    assert.equal(receipt.benchmarkCode, "source")
    assert.equal(receipt.inputSha256.compiledHistory, null)
    assert.match(receipt.predictorSha256, /^[0-9a-f]{64}$/)
    if (receipt.smithersCommit === "unknown") assert.equal(receipt.dirty, null)

    // Second run comparing against first must be repeatable across deterministic metrics & gate statuses.
    const exitB = await runFlow(
      {
        out: outB,
        corpus: corpusPath,
        mode: "historical-replay",
        scope: "fast",
        seed: 20261215,
        skipBuild: true,
        compareWith: join(outA, "report.json")
      },
      "predictive-bench-run-b"
    )
    assert.ok(Exit.isSuccess(exitB), JSON.stringify(Exit.isFailure(exitB) ? exitB.cause : undefined))
    const reportB = readReport(outB)
    assert.match(reportA.reportDigest, /^[0-9a-f]{64}$/)
    assert.match(reportB.reportDigest, /^[0-9a-f]{64}$/)
    assert.equal(reportB.corpusDigest, reportA.corpusDigest)
    assert.equal(reportB.certification.eligible, reportA.certification.eligible)
    assert.equal(reportB.certification.status, reportA.certification.status)
    assert.equal(reportB.certification.liveRequiredChecksMandatory, reportA.certification.liveRequiredChecksMandatory)
    assert.equal(reportB.certification.claimTier, reportA.certification.claimTier)
    assert.equal(reportB.certification.passedHardGates, reportA.certification.passedHardGates)
    assert.equal(reportB.certification.totalHardGates, reportA.certification.totalHardGates)
    assert.deepEqual(reportB.aggregate.pooledRecall, reportA.aggregate.pooledRecall)
    assert.deepEqual(
      reportB.repos.map((r) => ({
        repo: r.repo,
        recall: r.recall,
        ranking: r.rankingDiagnostics,
        exclusions: r.exclusions
      })),
      reportA.repos.map((r) => ({
        repo: r.repo,
        recall: r.recall,
        ranking: r.rankingDiagnostics,
        exclusions: r.exclusions
      }))
    )
    assert.deepEqual(
      reportB.hardGates.map((g) => [g.id, g.status]),
      reportA.hardGates.map((g) => [g.id, g.status])
    )
    const cmp = compareBenchmarkReports(reportA, reportB)
    assert.deepEqual(JSON.parse(readFileSync(join(outB, "comparison.json"), "utf8")), cmp)
    assert.equal(cmp.comparable, true)
    assert.equal(
      cmp.gates.filter(
        (g) =>
          (g.id === "actual_regression_recall" ||
            g.id === "critical_regression_recall" ||
            g.id === "multi_repo_independent_evidence") &&
          g.direction === "regressed"
      ).length,
      0
    )
  })
})

test("refuses forbidden eliza repos and refuses self-local host execution for third-party repos", async () => {
  await withTempFixture(async (dir) => {
    const elizaCorpus = join(dir, "eliza.json")
    writeFileSync(
      elizaCorpus,
      JSON.stringify([{ repo: "elizaOS/eliza", commit: hex40(1), workflowId: 1, runIds: [1] }])
    )
    const elizaExit = await runFlow(
      { out: join(dir, "out-eliza"), corpus: elizaCorpus, skipBuild: true },
      "predictive-bench-eliza"
    )
    assert.ok(Exit.isFailure(elizaExit))

    const thirdPartyCorpus = join(dir, "third-party.json")
    writeFileSync(
      thirdPartyCorpus,
      JSON.stringify([{ repo: "wevm/viem", commit: hex40(1), workflowId: 1, runIds: [1] }])
    )
    const hostExit = await runFlow(
      {
        out: join(dir, "out-host"),
        corpus: thirdPartyCorpus,
        mode: "fresh-paired",
        backend: "self-local" as "container",
        skipBuild: true
      },
      "predictive-bench-host-refuse"
    )
    assert.ok(Exit.isFailure(hostExit))
  })
})
