/**
 * `evals/customer-onboarding`: dogfooded durable Smithers workflow that runs
 * our 100-repo Customer-Persona Onboarding Eval Waves (`10 repos at a time`)
 * on Smithers CI Cloud, Cloudflare Sandboxes (`cfbox`), or deterministic
 * `dry-run` contract mode.
 *
 * Three durable stages:
 *   1. `SelectWave`          — loads `corpus-100.json`, enforces zero-eliza /
 *                              zero-Latitude / Cloud budget guardrails, and
 *                              generates per-repo zero-knowledge prompts.
 *   2. `EvaluateWave`        — fans out up to `concurrency` (default 10)
 *                              parallel durable `EvaluateRepo` nodes via
 *                              `Node.all`, checkpointing each repo atomically
 *                              so mid-flight restarts skip completed repos.
 *   3. `AggregateAndPublish` — aggregates wave scores, pooled P50/Mean/P95,
 *                              ranked False Cache Misses, `default-10`
 *                              promotions, and emits Markdown + JSON + R2 /
 *                              `demos/review-app` artifacts.
 *
 * ```sh
 * smthrs flow start evals/customer-onboarding --data '{"wave": 1}'
 * smthrs flow start evals/customer-onboarding --data '{"wave": 1, "runtime": "cfbox"}'
 * smthrs flow start evals/customer-onboarding --data '{"wave": 1, "runtime": "dry-run"}'
 * ```
 *
 * @since 1.0.0
 */
import { Action, Flow } from "@smthrs/flow"
import * as Fault from "@smthrs/flow/Fault"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  CI_TIERS,
  CUSTOMER_VERDICTS,
  FALSE_CACHE_MISS_CATEGORIES,
  PACKAGE_MANAGERS,
  RECOMMENDED_ACTIONS,
  SCORES_1_TO_5,
  validateScorecard,
  WAVE_NUMBERS
} from "../../../../packages/ci/evals/customer-onboarding/schema.ts"
import {
  aggregateAndWriteWaveArtifacts,
  assertSafeHost,
  assertSafeRepo,
  buildCrashReport,
  CFBOX_CPUS,
  CFBOX_IMAGES,
  defaultRepoRoot,
  defaultRuntimeExecutor,
  EVAL_RUNTIMES,
  type EvalRuntimeExecutor,
  formatRepoProgressLine,
  formatUsdFromMicroUsd,
  persistRepoArtifacts,
  prepareWaveSelection,
  readValidCheckpoint,
  REPO_PIPELINE_STAGES,
  type RepoEvalExecution,
  sanitizeSlotKey
} from "./runtime.ts"

const WaveNumberSchema = Schema.Literals(WAVE_NUMBERS)
const CiTierSchema = Schema.Literals(CI_TIERS)
const RuntimeSchema = Schema.Literals(EVAL_RUNTIMES)
const CfboxImageSchema = Schema.Literals(CFBOX_IMAGES)
const CfboxCpuSchema = Schema.Literals(CFBOX_CPUS)
const PackageManagerSchema = Schema.Literals(PACKAGE_MANAGERS)
const VerdictSchema = Schema.Literals(CUSTOMER_VERDICTS)
const ScoreSchema = Schema.Literals(SCORES_1_TO_5)
const FalseCacheMissCategorySchema = Schema.Literals(FALSE_CACHE_MISS_CATEGORIES)
const RecommendedActionSchema = Schema.Literals(RECOMMENDED_ACTIONS)
const PipelineStageSchema = Schema.Literals(REPO_PIPELINE_STAGES)

/**
 * Clean, minimal declarative configuration for launching a Customer-Persona
 * Onboarding Eval wave. Every field has a sane default so launching Wave 1 is
 * simply `{"wave": 1}`.
 *
 * @since 1.0.0
 * @category models
 */
