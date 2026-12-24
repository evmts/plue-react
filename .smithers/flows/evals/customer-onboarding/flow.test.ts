/**
 * End-to-end tests for the dogfooded `evals/customer-onboarding` Smithers flow:
 *   - 3-stage durable DAG structure with 10-repo parallel `Node.all` fan-out
 *   - Full Wave 1 (10 repos) dry-run execution: scorecard validation,
 *     pooled P50/Mean/P95, ranked False Cache Miss aggregation, `default-10`
 *     promotion suggestions, Markdown summary table, and Review-App/R2 feed
 *   - `--tier default-10` selection and multi-round bounded concurrency (`4+4+2`)
 *   - Durable per-repo checkpoint resume after simulated mid-flight crash
 *   - `smithers-cloud` & `cfbox` dispatch contracts, budget ceiling refusal,
 *     and single-repo crash isolation
 *   - Hard security guardrails: zero `eliza`/`elizaOS`, zero decommissioned
 *     Latitude hosts (`nyc-01`, `nyc-02`, `64.34.80.163`, `160.202.128.229`)
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { FlowEngine } from "@smthrs/engine"
import { Action, Graph, Interpreter } from "@smthrs/flow"
import * as Discovery from "@smthrs/registry/Discovery"
import * as Executable from "@smthrs/registry/Executable"
import { Effect, Exit, FileSystem, Layer, Path } from "effect"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { validateScorecard } from "../../../../packages/ci/evals/customer-onboarding/schema.ts"
import CustomerOnboardingFlow, { EvaluateWave, layerWith, type Request, type WaveRunResult } from "./flow.ts"
import {
  buildCfboxArgv,
  checkpointPathForRepo,
  defaultCorpusPath,
  defaultRepoRoot,
  defaultRuntimeExecutor,
  type EvalRuntimeExecutor,
  LINUX_CONTAINER_EVAL_SCRIPT,
  pilotReport,
  prepareWaveSelection,
  runDryRunEvaluation
} from "./runtime.ts"

const repoRoot = defaultRepoRoot()

const runFlow = (
  payload: typeof Request.Type,
  executionId: string,
  options: {
    readonly executor?: EvalRuntimeExecutor
    readonly environment?: Readonly<Record<string, string | undefined>>
  } = {}
) =>
  Effect.runPromiseExit(
    CustomerOnboardingFlow.execute(payload, { executionId }).pipe(
      Effect.provide(
        Interpreter.layerWithImplementations(
          CustomerOnboardingFlow,
          layerWith({
            executor: options.executor ?? defaultRuntimeExecutor,
            repoRoot,
            environment: options.environment ?? {}
          })
        ).pipe(
          Layer.provideMerge(FlowEngine.layerMemory),
          Layer.provideMerge(NodeCrypto.layer)
        )
      )
    )
  )

const withTempDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "smithers-customer-onboarding-flow-"))
  try {
    await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const expectSuccess = (exit: Exit.Exit<typeof WaveRunResult.Type, unknown>): typeof WaveRunResult.Type => {
  assert.ok(Exit.isSuccess(exit), JSON.stringify(Exit.isFailure(exit) ? exit.cause : undefined))
  return exit.value
}

test("graph builds Stage 1 SelectWave and Stage 2 10-repo parallel Node.all fan-out", async () => {
  await withTempDir(async (dir) => {
    const topNodes = [...Graph.nodes(Graph.build(CustomerOnboardingFlow, { wave: 1, runtime: "dry-run", outDir: dir }))]
    const topActions = topNodes
      .filter((node) => node.kind === "ActionCall")
      .map((node) => (node.ast as { action: string }).action)
    assert.deepEqual(topActions, ["evals/customer-onboarding/select-wave"])

    const selection = prepareWaveSelection({ wave: 1, runtime: "dry-run", outDir: dir }, repoRoot, {})
    assert.equal(selection.repos.length, 10)

    const waveNodes = [...Graph.nodes(Graph.build(EvaluateWave, { selection, offset: 0, completed: [] }))]
    const evaluateCalls = waveNodes
      .filter((node) => node.kind === "ActionCall")
      .map((node) => (node.ast as { action: string }).action)
    assert.equal(
      evaluateCalls.filter((name) => name === "evals/customer-onboarding/evaluate-repo").length,
      10
    )
    assert.ok(evaluateCalls.includes("evals/customer-onboarding/merge-batch"))
    assert.ok(evaluateCalls.includes("evals/customer-onboarding/aggregate-and-publish"))
    assert.ok(waveNodes.some((node) => node.kind === "All"))
  })
})

test("runs full Wave 1 (10 repos) end-to-end in dry-run mode with scorecard validation and Review-App feed", async () => {
  await withTempDir(async (dir) => {
    const outDir = join(dir, "wave-1")
    const result = expectSuccess(
      await runFlow({ wave: 1, runtime: "dry-run", outDir }, "customer-onboarding-wave-1-dry-run")
    )

    assert.equal(result.runtime, "dry-run")
    assert.equal(result.repoCount, 10)
    assert.equal(result.validReportCount, 10)
    assert.equal(result.invalidReportCount, 0)
    assert.equal(result.resumedFromCheckpointCount, 0)
    assert.equal(result.totalCloudCostMicroUsd, 0)
    assert.equal(result.repoRuns.length, 10)
    assert.equal(result.promotedDefault10Repos.length, 10)
    assert.ok(result.topFalseCacheMissCategories.length > 0, "dry-run exercises False Cache Miss aggregation")
    assert.ok(result.pooled.baselineP50Ms > result.pooled.smithersP50Ms)
    assert.ok(result.pooled.pooledSpeedupPct > 0)
    assert.equal(result.pooled.comparison.measuredRepos, 0)
    assert.equal(result.pooled.comparison.medianRepoSpeedup, null)

    for (const repoRun of result.repoRuns) {
      assert.equal(repoRun.status, "ok")
      assert.equal(repoRun.scorecardValid, true)
      assert.deepEqual(repoRun.violations, [])
      assert.equal(validateScorecard(repoRun.report).valid, true)
      assert.equal(repoRun.completedStages.length, 6)
      assert.ok(existsSync(checkpointPathForRepo(outDir, repoRun.repo)))
    }

    // Verify emitted artifacts ready for demos/review-app & R2.
    assert.ok(existsSync(join(outDir, "plan.json")))
    assert.ok(existsSync(result.summaryJsonPath))
    assert.ok(existsSync(result.summaryMarkdownPath))
    assert.ok(existsSync(result.reportsJsonlPath))
    assert.ok(existsSync(result.reviewAppFeedPath))

    const markdown = readFileSync(result.summaryMarkdownPath, "utf8")
    assert.match(markdown, /## Per-Repo Scorecard & Telemetry/)
    assert.match(markdown, /## Top Recurring False Cache Miss Categories/)
    assert.match(markdown, /## Auto-Promoted `default-10` Hardest Repos/)
    assert.match(markdown, /smithersai\/smithers/)

    const feed = JSON.parse(readFileSync(result.reviewAppFeedPath, "utf8")) as {
      readonly kind: string
      readonly kpis: { readonly repoCount: number; readonly validReports: number }
      readonly r2Objects: ReadonlyArray<{ readonly sha256: string; readonly immutableKey: string }>
    }
    assert.equal(feed.kind, "customer-onboarding-eval-wave")
    assert.equal(feed.kpis.repoCount, 10)
    assert.equal(feed.kpis.validReports, 10)
    assert.equal(feed.r2Objects.length, 3)
    for (const obj of feed.r2Objects) {
      assert.match(obj.sha256, /^[0-9a-f]{64}$/)
      assert.ok(obj.immutableKey.startsWith("evals/customer-onboarding/wave-1/sha256/"))
    }
  })
})

test("supports tier=default-10 selection and multi-round bounded concurrency fan-out", async () => {
  await withTempDir(async (dir) => {
    const outDir = join(dir, "default-10-chunked")
    const result = expectSuccess(
      await runFlow(
        { tier: "default-10", runtime: "dry-run", concurrency: 4, outDir },
        "customer-onboarding-default-10-concurrency-4"
      )
    )

    assert.equal(result.repoCount, 10)
    assert.equal(result.validReportCount, 10)
    assert.ok(result.repoRuns.every((run) => run.ciTier === "default-10"))
    assert.equal(new Set(result.repoRuns.map((run) => run.repo)).size, 10)
  })
})

test("resumes mid-flight from durable per-repo checkpoints without re-running completed repos", async () => {
  await withTempDir(async (dir) => {
    const outDir = join(dir, "resume-wave-1")
    const first = expectSuccess(
      await runFlow({ wave: 1, runtime: "dry-run", outDir, resume: true }, "resume-initial-pass")
    )
    assert.equal(first.resumedFromCheckpointCount, 0)

    // Delete 4 checkpoints to simulate a pause/crash after 6/10 repos settled.
    const unfinished = first.repoRuns.slice(6).map((r) => r.repo)
    for (const repo of unfinished) {
      unlinkSync(checkpointPathForRepo(outDir, repo))
    }

    const executedOnResume: Array<string> = []
    const trackingExecutor: EvalRuntimeExecutor = {
      run: async (input) => {
        executedOnResume.push(input.task.repo)
        return runDryRunEvaluation(input)
      }
    }

    const second = expectSuccess(
      await runFlow(
        { wave: 1, runtime: "dry-run", outDir, resume: true },
        "resume-second-pass",
        { executor: trackingExecutor }
      )
    )

    assert.equal(second.repoCount, 10)
    assert.equal(second.resumedFromCheckpointCount, 6)
    assert.deepEqual([...executedOnResume].sort(), [...unfinished].sort())
    assert.equal(second.repoRuns.filter((r) => r.resumedFromCheckpoint).length, 6)
    assert.equal(second.repoRuns.filter((r) => !r.resumedFromCheckpoint).length, 4)
  })
})

test("dispatches smithers-cloud with budget guardrails, isolates single-repo crash, and builds safe cfbox argv", async () => {
  await withTempDir(async (dir) => {
    const outDir = join(dir, "cloud-mock")
    const seenRequestIds: Array<string> = []
    const cloudMockExecutor: EvalRuntimeExecutor = {
      run: async (input) => {
        seenRequestIds.push(input.requestId)
        if (input.task.repo === "wevm/viem") {
          throw new Error("Simulated transient container exit 137")
        }
        const dry = runDryRunEvaluation(input)
        return {
          ...dry,
          cloudCostMicroUsd: 24_500,
          elapsedMs: 120_000
        }
      }
    }

    const result = expectSuccess(
      await runFlow(
        {
          wave: 1,
          runtime: "smithers-cloud",
          concurrency: 10,
          maxDurationMinutes: 15,
          maxBudgetMicroUsd: 1_000_000,
          cloudSandboxId: "cloud-28cf91b1-10ce-4213-9155-0f46aaadfd1e",
          cloudApiOrigin: "https://smithers.sh",
          outDir
        },
        "customer-onboarding-cloud-mock",
        { executor: cloudMockExecutor }
      )
    )

    assert.equal(result.repoCount, 10)
    assert.equal(seenRequestIds.length, 10)
    assert.ok(seenRequestIds.every((id) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)))

    // Failed repo gets an honest 1/5 broken scorecard without aborting sibling repos.
    const crashed = result.repoRuns.find((r) => r.repo === "wevm/viem")
    assert.ok(crashed !== undefined)
    assert.equal(crashed.status, "crashed")
    assert.equal(crashed.report.crashed, true)
    assert.equal(crashed.report.verdict, "broken")
    assert.equal(crashed.cappedScore, 1)
    assert.equal(crashed.scorecardValid, true)
    assert.equal(result.repoRuns.filter((r) => r.status === "ok").length, 9)
    assert.equal(result.totalCloudCostMicroUsd, 9 * 24_500)

    // Tight maxBudgetMicroUsd fails closed before launching any Cloud forks.
    const overBudget = await runFlow(
      {
        wave: 1,
        runtime: "smithers-cloud",
        maxDurationMinutes: 15,
        maxBudgetMicroUsd: 10_000,
        outDir: join(dir, "over-budget")
      },
      "customer-onboarding-over-budget"
    )
    assert.ok(Exit.isFailure(overBudget))

    // Verify cfbox argv uses fixed arguments and never forwards host secrets via --env-pass.
    const selection = prepareWaveSelection({ wave: 1, runtime: "cfbox", outDir: join(dir, "cfbox-plan") }, repoRoot, {})
    const argv = buildCfboxArgv(selection.config, selection.repos[0]!, "512ce906-c3c5-490b-b07f-82165b05eb00")
    assert.equal(argv[0], "ssh")
    assert.ok(argv.includes("~/.vibe-orch/bin/cfbox"))
    assert.ok(argv.includes("run"))
    assert.ok(!argv.includes("--env-pass"), "cfbox dispatch must never pass host secrets via --env-pass")
    assert.ok(!argv.some((arg) => /nyc-01|nyc-02|eliza/i.test(arg)))
  })
})

test("enforces hard zero-eliza and zero-Latitude security guardrails", async () => {
  await withTempDir(async (dir) => {
    const rawCorpus = JSON.parse(readFileSync(defaultCorpusPath(repoRoot), "utf8")) as {
      waves: Array<{ wave: number; repos: Array<string> }>
      repos: Array<{ repo: string; wave: number }>
    }
    const poisoned = structuredClone(rawCorpus)
    const oldSlug = poisoned.repos[0]!.repo
    poisoned.repos[0]!.repo = "elizaOS/eliza"
    const wave1 = poisoned.waves.find((w) => w.wave === 1)!
    wave1.repos = wave1.repos.map((r) => (r === oldSlug ? "elizaOS/eliza" : r))
    const poisonedPath = join(dir, "poisoned-corpus.json")
    writeFileSync(poisonedPath, JSON.stringify(poisoned))

    const elizaExit = await runFlow(
      { wave: 1, runtime: "dry-run", corpusPath: poisonedPath, outDir: join(dir, "out-eliza") },
      "customer-onboarding-refuse-eliza"
    )
    assert.ok(Exit.isFailure(elizaExit), "elizaOS/eliza corpus must be refused")

    for (const forbiddenHost of ["nyc-01", "nyc-02", "64.34.80.163", "160.202.128.229"]) {
      const hostExit = await runFlow(
        {
          wave: 1,
          runtime: "cfbox",
          cfboxHost: forbiddenHost,
          outDir: join(dir, `out-${forbiddenHost.replace(/\./g, "-")}`)
        },
        `customer-onboarding-refuse-${forbiddenHost}`
      )
      assert.ok(Exit.isFailure(hostExit), `decommissioned Latitude host ${forbiddenHost} must be refused`)
    }

    const originExit = await runFlow(
      {
        wave: 1,
        runtime: "smithers-cloud",
        cloudApiOrigin: "http://evil.example.com",
        outDir: join(dir, "out-http-origin")
      },
      "customer-onboarding-refuse-insecure-origin"
    )
    assert.ok(Exit.isFailure(originExit), "non-loopback plain http cloudApiOrigin must be refused")
  })
})

test("flow is discovered and loads cleanly as a self-contained module flow via @smthrs/registry", async () => {
  const evalsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
  const loaded = await Effect.runPromise(
    Effect.gen(function*() {
      const discovery = Discovery.make(yield* FileSystem.FileSystem, yield* Path.Path)
      const scan = yield* discovery.scan({ source: "project", root: evalsDir, naming: "path" })
      const descriptor = scan.entries.find((entry) => entry.name === "evals/customer-onboarding")
      assert.ok(descriptor !== undefined, "evals/customer-onboarding must be discovered")
      assert.equal(descriptor.modelInvocable, false)
      assert.equal(descriptor.body._tag, "Module")
      const executable = yield* Executable.fromDescriptor(descriptor, { delegates: [] })
      return executable
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, FlowEngine.layerMemory, Action.layerImplementations))
    )
  )
  assert.equal(loaded.delegate, undefined)
})

test("measures a real pilot separately from simulated ratings and rejects incomplete evidence", async () => {
  await withTempDir(async (dir) => {
    const selection = prepareWaveSelection({ wave: 1, runtime: "cfbox", outDir: dir }, repoRoot, {})
    const task = selection.repos[0]!
    assert.equal(selection.config.commitsToMeasure, 1)
    const argv = buildCfboxArgv(selection.config, task, "abcdef1234")
    assert.ok(argv.includes("EVAL_COMMITS=1"))
    assert.ok(!argv.includes("/tmp"))
    assert.ok(!argv.includes(LINUX_CONTAINER_EVAL_SCRIPT))
    assert.throws(() => buildCfboxArgv({ ...selection.config, cfboxHost: "-invalid" }, task, "abcdef1234"))
    const plan = LINUX_CONTAINER_EVAL_SCRIPT.indexOf("\"apply\", \"--check\"")
    const pilot = LINUX_CONTAINER_EVAL_SCRIPT.indexOf("const pilot = replay(1)")
    assert.ok(plan > 0 && plan < pilot && pilot < LINUX_CONTAINER_EVAL_SCRIPT.indexOf(" : replay(count)"))
    const onboarding = { checkoutMs: 10, installMs: 25, planReadyMs: 30, firstVerifiedMs: 60 }
    const pair = { commit: "a".repeat(40), baseline: 5, smithers: 10, hits: 1, ran: 1, misses: [] }
    const raw = { repo: task.repo, targets: 2, onboarding, pairs: [pair] }
    const parsed = pilotReport(JSON.stringify(raw), task, 1)
    assert.deepEqual(parsed.metrics.onboarding, onboarding)
    assert.equal(parsed.metrics.cacheHitRatePct, 50)
    assert.equal(parsed.metrics.speedupPct, -100)
    assert.equal(parsed.score1to5, 2)
    assert.throws(() => pilotReport(JSON.stringify(raw), task, 2))
    assert.throws(() => pilotReport(JSON.stringify({ ...raw, pairs: [pair, pair] }), task, 2))
    assert.throws(() => pilotReport(JSON.stringify({ ...raw, targets: 0 }), task, 1))
    assert.throws(() => pilotReport(JSON.stringify({ ...raw, onboarding: null }), task, 1))
  })
})
