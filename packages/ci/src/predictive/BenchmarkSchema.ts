/**
 * Input schemas and validation helpers for the Smithers Predictive CI
 * production optimization benchmark: pinned corpus manifests, archived GitHub
 * Actions runs, exclusion accounting and fresh paired execution records.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

/**
 * Versioned machine report schema identifier for repeatable comparisons.
 *
 * @category constants
 * @since 1.0.0
 */
export const BENCHMARK_SCHEMA_VERSION = "predictive-ci-benchmark/v1" as const

/**
 * Binding product release gate thresholds and ambitious optimization goals.
 *
 * @category constants
 * @since 1.0.0
 */
export const HARD_GATE_THRESHOLDS = {
  firstActionableMedianSpeedup: 10,
  firstActionableP95Speedup: 5,
  actualRegressionRecall: 0.999,
  criticalRegressionRecall: 1,
  netComputeReduction: 0.7,
  scoringLatencyP95Ms: 100,
  graphExtractionLatencyP95Ms: 1000,
  ambitiousGreenMedianSpeedup: 5,
  minIndependentRepos: 3,
  maxSingleRepoShare: 0.6,
  minPercentileP95Samples: 20,
  minPercentileP99Samples: 100,
  minSpeedupSamples: 20,
  minComputeSamples: 20,
  minCriticalRegressionSamples: 1,
  minGreenSamples: 20
} as const

const FORBIDDEN_REPO_PATTERN = /(?:^|[^a-z0-9])(?:eliza|elizaos)(?:$|[^a-z0-9])|@elizaos\//i
const COMMIT_HEX_40 = /^[0-9a-f]{40}$/
const OWNER_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

const posInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const nonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Check whether text names a forbidden untrusted repository (`eliza` / `@elizaos`).
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const containsForbiddenRepo = (value: string): boolean => FORBIDDEN_REPO_PATTERN.test(value)

/**
 * Assert that a repository identifier or path does not reference forbidden
 * untrusted code (`eliza` / `@elizaos`).
 *
 * @category safety
 * @since 1.0.0
 * @throws {Error} When a forbidden repository name is detected.
 */
export const assertAllowedRepoText = (value: string, context: string): void => {
  if (containsForbiddenRepo(value)) {
    throw new Error(`Forbidden repository reference in ${context}: "${value}" is disallowed.`)
  }
}

/**
 * Benchmark execution mode: quick historical job replay vs actual fresh paired
 * build/execution. Both modes are preview only.
 *
 * @category schemas
 * @since 1.0.0
 */
export const BenchmarkMode = Schema.Literals(["historical-replay", "fresh-paired"])

/**
 * A decoded `BenchmarkMode`.
 *
 * @category models
 * @since 1.0.0
 */
export type BenchmarkMode = typeof BenchmarkMode.Type

/**
 * Corpus scope: deterministic fast subset vs complete pinned corpus.
 *
 * @category schemas
 * @since 1.0.0
 */
export const BenchmarkScope = Schema.Literals(["fast", "full"])

/**
 * A decoded `BenchmarkScope`.
 *
 * @category models
 * @since 1.0.0
 */
export type BenchmarkScope = typeof BenchmarkScope.Type

/**
 * Execution isolation backend for fresh paired repository benchmarks.
 * Third-party repositories are strictly forbidden from using `self-local`.
 *
 * @category schemas
 * @since 1.0.0
 */
export const IsolationBackend = Schema.Literals(["container", "cfbox", "self-local"])

/**
 * A decoded `IsolationBackend`.
 *
 * @category models
 * @since 1.0.0
 */
export type IsolationBackend = typeof IsolationBackend.Type

/**
 * Explicit pinned commit pair for fresh paired build/execution benchmarking.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PinnedFreshCommit = Schema.Struct({
  commit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  baseCommit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  runId: Schema.optionalKey(posInt),
  submittedAt: Schema.optionalKey(Schema.Finite),
  expectedOutcome: Schema.optionalKey(Schema.Literals(["pass", "fail"])),
  failingJobs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  critical: Schema.optionalKey(Schema.Boolean)
})

/**
 * A decoded `PinnedFreshCommit`.
 *
 * @category models
 * @since 1.0.0
 */