export const Request = Schema.Struct({
  /** Wave number (`1..10`). Defaults to `1` when `tier` is omitted. */
  wave: Schema.optionalKey(WaveNumberSchema),
  /** Optional CI tier filter (`"default-10"` or `"triggered-90"`). */
  tier: Schema.optionalKey(CiTierSchema),
  /** Execution target (`"smithers-cloud"` | `"cfbox"` | `"dry-run"`). Default: `"smithers-cloud"`. */
  runtime: Schema.optionalKey(RuntimeSchema),
  /** Parallel fan-out width per round (`1..10`). Default: `10`. */
  concurrency: Schema.optionalKey(Schema.Int),
  /** Overall wave wall-clock budget in minutes (`1..240`). Default: `60`. */
  maxDurationMinutes: Schema.optionalKey(Schema.Int),
  /** Maximum Cloud spend reservation in micro-USD (default: `1_000_000` = $1.00). */
  maxBudgetMicroUsd: Schema.optionalKey(Schema.Int),
  /** Reuse durable per-repo checkpoints across pauses/restarts (default: `true`). */
  resume: Schema.optionalKey(Schema.Boolean),
  /** Output directory for checkpoints, JSON reports, Markdown summary, and Review-App feed. */
  outDir: Schema.optionalKey(Schema.NonEmptyString),
  /** Override path to `corpus-100.json`. */
  corpusPath: Schema.optionalKey(Schema.NonEmptyString),
  /** Measured commits per repository during Linux replay (default: `1` after warmup). */
  commitsToMeasure: Schema.optionalKey(Schema.Int),
  /** Evaluator persona agent identifier (default: `"codex-astra"`). */
  evaluatorAgent: Schema.optionalKey(Schema.NonEmptyString),
  /** Published `smithers-ci` package spec (defaults to the public install). */
  smithersCiPackage: Schema.optionalKey(Schema.NonEmptyString),
  /** Smithers CI Cloud fork `sandboxId` (falls back to `SMITHERS_CLOUD_SANDBOX_ID`). */
  cloudSandboxId: Schema.optionalKey(Schema.NonEmptyString),
  /** Smithers Cloud API origin override (falls back to `SMITHERS_API_ORIGIN`). */
  cloudApiOrigin: Schema.optionalKey(Schema.NonEmptyString),
  /** MacBook Pro SSH host for `cfbox` dispatch (refuses Latitude hosts). */
  cfboxHost: Schema.optionalKey(Schema.NonEmptyString),
  /** Cloudflare Sandbox image for `cfbox` runtime (default: `"node26"`). */
  cfboxImage: Schema.optionalKey(CfboxImageSchema),
  /** vCPUs per Cloudflare Sandbox (`1 | 2 | 4`, default: `4`). */
  cfboxCpu: Schema.optionalKey(CfboxCpuSchema)
})

/**
 * Typed failure for configuration, security guardrail, budget, or corpus errors.
 *
 * @since 1.0.0
 * @category errors
 */
export class EvalFlowError extends Schema.TaggedError<EvalFlowError>()("evals/CustomerOnboardingError", {
  detail: Schema.String
}) {
  override get message() {
    return this.detail
  }
}
Fault.register("evals/CustomerOnboardingError", "user")

const ResolvedConfigSchema = Schema.Struct({
  wave: Schema.NullOr(WaveNumberSchema),
  tier: Schema.NullOr(CiTierSchema),
  runtime: RuntimeSchema,
  concurrency: Schema.Int,
  maxDurationMinutes: Schema.Int,
  maxBudgetMicroUsd: Schema.Int,
  resume: Schema.Boolean,
  outDir: Schema.NonEmptyString,
  corpusPath: Schema.NonEmptyString,
  commitsToMeasure: Schema.Int,
  evaluatorAgent: Schema.NonEmptyString,
  smithersCiPackage: Schema.NonEmptyString,
  cloudSandboxId: Schema.NullOr(Schema.NonEmptyString),
  cloudApiOrigin: Schema.NullOr(Schema.NonEmptyString),
  cfboxHost: Schema.NonEmptyString,
  cfboxImage: CfboxImageSchema,
  cfboxCpu: CfboxCpuSchema
})

const PlannedRepoSchema = Schema.Struct({
  repo: Schema.NonEmptyString,
  wave: WaveNumberSchema,
  ciTier: CiTierSchema,
  workflow: Schema.NonEmptyString,
  packageManager: PackageManagerSchema,
  stack: Schema.Array(Schema.String),
  difficultyNotes: Schema.String,
  promptSha256: Schema.NonEmptyString,
  promptFile: Schema.NonEmptyString,
  estimatedReservationMicroUsd: Schema.Int,
  perRepoTimeoutSeconds: Schema.Int
})

/**
 * Output of Stage 1 (`SelectWave`): validated config, wave metadata, and
 * ordered repo dispatch descriptors with SHA-256 prompt digests.
 *
 * @since 1.0.0
 * @category models
 */
export const WaveSelection = Schema.Struct({
  config: ResolvedConfigSchema,
  waveName: Schema.NonEmptyString,
  waveFocus: Schema.String,
  estimatedTotalBudgetMicroUsd: Schema.Int,
  repos: Schema.Array(PlannedRepoSchema)
})

const CustomerEvalMetricsSchema = Schema.Struct({
  simulated: Schema.optionalKey(Schema.Boolean),
  onboarding: Schema.optionalKey(Schema.Struct({
    checkoutMs: Schema.Finite,
    installMs: Schema.Finite,
    planReadyMs: Schema.Finite,
    firstVerifiedMs: Schema.Finite
  })),
  baselineP50Ms: Schema.Finite,
  smithersP50Ms: Schema.Finite,
  baselineMeanMs: Schema.Finite,
  smithersMeanMs: Schema.Finite,
  baselineP95Ms: Schema.Finite,
  smithersP95Ms: Schema.Finite,
  speedupPct: Schema.Finite,
  cacheHitRatePct: Schema.Finite,
  mismatches: Schema.Int
})

const FalseCacheMissAutopsySchema = Schema.Struct({
  commitSha: Schema.String,
  editedPaths: Schema.Array(Schema.String),
  unexpectedlyReranTarget: Schema.String,
  rootCauseInput: Schema.String,
  category: FalseCacheMissCategorySchema
})