export type PinnedFreshCommit = typeof PinnedFreshCommit.Type

/**
 * One pinned repository entry from `packages/ci/benchmarks/predictive-repos.json`.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PinnedRepoEntry = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(OWNER_REPO)),
  commit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  workflowId: posInt,
  runIds: Schema.Array(posInt).check(Schema.isMinLength(1)),
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/))),
  url: Schema.optionalKey(Schema.NonEmptyString),
  defaultBranch: Schema.optionalKey(Schema.NonEmptyString),
  workflowName: Schema.optionalKey(Schema.NonEmptyString),
  ecosystem: Schema.optionalKey(Schema.NonEmptyString),
  fastSubset: Schema.optionalKey(Schema.Boolean),
  developmentRunCount: Schema.optionalKey(posInt),
  criticalTargets: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  archivedRunsFile: Schema.optionalKey(Schema.NonEmptyString),
  archiveSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  observationsFile: Schema.optionalKey(Schema.NonEmptyString),
  exclusionsFile: Schema.optionalKey(Schema.NonEmptyString),
  targetIndexDir: Schema.optionalKey(Schema.NonEmptyString),
  ciJobs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  freshCommits: Schema.optionalKey(Schema.Array(PinnedFreshCommit)),
  notes: Schema.optionalKey(Schema.String)
})

/**
 * A decoded `PinnedRepoEntry`.
 *
 * @category models
 * @since 1.0.0
 */
export type PinnedRepoEntry = typeof PinnedRepoEntry.Type

/**
 * Complete pinned corpus manifest (`packages/ci/benchmarks/predictive-repos.json`).
 *
 * @category schemas
 * @since 1.0.0
 */
export const PinnedCorpus = Schema.Array(PinnedRepoEntry).check(Schema.isMinLength(1))

/**
 * A decoded `PinnedCorpus`.
 *
 * @category models
 * @since 1.0.0
 */
export type PinnedCorpus = typeof PinnedCorpus.Type

/**
 * Explicit reason a raw run or job was excluded from recall and savings
 * denominators. Every excluded record must carry one of these reasons.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ExclusionReason = Schema.Literals([
  "cancelled",
  "incomplete",
  "timed_out",
  "startup_failure",
  "outage",
  "skipped",
  "neutral",
  "action_required",
  "missing_commit",
  "missing_jobs",
  "duplicate_attempt",
  "pairing_mismatch",
  "stale_checkout",
  "other"
])

/**
 * A decoded `ExclusionReason`.
 *
 * @category models
 * @since 1.0.0
 */
export type ExclusionReason = typeof ExclusionReason.Type

/**
 * One raw archived GitHub Actions job record within a workflow run attempt.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ArchivedGhJob = Schema.Struct({
  jobId: posInt,
  name: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  conclusion: Schema.NullOr(Schema.String),
  startedAt: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  completedAt: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  durationMs: Schema.optionalKey(nonNegFinite),
  target: Schema.optionalKey(Schema.NonEmptyString),
  project: Schema.optionalKey(Schema.String),
  critical: Schema.optionalKey(Schema.Boolean),
  isOutage: Schema.optionalKey(Schema.Boolean),
  runnerLabels: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * A decoded `ArchivedGhJob`.
 *
 * @category models
 * @since 1.0.0
 */
export type ArchivedGhJob = typeof ArchivedGhJob.Type

/**
 * One raw archived GitHub Actions workflow run attempt for historical replay.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ArchivedGhRun = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(OWNER_REPO)),
  workflowId: posInt,
  runId: posInt,
  runAttempt: Schema.optionalKey(posInt),
  commit: Schema.String,
  baseCommit: Schema.optionalKey(Schema.String),
  event: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  pullRequestNumber: Schema.optionalKey(posInt),
  status: Schema.NonEmptyString,
  conclusion: Schema.NullOr(Schema.String),
  createdAt: Schema.Union([Schema.String, Schema.Finite]),
  runStartedAt: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  changedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  changedLines: Schema.optionalKey(nonNegInt),
  isOutage: Schema.optionalKey(Schema.Boolean),
  jobs: Schema.Array(ArchivedGhJob)
})

/**
 * A decoded `ArchivedGhRun`.
 *
 * @category models
 * @since 1.0.0
 */