const CustomerEvalReportSchema = Schema.Struct({
  repo: Schema.NonEmptyString,
  wave: WaveNumberSchema,
  ciTier: CiTierSchema,
  evaluatorAgent: Schema.NonEmptyString,
  evaluatedAt: Schema.NonEmptyString,
  zeroTouch: Schema.Boolean,
  crashed: Schema.Boolean,
  manualHacksRequired: Schema.Boolean,
  verdict: VerdictSchema,
  score1to5: ScoreSchema,
  ecstatic: Schema.Boolean,
  willingToPayMonthlyUsd: Schema.Finite,
  metrics: CustomerEvalMetricsSchema,
  falseCacheMissAutopsy: Schema.Array(FalseCacheMissAutopsySchema),
  recommendedAction: RecommendedActionSchema,
  actionSummary: Schema.String,
  frictionNotes: Schema.optionalKey(Schema.Array(Schema.String)),
  highlights: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * Per-repo durable execution outcome returned by `EvaluateRepo`.
 *
 * @since 1.0.0
 * @category models
 */
export const RepoEvalRun = Schema.Struct({
  repo: Schema.NonEmptyString,
  wave: WaveNumberSchema,
  ciTier: CiTierSchema,
  runtime: RuntimeSchema,
  status: Schema.Literals(["ok", "crashed"]),
  resumedFromCheckpoint: Schema.Boolean,
  elapsedMs: Schema.Finite,
  cloudCostMicroUsd: Schema.Int,
  promptSha256: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  completedStages: Schema.Array(PipelineStageSchema),
  scorecardValid: Schema.Boolean,
  cappedScore: ScoreSchema,
  violations: Schema.Array(Schema.String),
  report: CustomerEvalReportSchema,
  errorMessage: Schema.NullOr(Schema.String)
})

const FalseCacheMissCategorySummarySchema = Schema.Struct({
  category: FalseCacheMissCategorySchema,
  count: Schema.Int,
  sharePct: Schema.Finite,
  affectedRepos: Schema.Array(Schema.String),
  sampleRootCauses: Schema.Array(Schema.String)
})

const PooledLatencyMetricsSchema = Schema.Struct({
  comparison: Schema.Struct({
    measuredRepos: Schema.Int,
    unqualifiedRepos: Schema.Int,
    slowerRepos: Schema.Int,
    unchangedRepos: Schema.Int,
    atLeast10xRepos: Schema.Int,
    medianRepoSpeedup: Schema.NullOr(Schema.Finite),
    onboarding: Schema.Struct({
      repos: Schema.Int,
      checkoutP50Ms: Schema.NullOr(Schema.Finite),
      installP50Ms: Schema.NullOr(Schema.Finite),
      planReadyP50Ms: Schema.NullOr(Schema.Finite),
      firstVerifiedP50Ms: Schema.NullOr(Schema.Finite)
    })
  }),
  baselineP50Ms: Schema.Finite,
  smithersP50Ms: Schema.Finite,
  baselineMeanMs: Schema.Finite,
  smithersMeanMs: Schema.Finite,
  baselineP95Ms: Schema.Finite,
  smithersP95Ms: Schema.Finite,
  pooledSpeedupPct: Schema.Finite,
  meanCacheHitRatePct: Schema.Finite
})

/**
 * Final durable output of the `evals/customer-onboarding` workflow.
 *
 * @since 1.0.0
 * @category models
 */
export const WaveRunResult = Schema.Struct({
  waveName: Schema.NonEmptyString,
  runtime: RuntimeSchema,
  outDir: Schema.NonEmptyString,
  repoCount: Schema.Int,
  validReportCount: Schema.Int,
  invalidReportCount: Schema.Int,
  resumedFromCheckpointCount: Schema.Int,
  zeroTouch4To5RatePct: Schema.Finite,
  ecstatic5RatePct: Schema.Finite,
  buyOrUseRatePct: Schema.Finite,
  meanScore1to5: Schema.Finite,
  totalElapsedMs: Schema.Finite,
  totalCloudCostMicroUsd: Schema.Int,
  pooled: PooledLatencyMetricsSchema,
  topFalseCacheMissCategories: Schema.Array(FalseCacheMissCategorySummarySchema),
  promotedDefault10Repos: Schema.Array(Schema.String),
  summaryJsonPath: Schema.NonEmptyString,
  summaryMarkdownPath: Schema.NonEmptyString,
  reportsJsonlPath: Schema.NonEmptyString,
  reviewAppFeedPath: Schema.NonEmptyString,
  repoRuns: Schema.Array(RepoEvalRun)
})

const EvaluateWaveCursor = Schema.Struct({
  selection: WaveSelection,
  offset: Schema.Int,
  completed: Schema.Array(RepoEvalRun)
})

const implementationVersion = "evals/customer-onboarding/v1"

/**
 * Stage 1: Load `corpus-100.json`, enforce security and Cloud budget guardrails,
 * select the target wave/tier, and emit per-repo prompts + `plan.json`.
 *
 * @since 1.0.0
 * @category actions
 */
export const SelectWave = Action.make("evals/customer-onboarding/select-wave", {
  implementationVersion,
  payload: Request,
  success: WaveSelection,
  error: EvalFlowError,
  nondeterministic: true
})

/**
 * Stage 2 (parallel per-repo node): Execute or resume one repo's isolated
 * onboarding evaluation (`clone` -> `inventory` -> `apply --check` ->
 * verified pilot and optional extended replay -> False Cache Miss Autopsy -> strict scorecard check).
 *
 * @since 1.0.0
 * @category actions
 */
export const EvaluateRepo = Action.make("evals/customer-onboarding/evaluate-repo", {
  implementationVersion,
  payload: {
    config: ResolvedConfigSchema,
    task: PlannedRepoSchema,
    slotIndex: Schema.Int,
    totalRepos: Schema.Int
  },
  success: RepoEvalRun,
  error: EvalFlowError,
  nondeterministic: true
})

/**
 * Stage 2b: Deterministically merge a settled `Node.all` batch into the
 * cumulative wave run array and emit batch progress telemetry.
 *
 * @since 1.0.0
 * @category actions
 */
export const MergeBatch = Action.make("evals/customer-onboarding/merge-batch", {
  implementationVersion,
  payload: {
    selection: WaveSelection,
    previous: Schema.Array(RepoEvalRun),
    batchKeys: Schema.Array(Schema.String),
    batch: Schema.Record(Schema.String, RepoEvalRun)
  },
  success: Schema.Array(RepoEvalRun),
  error: EvalFlowError
})

/**
 * Stage 3: Aggregate all repo reports via `aggregate.ts`, compute pooled
 * latency and ranked False Cache Misses, emit `default-10` promotions, and
 * write Markdown + JSON + R2/`demos/review-app` artifacts.
 *
 * @since 1.0.0
 * @category actions
 */
export const AggregateAndPublish = Action.make("evals/customer-onboarding/aggregate-and-publish", {
  implementationVersion,
  payload: {
    selection: WaveSelection,
    repoRuns: Schema.Array(RepoEvalRun)
  },
  success: WaveRunResult,
  error: EvalFlowError,
  nondeterministic: true
})

const failEval = (error: unknown): EvalFlowError =>
  new EvalFlowError({
    detail: error instanceof Error ? error.message : String(error)
  })

/**
 * Builds the action implementation layer with an injectable runtime executor,
 * repository root, and environment map (for deterministic testing and custom
 * Cloud / `cfbox` harnesses).
 *
 * @since 1.0.0
 * @category layers
 */
export const layerWith = (options: {
  readonly executor: EvalRuntimeExecutor
  readonly repoRoot: string
  readonly environment: Readonly<Record<string, string | undefined>>
}) =>
  Layer.mergeAll(
    SelectWave.toLayer(
      (request) =>
        Effect.try({
          try: () => prepareWaveSelection(request, options.repoRoot, options.environment),
          catch: failEval
        }).pipe(
          Effect.tap((selection) =>
            Effect.logInfo(
              `[evals/customer-onboarding] Selected ${selection.repos.length} repos for ${selection.waveName} ` +
                `(runtime=${selection.config.runtime}, concurrency=${selection.config.concurrency}, ` +
                `estBudget=${formatUsdFromMicroUsd(selection.estimatedTotalBudgetMicroUsd)}, ` +
                `cap=${formatUsdFromMicroUsd(selection.config.maxBudgetMicroUsd)}, resume=${
                  String(selection.config.resume)
                })`
            )
          )
        ),
      { implementationVersion }
    ),
    EvaluateRepo.toLayer(
      ({ config, slotIndex, task, totalRepos }) =>
        Effect.gen(function*() {
          // Re-verify hard security boundaries inside every parallel worker node.
          yield* Effect.try({
            try: () => {
              assertSafeRepo(task.repo)
              assertSafeHost("cfboxHost", config.cfboxHost)
            },
            catch: failEval
          })

          const cached = readValidCheckpoint(config.outDir, task, config)
          if (cached !== null) {
            yield* Effect.logInfo(formatRepoProgressLine(slotIndex, totalRepos, cached))
            return cached
          }

          const prompt = yield* Effect.try({
            try: () => readFileSync(task.promptFile, "utf8"),
            catch: failEval
          })

          const requestId = randomUUID().toLowerCase()
          const startedAt = Date.now()
          const outcome = yield* Effect.tryPromise({
            try: (signal) =>
              options.executor.run({
                config,
                task,
                prompt,
                requestId,
                signal,
                environment: options.environment
              }),
            catch: (cause) => cause
          }).pipe(
            Effect.map((result): RepoEvalExecution => {
              const validation = validateScorecard(result.report)
              return {
                repo: task.repo,
                wave: task.wave,
                ciTier: task.ciTier,
                runtime: config.runtime,
                status: result.report.crashed ? "crashed" : "ok",
                resumedFromCheckpoint: false,
                elapsedMs: result.elapsedMs,
                cloudCostMicroUsd: Math.round(result.cloudCostMicroUsd),
                promptSha256: task.promptSha256,
                requestId,
                completedStages: result.completedStages,
                scorecardValid: validation.valid,
                cappedScore: validation.cappedScore,
                violations: validation.violations.map((v) => `[${v.code}] ${v.message}`),
                report: result.report,
                errorMessage: null
              }
            }),
            Effect.catch((cause) => {
              const detail = cause instanceof Error ? cause.message : String(cause)
              const elapsedMs = Math.max(1, Date.now() - startedAt)
              const crashReport = buildCrashReport(task, config, detail)
              const validation = validateScorecard(crashReport)
              const failedRun: RepoEvalExecution = {
                repo: task.repo,
                wave: task.wave,
                ciTier: task.ciTier,
                runtime: config.runtime,
                status: "crashed",
                resumedFromCheckpoint: false,
                elapsedMs,
                cloudCostMicroUsd: 0,
                promptSha256: task.promptSha256,
                requestId,
                completedStages: [],
                scorecardValid: validation.valid,
                cappedScore: validation.cappedScore,
                violations: validation.violations.map((v) => `[${v.code}] ${v.message}`),
                report: crashReport,
                errorMessage: detail
              }
              return Effect.logWarning(
                `[evals/customer-onboarding] Repo ${task.repo} crashed (recorded honest 1/5 broken scorecard): ${detail}`
              ).pipe(Effect.as(failedRun))
            })
          )

          yield* Effect.try({
            try: () => persistRepoArtifacts(config.outDir, outcome),
            catch: failEval
          })
          yield* Effect.logInfo(formatRepoProgressLine(slotIndex, totalRepos, outcome))
          return outcome
        }),
      { implementationVersion }
    ),
    MergeBatch.toLayer(
      ({ batch, batchKeys, previous, selection }) =>
        Effect.try({
          try: () => {
            const orderedBatch: Array<typeof RepoEvalRun.Type> = []
            for (const key of batchKeys) {
              const entry = batch[key]
              if (entry === undefined) {
                throw new Error(`Missing parallel batch result for slot "${key}"`)
              }
              orderedBatch.push(entry)
            }
            return [...previous, ...orderedBatch]
          },
          catch: failEval
        }).pipe(
          Effect.tap((merged) =>
            Effect.logInfo(
              `[evals/customer-onboarding] Batch settled: ${merged.length}/${selection.repos.length} repos complete`
            )
          )
        ),
      { implementationVersion }
    ),
    AggregateAndPublish.toLayer(
      ({ repoRuns, selection }) =>
        Effect.try({
          try: () => {
            const published = aggregateAndWriteWaveArtifacts({
              waveName: selection.waveName,
              waveFocus: selection.waveFocus,
              config: selection.config,
              repoRuns
            })
            return {
              waveName: selection.waveName,
              runtime: selection.config.runtime,
              outDir: selection.config.outDir,
              repoCount: repoRuns.length,
              validReportCount: published.aggregate.validReports,
              invalidReportCount: published.aggregate.invalidReports,
              resumedFromCheckpointCount: published.resumedCount,
              zeroTouch4To5RatePct: published.aggregate.overallZeroTouch4To5RatePct,
              ecstatic5RatePct: published.aggregate.overallEcstatic5RatePct,
              buyOrUseRatePct: published.aggregate.overallBuyOrUseRatePct,
              meanScore1to5: published.aggregate.overallMeanScore1to5,
              totalElapsedMs: published.totalElapsedMs,
              totalCloudCostMicroUsd: published.totalCloudCostMicroUsd,
              pooled: published.aggregate.overallPooled,
              topFalseCacheMissCategories: published.aggregate.topFalseCacheMissCategories,
              promotedDefault10Repos: (published.aggregate.default10Promotion?.selectedDefault10 ?? []).map(
                (entry) => entry.repo
              ),
              summaryJsonPath: published.summaryJsonPath,
              summaryMarkdownPath: published.summaryMarkdownPath,
              reportsJsonlPath: published.reportsJsonlPath,
              reviewAppFeedPath: published.reviewAppFeedPath,
              repoRuns
            }
          },
          catch: failEval
        }).pipe(
          Effect.tap((result) =>
            Effect.logInfo(
              `[evals/customer-onboarding] Wave complete: ${result.waveName} | ` +
                `Zero-Touch 4-5/5=${result.zeroTouch4To5RatePct}% | Ecstatic 5/5=${result.ecstatic5RatePct}% | ` +
                `Mean=${result.meanScore1to5}/5 | Pooled P50=${result.pooled.pooledSpeedupPct}% | ` +
                `Cost=${formatUsdFromMicroUsd(result.totalCloudCostMicroUsd)} | Report=${result.summaryMarkdownPath}`
            )
          )
        ),
      { implementationVersion }
    )
  )

/**
 * Production action implementation layer bound to this checkout and host env.
 *
 * @since 1.0.0
 * @category layers
 */
export const layer = layerWith({
  executor: defaultRuntimeExecutor,
  repoRoot: defaultRepoRoot(),
  environment: process.env
})

type EvaluateWaveRequirements = Action.Requirement<
  typeof EvaluateRepo.name | typeof MergeBatch.name | typeof AggregateAndPublish.name
>

type EvaluateWaveFlow = Flow.Flow<
  "evals/customer-onboarding/evaluate-wave",
  typeof EvaluateWaveCursor,
  typeof WaveRunResult,
  typeof EvalFlowError,
  EvaluateWaveRequirements
>

/**
 * Stage 2 round flow: fans out up to `concurrency` (default 10) parallel
 * durable `EvaluateRepo` nodes via `Node.all`. When all repos in the wave or
 * tier have settled, transitions straight into Stage 3 (`AggregateAndPublish`).
 *
 * @since 1.0.0
 * @category flows
 */
export const EvaluateWave: EvaluateWaveFlow = Flow.make("evals/customer-onboarding/evaluate-wave", {
  payload: EvaluateWaveCursor,
  success: WaveRunResult,
  error: EvalFlowError,
  maxRounds: 100,
  body: Node.capture({ implementationVersion }, (cursor: typeof EvaluateWaveCursor.Type) => {
    const { completed, offset, selection } = cursor
    if (offset >= selection.repos.length) {
      return AggregateAndPublish.call({ selection, repoRuns: completed })
    }
    const batch = selection.repos.slice(offset, offset + selection.config.concurrency)
    const batchKeys: Array<string> = []
    const members: Record<
      string,
      Node.Node<typeof RepoEvalRun.Type, typeof EvalFlowError.Type, Action.Requirement<typeof EvaluateRepo.name>>
    > = {}
    for (let i = 0; i < batch.length; i += 1) {
      const task = batch[i]!
      const slotIndex = offset + i
      const key = `repo-${slotIndex}-${sanitizeSlotKey(task.repo)}`
      batchKeys.push(key)
      members[key] = EvaluateRepo.call({
        config: selection.config,
        task,
        slotIndex,
        totalRepos: selection.repos.length
      })
    }

    const nextOffset = offset + batch.length
    const isFinalBatch = nextOffset >= selection.repos.length

    const mergedBatch = Node.all(members).pipe(
      Node.bindPlanned(
        Node.capture({ implementationVersion, selection, completed, batchKeys }, (batchResults) =>
          MergeBatch.call({
            selection,
            previous: completed,
            batchKeys,
            batch: batchResults
          }))
      )
    )

    if (isFinalBatch) {
      return mergedBatch.pipe(
        Node.bindPlanned(
          Node.capture(
            { implementationVersion, selection },
            (merged) => AggregateAndPublish.call({ selection, repoRuns: merged })
          )
        )
      )
    }

    return mergedBatch.pipe(
      Node.bindPlanned(
        Node.capture(
          { implementationVersion, selection, nextOffset },
          (merged) => EvaluateWave.to({ selection, offset: nextOffset, completed: merged })
        )
      )
    )
  })
})

export default Flow.make("evals/customer-onboarding", {
  description:
    "Run a 10-repo Customer-Persona Onboarding Eval Wave in parallel on Smithers CI Cloud, Cloudflare Sandboxes (cfbox), or dry-run mode with durable per-repo checkpoints, False Cache Miss autopsies, and Review-App report publishing.",
  capabilities: [
    "fs:read:**",
    "fs:write:**",
    "net:post:**",
    "proc:spawn:ssh *"
  ],
  effects: { reads: ["**"], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  modelInvocable: false,
  payload: Request,
  success: WaveRunResult,
  error: EvalFlowError,
  body: Node.capture({ implementationVersion }, (request: typeof Request.Type) =>
    SelectWave.call(request).pipe(
      Node.bindPlanned(
        Node.capture({ implementationVersion }, (selection) =>
          EvaluateWave.child({
            selection,
            offset: 0,
            completed: []
          }))
      )
    ))
})