export type ArchivedGhRun = typeof ArchivedGhRun.Type

/**
 * Explicit accounting entry for one excluded run (zero hidden exclusions).
 *
 * @category schemas
 * @since 1.0.0
 */
export const ExcludedRunRecord = Schema.Struct({
  runId: Schema.Union([posInt, Schema.NonEmptyString]),
  commit: Schema.String,
  reason: ExclusionReason,
  detail: Schema.optionalKey(Schema.String)
})

/**
 * A decoded `ExcludedRunRecord`.
 *
 * @category models
 * @since 1.0.0
 */
export type ExcludedRunRecord = typeof ExcludedRunRecord.Type

/**
 * Complete audit trail of every raw run inspected, included and excluded.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ExclusionAccounting = Schema.Struct({
  totalRawRuns: nonNegInt,
  includedRuns: nonNegInt,
  excludedRuns: Schema.Array(ExcludedRunRecord),
  excludedByReason: Schema.Record(ExclusionReason, nonNegInt),
  excludedJobsByReason: Schema.Record(ExclusionReason, nonNegInt),
  accountingValid: Schema.Boolean
})

/**
 * A decoded `ExclusionAccounting`.
 *
 * @category models
 * @since 1.0.0
 */
export type ExclusionAccounting = typeof ExclusionAccounting.Type

/**
 * Causal attribution category for one target outcome in a benchmarked run.
 *
 * @category schemas
 * @since 1.0.0
 */
export const AttributionStatus = Schema.Literals([
  "attributed-regression",
  "preexisting-failure",
  "first-seen-failure",
  "flaky",
  "green",
  "excluded"
])

/**
 * A decoded `AttributionStatus`.
 *
 * @category models
 * @since 1.0.0
 */
export type AttributionStatus = typeof AttributionStatus.Type

/**
 * Paired resource and cache configuration proving both arms ran under
 * equivalent bounded resources.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PairingResourceProfile = Schema.Struct({
  backend: IsolationBackend,
  cpus: posInt,
  memoryMb: posInt,
  pidsLimit: posInt,
  timeoutSec: posInt,
  workers: posInt,
  cachePolicy: Schema.Literals(["cold-cold", "warm-warm-equivalent"]),
  remoteSpendAllowed: Schema.Boolean,
  hostExecutionAllowedForThirdParty: Schema.Literal(false)
})

/**
 * A decoded `PairingResourceProfile`.
 *
 * @category models
 * @since 1.0.0
 */
export type PairingResourceProfile = typeof PairingResourceProfile.Type

/**
 * Measured execution record for one target inside a fresh paired run arm.
 *
 * @category schemas
 * @since 1.0.0
 */
export const FreshTargetReceipt = Schema.Struct({
  target: Schema.NonEmptyString,
  phase: Schema.Literals(["baseline", "predictive-selected", "predictive-shadow-verify"]),
  status: Schema.Literals(["passed", "failed", "flaky", "cancelled", "timed_out", "outage", "incomplete"]),
  critical: Schema.Boolean,
  durationMs: nonNegFinite,
  startedOffsetMs: nonNegFinite,
  finishedOffsetMs: nonNegFinite,
  attribution: AttributionStatus
})

/**
 * A decoded `FreshTargetReceipt`.
 *
 * @category models
 * @since 1.0.0
 */
export type FreshTargetReceipt = typeof FreshTargetReceipt.Type

/**
 * Measured execution record for one fresh paired commit (Arm A conventional
 * full CI vs Arm B Smithers Predictive CI under identical resources/caches).
 *
 * @category schemas
 * @since 1.0.0
 */
export const FreshPairedCommitRecord = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(OWNER_REPO)),
  commit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  baseCommit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  submittedAt: Schema.Finite,
  completedAt: Schema.Finite,
  valid: Schema.Boolean,
  exclusionReason: Schema.optionalKey(ExclusionReason),
  exclusionDetail: Schema.optionalKey(Schema.String),
  resourceProfileDigest: Schema.NonEmptyString,
  baselineProfileDigest: Schema.NonEmptyString,
  predictiveProfileDigest: Schema.NonEmptyString,
  conventional: Schema.Struct({
    startupMs: nonNegFinite,
    totalWallMs: nonNegFinite,
    totalComputeMs: nonNegFinite,
    firstAttributedRegressionMs: Schema.NullOr(nonNegFinite),
    firstAnyFailureMs: Schema.NullOr(nonNegFinite),
    targets: Schema.Array(FreshTargetReceipt)
  }),
  predictive: Schema.Struct({
    startupMs: nonNegFinite,
    extractionMs: Schema.NullOr(nonNegFinite),
    scoringMs: nonNegFinite,
    amortizedTrainMs: nonNegFinite,
    selectedWallMs: nonNegFinite,
    selectedComputeMs: nonNegFinite,
    verificationRemainderComputeMs: nonNegFinite,
    firstAttributedRegressionMs: Schema.NullOr(nonNegFinite),
    firstAnyFailureMs: Schema.NullOr(nonNegFinite),
    criticalSkips: nonNegInt,
    targets: Schema.Array(FreshTargetReceipt)
  })
})

/**
 * A decoded `FreshPairedCommitRecord`.
 *
 * @category models
 * @since 1.0.0
 */
export type FreshPairedCommitRecord = typeof FreshPairedCommitRecord.Type

/**
 * Derive a deterministic filesystem-safe repository slug (`owner__name`).
 *
 * @category corpus
 * @since 1.0.0
 * @throws {never}
 */
export const resolveRepoSlug = (entry: Pick<PinnedRepoEntry, "repo" | "id">): string =>
  entry.id ?? entry.repo.replaceAll("/", "__")

/**
 * Derive and validate a public HTTPS clone URL for a pinned repository entry.
 * Rejects SSH, `file://`, credentials, query/fragment strings and forbidden
 * repository names.
 *
 * @category corpus
 * @since 1.0.0
 * @throws {Error} When the URL is invalid, non-HTTPS, credentialed or forbidden.
 */
export const resolveRepoUrl = (entry: Pick<PinnedRepoEntry, "repo" | "url">): string => {
  assertAllowedRepoText(entry.repo, "repo")
  const raw = entry.url ?? `https://github.com/${entry.repo}.git`
  assertAllowedRepoText(raw, "url")
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid repository URL for ${entry.repo}: ${raw}`)
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Repository URL for ${entry.repo} must use https: (got ${parsed.protocol})`)
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Repository URL for ${entry.repo} must not include credentials.`)
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`Repository URL for ${entry.repo} must not include query or fragment.`)
  }
  return parsed.href
}

/**
 * Decode and strictly validate a pinned repository corpus manifest, checking
 * schema conformance, strictly ascending chronological `runIds`, unique repo
 * entries, public HTTPS URLs and absence of forbidden `eliza`/`@elizaos` entries.
 *
 * @category corpus
 * @since 1.0.0
 * @throws {Error} When the corpus violates any structural or safety invariant.
 */
export const parsePinnedCorpus = (raw: unknown): PinnedCorpus => {
  const decoded = Schema.decodeUnknownSync(PinnedCorpus)(raw)
  const seenRepos = new Set<string>()
  const seenSlugs = new Set<string>()
  for (const entry of decoded) {
    assertAllowedRepoText(entry.repo, "repo")
    if (entry.id !== undefined) assertAllowedRepoText(entry.id, "id")
    if (entry.notes !== undefined) assertAllowedRepoText(entry.notes, "notes")
    resolveRepoUrl(entry)
    if (seenRepos.has(entry.repo)) throw new Error(`Duplicate pinned repository "${entry.repo}" in corpus.`)
    seenRepos.add(entry.repo)
    const slug = resolveRepoSlug(entry)
    if (seenSlugs.has(slug)) throw new Error(`Duplicate repository slug "${slug}" in corpus.`)
    seenSlugs.add(slug)
    for (let i = 1; i < entry.runIds.length; i++) {
      if (entry.runIds[i]! <= entry.runIds[i - 1]!) {
        throw new Error(
          `Pinned runIds for ${entry.repo} must be strictly ascending chronologically (found ${
            entry.runIds[i - 1]
          } followed by ${entry.runIds[i]}).`
        )
      }
    }
  }
  return decoded
}
