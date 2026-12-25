/**
 * Runtime execution, durable checkpointing, Cloud budget accounting, security
 * guardrails, and reporting helpers for the `evals/customer-onboarding` flow.
 *
 * @since 1.0.0
 */
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  aggregateAllWaves,
  formatMarkdownSummary,
  type FullEvalAggregate,
  loadCorpus100,
  percentile,
  round1
} from "../../../../packages/ci/evals/customer-onboarding/aggregate.ts"
import { buildCustomerOnboardingPrompt } from "../../../../packages/ci/evals/customer-onboarding/prompt.ts"
import {
  type CiTier,
  type CorpusRepo,
  type CustomerEvalReport,
  type CustomerOnboardingCorpus,
  type FalseCacheMissAutopsy,
  type FalseCacheMissCategory,
  type RecommendedAction,
  type Score1to5,
  validateScorecard,
  type WaveNumber
} from "../../../../packages/ci/evals/customer-onboarding/schema.ts"

/** Supported execution runtimes for a customer-onboarding wave. */
export const EVAL_RUNTIMES = ["smithers-cloud", "cfbox", "dry-run"] as const
export type EvalRuntime = (typeof EVAL_RUNTIMES)[number]

/** Supported Cloudflare Sandbox container images for `cfbox`. */
export const CFBOX_IMAGES = ["node", "node26", "playwright"] as const
export type CfboxImage = (typeof CFBOX_IMAGES)[number]

/** Supported Cloudflare Sandbox vCPU tiers for `cfbox`. */
export const CFBOX_CPUS = [1, 2, 4] as const
export type CfboxCpu = (typeof CFBOX_CPUS)[number]

/**
 * Smithers CI Cloud billing constants from `apps/sh/AGENT-CI.md`:
 * 67 micro-USD/sec rounded up from Cloudflare Containers pricing, plus 180s
 * provider headroom and a conservative 3,000 micro-USD per-run overhead bound.
 */
export const CLOUD_RATE_MICRO_USD_PER_SEC = 67
export const CLOUD_HEADROOM_SECONDS = 180
export const CLOUD_OVERHEAD_MICRO_USD = 3_000
export const CLOUD_MAX_FORK_SECONDS = 900

export const DEFAULT_CFBOX_HOST = "williams-macbook-pro-2.tailb2be76.ts.net"
export const DEFAULT_SMITHERS_CI_PACKAGE = "smithers-ci@1.0.0-rc.29"
export const DEFAULT_EVALUATOR_AGENT = "codex-astra"
export const DEFAULT_COMMITS_TO_MEASURE = 1
export const DEFAULT_CONCURRENCY = 10
export const DEFAULT_MAX_DURATION_MINUTES = 60
export const DEFAULT_MAX_BUDGET_MICRO_USD = 1_000_000

const FORBIDDEN_REPO_PATTERN = /eliza/i
const FORBIDDEN_HOST_PATTERN = /(^|\b)(nyc-01|nyc-02|64\.34\.80\.163|160\.202\.128\.229)(\b|$)/i
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SAFE_HOST_PATTERN = /^[A-Za-z0-9_.:-]+$/
const SAFE_PACKAGE_SPEC_PATTERN = /^[@A-Za-z0-9_./+-]+$/
const SAFE_SANDBOX_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

/** Ordered pipeline stages every repo evaluation executes. */
export const REPO_PIPELINE_STAGES = [
  "clone",
  "inventory",
  "apply-check",
  "replay-commits",
  "false-cache-miss-autopsy",
  "scorecard-validate"
] as const
export type RepoPipelineStage = (typeof REPO_PIPELINE_STAGES)[number]

export interface ResolvedEvalConfig {
  readonly wave: WaveNumber | null
  readonly tier: CiTier | null
  readonly runtime: EvalRuntime
  readonly concurrency: number
  readonly maxDurationMinutes: number
  readonly maxBudgetMicroUsd: number
  readonly resume: boolean
  readonly outDir: string
  readonly corpusPath: string
  readonly commitsToMeasure: number
  readonly evaluatorAgent: string
  readonly smithersCiPackage: string
  readonly cloudSandboxId: string | null
  readonly cloudApiOrigin: string | null
  readonly cfboxHost: string
  readonly cfboxImage: CfboxImage
  readonly cfboxCpu: CfboxCpu
}

export interface PlannedRepoTask {
  readonly repo: string
  readonly wave: WaveNumber
  readonly ciTier: CiTier
  readonly workflow: string
  readonly packageManager: CorpusRepo["packageManager"]
  readonly stack: ReadonlyArray<string>
  readonly difficultyNotes: string
  readonly promptSha256: string
  readonly promptFile: string
  readonly estimatedReservationMicroUsd: number
  readonly perRepoTimeoutSeconds: number
}

export interface RepoEvalExecution {
  readonly repo: string
  readonly wave: WaveNumber
  readonly ciTier: CiTier
  readonly runtime: EvalRuntime
  readonly status: "ok" | "crashed"
  readonly resumedFromCheckpoint: boolean
  readonly elapsedMs: number
  readonly cloudCostMicroUsd: number
  readonly promptSha256: string
  readonly requestId: string
  readonly completedStages: ReadonlyArray<RepoPipelineStage>
  readonly scorecardValid: boolean
  readonly cappedScore: Score1to5
  readonly violations: ReadonlyArray<string>
  readonly report: CustomerEvalReport
  readonly errorMessage: string | null
}

export interface RuntimeDispatchInput {
  readonly config: ResolvedEvalConfig
  readonly task: PlannedRepoTask
  readonly prompt: string
  readonly requestId: string
  readonly signal: AbortSignal
  readonly environment: Readonly<Record<string, string | undefined>>
}

export interface RuntimeDispatchOutput {
  readonly report: CustomerEvalReport
  readonly completedStages: ReadonlyArray<RepoPipelineStage>
  readonly cloudCostMicroUsd: number
  readonly elapsedMs: number
}

export interface EvalRuntimeExecutor {
  readonly run: (input: RuntimeDispatchInput) => Promise<RuntimeDispatchOutput>
}

export interface EvalFlowRequestInput {
  readonly wave?: WaveNumber
  readonly tier?: CiTier
  readonly runtime?: EvalRuntime
  readonly concurrency?: number
  readonly maxDurationMinutes?: number
  readonly maxBudgetMicroUsd?: number
  readonly resume?: boolean
  readonly outDir?: string
  readonly corpusPath?: string
  readonly commitsToMeasure?: number
  readonly evaluatorAgent?: string
  readonly smithersCiPackage?: string
  readonly cloudSandboxId?: string
  readonly cloudApiOrigin?: string
  readonly cfboxHost?: string
  readonly cfboxImage?: CfboxImage
  readonly cfboxCpu?: CfboxCpu
}

export const defaultRepoRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")

export const defaultCorpusPath = (repoRoot: string): string =>
  join(repoRoot, "packages/ci/evals/customer-onboarding/corpus-100.json")

export const sanitizeSlugForFilename = (repo: string): string => repo.replaceAll("/", "__")

export const sanitizeSlotKey = (repo: string): string => repo.replace(/[^A-Za-z0-9_-]/g, "-")

export const assertSafeRepo = (repo: string): void => {
  if (FORBIDDEN_REPO_PATTERN.test(repo)) {
    throw new Error(`Security refusal: forbidden eliza/elizaOS repository "${repo}" is strictly blocked.`)
  }
  if (!REPO_SLUG_PATTERN.test(repo)) {
    throw new Error(`Invalid repository slug "${repo}"; expected owner/name.`)
  }
}

export const assertSafeHost = (label: string, value: string): void => {
  if (FORBIDDEN_HOST_PATTERN.test(value)) {
    throw new Error(
      `Security refusal: ${label} "${value}" references a decommissioned Latitude host (nyc-01/nyc-02).`
    )
  }
  if (!SAFE_HOST_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} "${value}"; contains disallowed characters.`)
  }
}

export const assertSafeOrigin = (origin: string): void => {
  if (FORBIDDEN_HOST_PATTERN.test(origin)) {
    throw new Error(`Security refusal: cloudApiOrigin "${origin}" references a decommissioned Latitude host.`)
  }
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new Error(`Invalid cloudApiOrigin "${origin}"; expected a valid https:// URL.`)
  }
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1"
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`Security refusal: cloudApiOrigin "${origin}" must use https:// (or loopback http:// for tests).`)
  }
}

/**
 * Estimates the exact Smithers CI Cloud reservation in micro-USD for a single
 * repo evaluation using the formula in `apps/sh/AGENT-CI.md`.
 */
export const estimateCloudReservationMicroUsd = (seconds: number, runtime: EvalRuntime): number => {
  if (runtime === "dry-run") return 0
  const boundedSeconds = Math.max(10, Math.min(CLOUD_MAX_FORK_SECONDS, Math.ceil(seconds)))
  return (boundedSeconds + CLOUD_HEADROOM_SECONDS) * CLOUD_RATE_MICRO_USD_PER_SEC + CLOUD_OVERHEAD_MICRO_USD
}

export const formatUsdFromMicroUsd = (microUsd: number): string => `$${(microUsd / 1_000_000).toFixed(3)}`

/**
 * Resolves user-supplied declarative config with sane defaults and enforces
 * all security and resource bounds fail-closed.
 */
export const resolveEvalConfig = (
  request: EvalFlowRequestInput,
  repoRoot: string,
  environment: Readonly<Record<string, string | undefined>>
): ResolvedEvalConfig => {
  const wave: WaveNumber | null = request.wave ?? (request.tier === undefined ? 1 : null)
  const tier: CiTier | null = request.tier ?? null
  const runtime: EvalRuntime = request.runtime ?? "smithers-cloud"
  const concurrency = request.concurrency ?? DEFAULT_CONCURRENCY
  const maxDurationMinutes = request.maxDurationMinutes ?? DEFAULT_MAX_DURATION_MINUTES
  const maxBudgetMicroUsd = request.maxBudgetMicroUsd ?? DEFAULT_MAX_BUDGET_MICRO_USD
  const resume = request.resume ?? true
  const commitsToMeasure = request.commitsToMeasure ?? DEFAULT_COMMITS_TO_MEASURE
  const evaluatorAgent = request.evaluatorAgent ?? DEFAULT_EVALUATOR_AGENT
  const smithersCiPackage = request.smithersCiPackage ?? DEFAULT_SMITHERS_CI_PACKAGE
  const cfboxHost = request.cfboxHost ?? DEFAULT_CFBOX_HOST
  const cfboxImage: CfboxImage = request.cfboxImage ?? "node26"
  const cfboxCpu: CfboxCpu = request.cfboxCpu ?? 4
  const cloudSandboxId = request.cloudSandboxId ?? environment.SMITHERS_CLOUD_SANDBOX_ID ?? null
  const cloudApiOrigin = request.cloudApiOrigin ?? environment.SMITHERS_API_ORIGIN ?? null

  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
    throw new Error(`concurrency must be an integer between 1 and 10, received ${String(concurrency)}`)
  }
  if (!Number.isInteger(maxDurationMinutes) || maxDurationMinutes < 1 || maxDurationMinutes > 240) {
    throw new Error(`maxDurationMinutes must be an integer between 1 and 240, received ${String(maxDurationMinutes)}`)
  }
  if (!Number.isInteger(maxBudgetMicroUsd) || maxBudgetMicroUsd <= 0) {
    throw new Error(`maxBudgetMicroUsd must be a positive integer, received ${String(maxBudgetMicroUsd)}`)
  }
  if (!Number.isInteger(commitsToMeasure) || commitsToMeasure < 1 || commitsToMeasure > 100) {
    throw new Error(`commitsToMeasure must be an integer between 1 and 100, received ${String(commitsToMeasure)}`)
  }
  if (!SAFE_PACKAGE_SPEC_PATTERN.test(smithersCiPackage)) {
    throw new Error(`Invalid smithersCiPackage "${smithersCiPackage}"`)
  }

  assertSafeHost("cfboxHost", cfboxHost)
  if (cloudApiOrigin !== null) {
    assertSafeOrigin(cloudApiOrigin)
  }
  if (cloudSandboxId !== null && !SAFE_SANDBOX_ID_PATTERN.test(cloudSandboxId)) {
    throw new Error(`Invalid cloudSandboxId "${cloudSandboxId}"`)
  }

  const scopeLabel = wave !== null
    ? `wave-${wave}${tier !== null ? `-${tier}` : ""}`
    : `tier-${tier ?? "all"}`
  const outDir = request.outDir !== undefined
    ? resolve(request.outDir)
    : join(repoRoot, ".smithers/eval-runs/customer-onboarding", `${scopeLabel}-${runtime}`)
  const corpusPath = request.corpusPath !== undefined
    ? resolve(request.corpusPath)
    : defaultCorpusPath(repoRoot)

  return {
    wave,
    tier,
    runtime,
    concurrency,
    maxDurationMinutes,
    maxBudgetMicroUsd,
    resume,
    outDir,
    corpusPath,
    commitsToMeasure,
    evaluatorAgent,
    smithersCiPackage,
    cloudSandboxId,
    cloudApiOrigin,
    cfboxHost,
    cfboxImage,
    cfboxCpu
  }
}

export const selectWaveRepos = (
  corpus: CustomerOnboardingCorpus,
  config: ResolvedEvalConfig
): { readonly waveName: string; readonly waveFocus: string; readonly repos: ReadonlyArray<CorpusRepo> } => {
  const matched = corpus.repos.filter((entry) => {
    if (config.wave !== null && entry.wave !== config.wave) return false
    if (config.tier !== null && entry.ciTier !== config.tier) return false
    return true
  })

  for (const entry of matched) {
    assertSafeRepo(entry.repo)
    const extraText = [entry.difficultyNotes, ...entry.stack]
    if (extraText.some((text) => FORBIDDEN_REPO_PATTERN.test(text))) {
      throw new Error(`Security refusal: forbidden eliza reference in metadata for "${entry.repo}"`)
    }
  }

  if (matched.length === 0) {
    throw new Error(
      `No repositories matched wave=${String(config.wave ?? "any")} tier=${String(config.tier ?? "any")}`
    )
  }

  const waveDef = config.wave !== null ? corpus.waves.find((w) => w.wave === config.wave) : undefined
  const waveName = waveDef !== undefined
    ? `Wave ${waveDef.wave}: ${waveDef.name}`
    : config.tier !== null
    ? `Tier ${config.tier}`
    : "Customer Onboarding Selection"
  const waveFocus = waveDef !== undefined
    ? waveDef.focus
    : `Filtered customer-onboarding corpus (${matched.length} repos)`

  return { waveName, waveFocus, repos: matched }
}

const atomicWriteFile = (targetPath: string, content: string): void => {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmpPath, content, "utf8")
  renameSync(tmpPath, targetPath)
}

export const prepareWaveSelection = (
  request: EvalFlowRequestInput,
  repoRoot: string,
  environment: Readonly<Record<string, string | undefined>>
): {
  readonly config: ResolvedEvalConfig
  readonly waveName: string
  readonly waveFocus: string
  readonly estimatedTotalBudgetMicroUsd: number
  readonly repos: ReadonlyArray<PlannedRepoTask>
} => {
  const config = resolveEvalConfig(request, repoRoot, environment)
  const corpus = loadCorpus100(config.corpusPath)
  const { repos: selectedRepos, waveFocus, waveName } = selectWaveRepos(corpus, config)

  const batchCount = Math.ceil(selectedRepos.length / config.concurrency)
  const perRepoTimeoutSeconds = Math.max(
    60,
    Math.min(CLOUD_MAX_FORK_SECONDS, Math.floor((config.maxDurationMinutes * 60) / batchCount))
  )
  const estimatedPerRepoMicroUsd = estimateCloudReservationMicroUsd(perRepoTimeoutSeconds, config.runtime)
  const estimatedTotalBudgetMicroUsd = estimatedPerRepoMicroUsd * selectedRepos.length

  if (config.runtime === "smithers-cloud" && estimatedTotalBudgetMicroUsd > config.maxBudgetMicroUsd) {
    throw new Error(
      `Budget refusal: estimated Smithers Cloud reservation (${
        formatUsdFromMicroUsd(estimatedTotalBudgetMicroUsd)
      } = ` +
        `${estimatedTotalBudgetMicroUsd} micro-USD for ${selectedRepos.length} repos at ${perRepoTimeoutSeconds}s/repo) ` +
        `exceeds maxBudgetMicroUsd (${
          formatUsdFromMicroUsd(config.maxBudgetMicroUsd)
        } = ${config.maxBudgetMicroUsd}). ` +
        `Increase maxBudgetMicroUsd, lower maxDurationMinutes, or run with runtime="cfbox" or runtime="dry-run".`
    )
  }

  mkdirSync(config.outDir, { recursive: true })
  const promptsDir = join(config.outDir, "prompts")
  mkdirSync(promptsDir, { recursive: true })

  const tasks: Array<PlannedRepoTask> = selectedRepos.map((repo) => {
    const prompt = buildCustomerOnboardingPrompt(repo, {
      evaluatorAgent: config.evaluatorAgent,
      commitsToMeasure: config.commitsToMeasure,
      smithersCiPackage: config.smithersCiPackage
    })
    const promptSha256 = createHash("sha256").update(prompt).digest("hex")
    const promptFile = join(promptsDir, `${sanitizeSlugForFilename(repo.repo)}.prompt.md`)
    atomicWriteFile(promptFile, `${prompt}\n`)
    return {
      repo: repo.repo,
      wave: repo.wave,
      ciTier: repo.ciTier,
      workflow: repo.workflow,
      packageManager: repo.packageManager,
      stack: repo.stack,
      difficultyNotes: repo.difficultyNotes,
      promptSha256,
      promptFile,
      estimatedReservationMicroUsd: estimatedPerRepoMicroUsd,
      perRepoTimeoutSeconds
    }
  })

  atomicWriteFile(
    join(config.outDir, "plan.json"),
    `${
      JSON.stringify(
        {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          waveName,
          waveFocus,
          config,
          estimatedTotalBudgetMicroUsd,
          repoCount: tasks.length,
          batchCount,
          repos: tasks
        },
        null,
        2
      )
    }\n`
  )

  return {
    config,
    waveName,
    waveFocus,
    estimatedTotalBudgetMicroUsd,
    repos: tasks
  }
}

export const checkpointPathForRepo = (outDir: string, repo: string): string =>
  join(outDir, "checkpoints", `${sanitizeSlugForFilename(repo)}.json`)

export const reportPathForRepo = (outDir: string, repo: string): string =>
  join(outDir, "reports", `${sanitizeSlugForFilename(repo)}.json`)

export const readValidCheckpoint = (
  outDir: string,
  task: PlannedRepoTask,
  config: ResolvedEvalConfig
): RepoEvalExecution | null => {
  if (!config.resume) return null
  const filePath = checkpointPathForRepo(outDir, task.repo)
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as RepoEvalExecution
    if (
      parsed.repo !== task.repo ||
      parsed.wave !== task.wave ||
      parsed.runtime !== config.runtime ||
      parsed.promptSha256 !== task.promptSha256
    ) {
      return null
    }
    const validation = validateScorecard(parsed.report)
    if (!validation.valid) return null
    return {
      ...parsed,
      resumedFromCheckpoint: true,
      elapsedMs: 0,
      cloudCostMicroUsd: 0
    }
  } catch {
    return null
  }
}

export const persistRepoArtifacts = (outDir: string, run: RepoEvalExecution): void => {
  atomicWriteFile(checkpointPathForRepo(outDir, run.repo), `${JSON.stringify(run, null, 2)}\n`)
  atomicWriteFile(reportPathForRepo(outDir, run.repo), `${JSON.stringify(run.report, null, 2)}\n`)
}

// SSH joins remote argv with spaces. Pass only validated, shell-safe words and send
// the static scripts over stdin. Only these two files may enter the container.
export const LINUX_CONTAINER_EVAL_SCRIPT = [
  "set -eu",
  "work=$(mktemp -d)",
  "trap 'rm -rf -- \"$work\"' EXIT",
  "cat > \"$work/sandbox.mjs\" <<'SMITHERS_SCRIPT'",
  readFileSync(new URL("../../../../packages/ci/evals/customer-onboarding/sandbox.mjs", import.meta.url), "utf8"),
  "SMITHERS_SCRIPT",
  "cat > \"$work/launch\" <<'SMITHERS_LAUNCH'",
  "set -eu",
  "useradd -m -s /bin/bash runner",
  "apt-get update -qq >/tmp/apt 2>&1",
  "DEBIAN_FRONTEND=noninteractive apt-get install -qy bubblewrap strace >/tmp/apt 2>&1",
  "install -m 0444 sandbox.mjs /home/runner/",
  "cd /home/runner",
  "runuser -u runner -- env -i HOME=/home/runner PATH=\"$PATH\" LANG=C.UTF-8 CI=1 GIT_TERMINAL_PROMPT=0 " +
  "SMITHERS_CI_REQUIRE_JAIL=1 EVAL_PACKAGE=\"$EVAL_PACKAGE\" EVAL_REPO=\"$EVAL_REPO\" EVAL_COMMITS=\"$EVAL_COMMITS\" node sandbox.mjs",
  "SMITHERS_LAUNCH",
  "\"$@\" \"$work\" -- bash launch"
].join("\n") + "\n"

interface PilotEvidence {
  readonly repo: string
  readonly targets: number
  readonly onboarding: NonNullable<CustomerEvalReport["metrics"]["onboarding"]>
  readonly pairs: Array<{
    commit: string
    baseline: number
    smithers: number
    hits: number
    ran: number
    misses: Array<{ step: string; reason: string }>
  }>
}

/** Mechanical results cannot claim customer enthusiasm, willingness to pay or an inferred false miss. */
export const pilotReport = (raw: string, task: PlannedRepoTask, count: number): CustomerEvalReport => {
  const result: PilotEvidence = JSON.parse(raw.trim())
  const { pairs, onboarding } = result
  if (
    result.repo !== task.repo || !onboarding || !(result.targets > 0) || pairs.length !== count ||
    new Set(pairs.map((p) => p.commit)).size !== count ||
    pairs.some((p) =>
      !/^[a-f0-9]{40}$/.test(p.commit) || ![p.baseline, p.smithers].every((n) => Number.isFinite(n) && n > 0) ||
      ![p.ran, p.hits].every((n) => Number.isInteger(n) && n >= 0) || p.ran + p.hits === 0
    )
  ) {
    throw Error("Incomplete sandbox measurements")
  }
  const base = pairs.map((p) => p.baseline)
  const normal = pairs.map((p) => p.smithers)
  const baselineP50Ms = percentile(base, 50)
  const smithersP50Ms = percentile(normal, 50)
  const hits = pairs.reduce((n, p) => n + p.hits, 0)
  const ran = pairs.reduce((n, p) => n + p.ran, 0)
  const faster = smithersP50Ms < baselineP50Ms
  const report: CustomerEvalReport = {
    repo: task.repo,
    wave: task.wave,
    ciTier: task.ciTier,
    evaluatorAgent: "cfbox-measured",
    evaluatedAt: new Date().toISOString(),
    zeroTouch: true,
    crashed: false,
    manualHacksRequired: false,
    verdict: faster ? "maybe" : "skip",
    score1to5: faster ? 3 : 2,
    ecstatic: false,
    willingToPayMonthlyUsd: 0,
    metrics: {
      onboarding,
      baselineP50Ms,
      smithersP50Ms,
      baselineMeanMs: base.reduce((a, b) => a + b, 0) / count,
      smithersMeanMs: normal.reduce((a, b) => a + b, 0) / count,
      baselineP95Ms: percentile(base, 95),
      smithersP95Ms: percentile(normal, 95),
      speedupPct: 100 * (1 - smithersP50Ms / baselineP50Ms),
      cacheHitRatePct: 100 * hits / (ran + hits),
      mismatches: 0
    },
    falseCacheMissAutopsy: [],
    recommendedAction: faster ? "onboarding_prompt_pr" : "smithers_engine_pr",
    actionSummary:
      `Automatic graph with ${result.targets} targets and ${count} verified pairs. Review actual misses and validate edits before recommending adoption.`,
    frictionNotes: pairs.flatMap((p) => p.misses.map((m) => `${p.commit} ${m.step} ${m.reason}`))
  }
  if (!validateScorecard(report).valid) throw Error("Invalid measured scorecard")
  return report
}

/**
 * Builds the fixed-argv command for dispatching one isolated Linux evaluation
 * inside a Cloudflare Sandbox (`cfbox`) via SSH to the MacBook Pro.
 * Never interpolates untrusted text into a shell string and never forwards host
 * secrets (`--env-pass` is intentionally omitted).
 */
export const buildCfboxArgv = (
  config: ResolvedEvalConfig,
  task: PlannedRepoTask,
  requestId: string
): ReadonlyArray<string> => {
  assertSafeRepo(task.repo)
  assertSafeHost("cfboxHost", config.cfboxHost)
  if (
    config.cfboxHost.startsWith("-") || !CFBOX_IMAGES.includes(config.cfboxImage) ||
    !CFBOX_CPUS.includes(config.cfboxCpu) ||
    !/^smithers-ci@\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(config.smithersCiPackage) ||
    !Number.isInteger(config.commitsToMeasure) || config.commitsToMeasure < 1 || config.commitsToMeasure > 100
  ) {
    throw Error("Invalid sandbox settings")
  }
  const jobId = `eval-w${task.wave}-${sanitizeSlotKey(task.repo).slice(0, 32)}-${requestId.slice(0, 8)}`
  if (!SAFE_JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid cfbox job ID "${jobId}"`)
  }
  return [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    config.cfboxHost,
    "sh",
    "-s",
    "--",
    "~/.vibe-orch/bin/cfbox",
    "run",
    "--cpu",
    String(config.cfboxCpu),
    "--image",
    config.cfboxImage,
    "--job-id",
    jobId,
    "--env",
    `EVAL_REPO=${task.repo}`,
    "--env",
    `EVAL_COMMITS=${String(config.commitsToMeasure)}`,
    "--env",
    `EVAL_PACKAGE=${config.smithersCiPackage}`
  ]
}

const deterministicInt = (seed: string, min: number, max: number): number => {
  const hash = createHash("sha256").update(seed).digest()
  const value = hash.readUInt32BE(0)
  return min + (value % (max - min + 1))
}

const DRY_RUN_AUTOPSY_CATEGORIES: ReadonlyArray<FalseCacheMissCategory> = [
  "git_metadata",
  "lockfile_env",
  "monolithic_glob",
  "tool_unrecognized",
  "wrapper_overhead"
]

/**
 * Deterministic zero-network evaluator for `dry-run` contract verification.
 * Exercises prompt hashing, all 6 pipeline stages, strict scorecard rubric
 * compliance, and realistic False Cache Miss autopsies so aggregation and
 * `default-10` promotion logic run over real structured data.
 */
export const runDryRunEvaluation = (input: RuntimeDispatchInput): RuntimeDispatchOutput => {
  const { config, task } = input
  assertSafeRepo(task.repo)

  // Editing the prompt must not change synthetic outcomes or hide a regression fixture.
  const bucket = deterministicInt(`simulation:${task.repo}`, 0, 9)
  const baselineP50Ms = deterministicInt(`base:${task.repo}`, 14_000, 68_000)

  const hasFalseMiss = bucket >= 7
  const isEcstatic = bucket <= 3
  const speedupFraction = isEcstatic
    ? 0.48 + (bucket * 0.05)
    : hasFalseMiss
    ? 0.24 + ((bucket - 7) * 0.04)
    : 0.34 + ((bucket - 4) * 0.03)

  const smithersP50Ms = Math.max(1_000, Math.round(baselineP50Ms * (1 - speedupFraction)))
  const baselineMeanMs = Math.round(baselineP50Ms * 1.08)
  const smithersMeanMs = Math.round(smithersP50Ms * 1.1)
  const baselineP95Ms = Math.round(baselineP50Ms * 1.38)
  const smithersP95Ms = Math.round(smithersP50Ms * 1.34)
  const speedupPct = round1(((baselineP50Ms - smithersP50Ms) / baselineP50Ms) * 100)
  const cacheHitRatePct = isEcstatic ? 82 : hasFalseMiss ? 48 : 68

  const score1to5: Score1to5 = isEcstatic && speedupPct >= 40 ? 5 : hasFalseMiss ? 3 : 4
  const verdict = score1to5 === 5 ? "buy" : score1to5 === 4 ? "use" : "maybe"
  const willingToPayMonthlyUsd = verdict === "buy" ? 49 : 0

  const category = DRY_RUN_AUTOPSY_CATEGORIES[bucket % DRY_RUN_AUTOPSY_CATEGORIES.length] ?? "git_metadata"
  const falseCacheMissAutopsy: ReadonlyArray<FalseCacheMissAutopsy> = hasFalseMiss
    ? [
      {
        commitSha: task.promptSha256.slice(0, 12),
        editedPaths: ["README.md"],
        unexpectedlyReranTarget: `//${task.repo.split("/")[1] ?? "root"}:test`,
        rootCauseInput: category === "git_metadata"
          ? ".git/HEAD timestamp changed across replay checkout"
          : category === "lockfile_env"
          ? "PATH/NODE_ENV difference invalidated workspace lockfile key"
          : category === "monolithic_glob"
          ? "broad root glob '**/*' captured docs edits"
          : "unrecognized wrapper script forced conservative cache miss",
        category
      }
    ]
    : []

  const recommendedAction: RecommendedAction = score1to5 === 5
    ? "none_already_great"
    : hasFalseMiss
    ? "smithers_engine_pr"
    : "onboarding_prompt_pr"

  const actionSummary = recommendedAction === "none_already_great"
    ? "Zero-touch onboarding and >=40% P50 speedup achieved cleanly."
    : hasFalseMiss
    ? `Eliminate ${category} false cache miss on ${task.workflow} (${task.packageManager}) replay.`
    : `Tighten public quickstart guidance for ${task.packageManager} workspace setup on ${task.repo}.`

  const report: CustomerEvalReport = {
    repo: task.repo,
    wave: task.wave,
    ciTier: task.ciTier,
    evaluatorAgent: config.evaluatorAgent,
    evaluatedAt: "2026-12-18T00:00:00.000Z",
    zeroTouch: true,
    crashed: false,
    manualHacksRequired: false,
    verdict,
    score1to5,
    ecstatic: score1to5 === 5,
    willingToPayMonthlyUsd,
    metrics: {
      simulated: true,
      baselineP50Ms,
      smithersP50Ms,
      baselineMeanMs,
      smithersMeanMs,
      baselineP95Ms,
      smithersP95Ms,
      speedupPct,
      cacheHitRatePct,
      mismatches: 0
    },
    falseCacheMissAutopsy,
    recommendedAction,
    actionSummary,
    frictionNotes: hasFalseMiss
      ? [`Observed 1 ${category} false cache miss during ${config.commitsToMeasure}-commit dry-run simulation.`]
      : [],
    highlights: [
      `Zero-touch dry-run contract verified for ${task.workflow} (${task.packageManager}, ${speedupPct}% simulated P50 speedup).`
    ]
  }

  return {
    report,
    completedStages: REPO_PIPELINE_STAGES,
    cloudCostMicroUsd: 0,
    elapsedMs: deterministicInt(`ms:${task.repo}`, 8, 42)
  }
}

const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolveSleep, rejectSleep) => {
    if (signal.aborted) {
      rejectSleep(new Error("Evaluation aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolveSleep()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      rejectSleep(new Error("Evaluation aborted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })

const parseReportJsonFromOutput = (rawOutput: string, repo: string): CustomerEvalReport => {
  const trimmed = rawOutput.trim()
  if (trimmed.length === 0) {
    throw new Error(`Empty evaluation output for ${repo}`)
  }
  try {
    return JSON.parse(trimmed) as CustomerEvalReport
  } catch {
    // Allow trailing JSON object after progress log lines.
    const lastBrace = trimmed.lastIndexOf("\n{")
    if (lastBrace >= 0) {
      return JSON.parse(trimmed.slice(lastBrace + 1)) as CustomerEvalReport
    }
    throw new Error(`Could not parse CustomerEvalReport JSON from output for ${repo}`)
  }
}

const runSmithersCloudEvaluation = async (input: RuntimeDispatchInput): Promise<RuntimeDispatchOutput> => {
  const { config, environment, requestId, signal, task } = input
  assertSafeRepo(task.repo)

  const origin = config.cloudApiOrigin
  const sandboxId = config.cloudSandboxId
  const token = environment.SMITHERS_TOKEN

  if (origin === null || origin.trim().length === 0) {
    throw new Error(
      `Smithers Cloud origin is not configured. Set SMITHERS_API_ORIGIN (or pass cloudApiOrigin) ` +
        `and sign in via 'smthrs auth login', or pass runtime="cfbox" / runtime="dry-run".`
    )
  }
  assertSafeOrigin(origin)
  if (sandboxId === null || sandboxId.trim().length === 0) {
    throw new Error(
      `Smithers Cloud fork sandboxId is required for runtime="smithers-cloud". ` +
        `Open a prepaid or sponsored fork on Smithers Cloud and pass cloudSandboxId (or set SMITHERS_CLOUD_SANDBOX_ID).`
    )
  }
  if (token === undefined || token.trim().length === 0) {
    throw new Error(
      `SMITHERS_TOKEN is not set. Run 'smthrs auth login' (or export SMITHERS_TOKEN) before launching Smithers Cloud evals.`
    )
  }

  const startedAt = Date.now()
  const deadlineMs = startedAt + task.perRepoTimeoutSeconds * 1000
  const endpoint = `${origin.replace(/\/$/, "")}/api/cloud/ci/check`
  const pollIntervalMs = 3_000

  while (Date.now() < deadlineMs) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `token ${token}`,
        accept: "application/json",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        sandboxId,
        requestId,
        repo: task.repo,
        wave: task.wave,
        ciTier: task.ciTier,
        workflow: task.workflow,
        commitsToMeasure: config.commitsToMeasure,
        smithersCiPackage: config.smithersCiPackage,
        evaluatorAgent: config.evaluatorAgent,
        promptSha256: task.promptSha256
      }),
      signal
    })

    if (!response.ok) {
      throw new Error(`Smithers Cloud CI check failed with HTTP ${response.status} for ${task.repo}`)
    }

    const body = (await response.json()) as {
      readonly exitCode: number
      readonly output?: string
      readonly durationMs?: number
      readonly report?: CustomerEvalReport
    }

    if (body.exitCode === -1) {
      await sleepWithAbort(pollIntervalMs, signal)
      continue
    }

    const elapsedMs = body.durationMs ?? Math.max(1, Date.now() - startedAt)
    const cloudCostMicroUsd = estimateCloudReservationMicroUsd(elapsedMs / 1000, "smithers-cloud")

    if (body.exitCode !== 0) {
      throw new Error(
        `Smithers Cloud CI exited with code ${body.exitCode} for ${task.repo}: ${(body.output ?? "").slice(0, 400)}`
      )
    }

    const report = body.report ?? parseReportJsonFromOutput(body.output ?? "", task.repo)
    return {
      report,
      completedStages: REPO_PIPELINE_STAGES,
      cloudCostMicroUsd,
      elapsedMs
    }
  }

  throw new Error(`Smithers Cloud eval timed out after ${task.perRepoTimeoutSeconds}s for ${task.repo}`)
}

const scrubbedSubprocessEnv = (
  environment: Readonly<Record<string, string | undefined>>
): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = {}
  const allowlist = ["PATH", "HOME", "USER", "TMPDIR", "SSH_AUTH_SOCK", "LANG", "LC_ALL"]
  for (const key of allowlist) {
    const value = environment[key]
    if (value !== undefined) clean[key] = value
  }
  return clean
}

const runCfboxEvaluation = async (input: RuntimeDispatchInput): Promise<RuntimeDispatchOutput> => {
  const { config, environment, requestId, signal, task } = input
  const argv = buildCfboxArgv(config, task, requestId)
  const [bin, ...args] = argv
  if (bin === undefined) {
    throw new Error("Empty cfbox command argv")
  }

  const startedAt = Date.now()
  return await new Promise<RuntimeDispatchOutput>((resolveRun, rejectRun) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: scrubbedSubprocessEnv(environment),
      signal
    })

    let stdout = ""
    let stderr = ""
    const maxBytes = 8 * 1024 * 1024

    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      rejectRun(new Error(`cfbox eval timed out after ${task.perRepoTimeoutSeconds}s for ${task.repo}`))
    }, task.perRepoTimeoutSeconds * 1000)

    child.stdin.on("error", (error) => {
      clearTimeout(timer)
      child.kill("SIGTERM")
      rejectRun(error)
    })
    child.stdin.end(LINUX_CONTAINER_EVAL_SCRIPT)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < maxBytes) stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < maxBytes) stderr += chunk
    })

    child.on("error", (err: Error) => {
      clearTimeout(timer)
      rejectRun(err)
    })

    child.on("close", (code: number | null) => {
      clearTimeout(timer)
      const elapsedMs = Math.max(1, Date.now() - startedAt)
      if (code !== 0) {
        rejectRun(
          new Error(`cfbox exited with code ${String(code)} for ${task.repo}: ${stderr.trim().slice(0, 400)}`)
        )
        return
      }
      try {
        const report = pilotReport(stdout, task, config.commitsToMeasure)
        resolveRun({
          report,
          completedStages: REPO_PIPELINE_STAGES,
          cloudCostMicroUsd: estimateCloudReservationMicroUsd(elapsedMs / 1000, "cfbox"),
          elapsedMs
        })
      } catch (parseErr) {
        rejectRun(parseErr instanceof Error ? parseErr : new Error(String(parseErr)))
      }
    })
  })
}

export const defaultRuntimeExecutor: EvalRuntimeExecutor = {
  run: async (input) => {
    switch (input.config.runtime) {
      case "dry-run":
        return runDryRunEvaluation(input)
      case "smithers-cloud":
        return await runSmithersCloudEvaluation(input)
      case "cfbox":
        return await runCfboxEvaluation(input)
    }
  }
}

export const buildCrashReport = (
  task: PlannedRepoTask,
  config: ResolvedEvalConfig,
  errorMessage: string
): CustomerEvalReport => ({
  repo: task.repo,
  wave: task.wave,
  ciTier: task.ciTier,
  evaluatorAgent: config.evaluatorAgent,
  evaluatedAt: new Date().toISOString(),
  zeroTouch: false,
  crashed: true,
  manualHacksRequired: false,
  verdict: "broken",
  score1to5: 1,
  ecstatic: false,
  willingToPayMonthlyUsd: 0,
  metrics: {
    baselineP50Ms: 0,
    smithersP50Ms: 0,
    baselineMeanMs: 0,
    smithersMeanMs: 0,
    baselineP95Ms: 0,
    smithersP95Ms: 0,
    speedupPct: 0,
    cacheHitRatePct: 0,
    mismatches: 0
  },
  falseCacheMissAutopsy: [],
  recommendedAction: "smithers_engine_pr",
  actionSummary: `Investigate eval execution failure on ${task.repo}: ${errorMessage.slice(0, 240)}`,
  frictionNotes: [errorMessage.slice(0, 400)],
  highlights: []
})

export const formatRepoProgressLine = (
  slotIndex: number,
  totalRepos: number,
  run: RepoEvalExecution
): string => {
  const modeTag = run.resumedFromCheckpoint ? `${run.runtime}:cached` : run.runtime
  const elapsedSec = (run.elapsedMs / 1000).toFixed(2)
  const cost = formatUsdFromMicroUsd(run.cloudCostMicroUsd)
  const speedup = `${run.report.metrics.speedupPct >= 0 ? "+" : ""}${round1(run.report.metrics.speedupPct)}%`
  const misses = run.report.falseCacheMissAutopsy.length
  return (
    `[${slotIndex + 1}/${totalRepos}] ${run.repo} | ${modeTag} | ` +
    `${run.cappedScore}/5 (${run.report.verdict}) | P50 ${speedup} | ` +
    `misses=${misses} | ${elapsedSec}s | ${cost}`
  )
}

export const renderWaveSummaryMarkdown = (params: {
  readonly waveName: string
  readonly waveFocus: string
  readonly config: ResolvedEvalConfig
  readonly repoRuns: ReadonlyArray<RepoEvalExecution>
  readonly aggregate: FullEvalAggregate
}): string => {
  const { aggregate, config, repoRuns, waveFocus, waveName } = params
  const totalElapsedMs = repoRuns.reduce((sum, r) => sum + r.elapsedMs, 0)
  const totalCostMicroUsd = repoRuns.reduce((sum, r) => sum + r.cloudCostMicroUsd, 0)
  const resumedCount = repoRuns.filter((r) => r.resumedFromCheckpoint).length

  const lines: Array<string> = [
    `# Smithers Cloud Customer-Onboarding Eval Wave Report`,
    ``,
    `- **Selection:** ${waveName} — ${waveFocus}`,
    `- **Runtime:** \`${config.runtime}\` (concurrency=${config.concurrency}, commits=${config.commitsToMeasure}, resume=${
      String(config.resume)
    })`,
    `- **Repos Evaluated:** ${repoRuns.length} (${resumedCount} resumed from durable checkpoint)`,
    `- **Cumulative Repo Time:** ${(totalElapsedMs / 1000).toFixed(2)}s`,
    `- **Total Cloud Cost / Reservation:** ${formatUsdFromMicroUsd(totalCostMicroUsd)} (budget cap: ${
      formatUsdFromMicroUsd(config.maxBudgetMicroUsd)
    })`,
    ``,
    `## Per-Repo Scorecard & Telemetry`,
    `| # | Repo | Mode | Elapsed | Cloud Cost | Score | Verdict | P50 Speedup | Cache Hit | False Misses | Top Cause |`,
    `| -: | ---- | ---- | ------: | ---------: | ----: | ------- | ----------: | --------: | -----------: | --------- |`,
    ...repoRuns.map((run, index) => {
      const mode = run.resumedFromCheckpoint ? `${run.runtime} (cached)` : run.runtime
      const elapsed = `${(run.elapsedMs / 1000).toFixed(2)}s`
      const cost = formatUsdFromMicroUsd(run.cloudCostMicroUsd)
      const speedup = `${round1(run.report.metrics.speedupPct)}%`
      const hit = `${round1(run.report.metrics.cacheHitRatePct)}%`
      const misses = run.report.falseCacheMissAutopsy.length
      const topCause = run.report.falseCacheMissAutopsy[0]?.category ?? (run.status === "crashed" ? "crashed" : "none")
      return `| ${
        index + 1
      } | \`${run.repo}\` | ${mode} | ${elapsed} | ${cost} | ${run.cappedScore}/5 | \`${run.report.verdict}\` | ${speedup} | ${hit} | ${misses} | \`${topCause}\` |`
    }),
    ``,
    formatMarkdownSummary(aggregate)
  ]

  return `${lines.join("\n")}\n`
}

export const aggregateAndWriteWaveArtifacts = (params: {
  readonly waveName: string
  readonly waveFocus: string
  readonly config: ResolvedEvalConfig
  readonly repoRuns: ReadonlyArray<RepoEvalExecution>
}): {
  readonly aggregate: FullEvalAggregate
  readonly totalElapsedMs: number
  readonly totalCloudCostMicroUsd: number
  readonly resumedCount: number
  readonly summaryJsonPath: string
  readonly summaryMarkdownPath: string
  readonly reportsJsonlPath: string
  readonly reviewAppFeedPath: string
  readonly markdown: string
} => {
  const { config, repoRuns, waveFocus, waveName } = params
  const corpus = loadCorpus100(config.corpusPath)
  const reports = repoRuns.map((run) => run.report)
  const aggregate = aggregateAllWaves(reports, corpus)

  const totalElapsedMs = repoRuns.reduce((sum, run) => sum + run.elapsedMs, 0)
  const totalCloudCostMicroUsd = repoRuns.reduce((sum, run) => sum + run.cloudCostMicroUsd, 0)
  const resumedCount = repoRuns.filter((run) => run.resumedFromCheckpoint).length

  const markdown = renderWaveSummaryMarkdown({
    waveName,
    waveFocus,
    config,
    repoRuns,
    aggregate
  })

  const reportsJsonlPath = join(config.outDir, "reports.jsonl")
  const summaryMarkdownPath = join(config.outDir, "summary.md")
  const summaryJsonPath = join(config.outDir, "summary.json")
  const reviewAppFeedPath = join(config.outDir, "review-app-feed.json")

  const reportsJsonlContent = `${reports.map((report) => JSON.stringify(report)).join("\n")}\n`
  atomicWriteFile(reportsJsonlPath, reportsJsonlContent)
  atomicWriteFile(summaryMarkdownPath, markdown)

  const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
  const waveSlug = config.wave !== null ? `wave-${config.wave}` : `tier-${config.tier ?? "all"}`

  const summaryPayload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    waveName,
    waveFocus,
    config,
    totalElapsedMs,
    totalCloudCostMicroUsd,
    resumedCount,
    aggregate,
    repoRuns
  }
  const summaryJsonContent = `${JSON.stringify(summaryPayload, null, 2)}\n`
  atomicWriteFile(summaryJsonPath, summaryJsonContent)

  const summaryDigest = sha256(summaryJsonContent)
  const markdownDigest = sha256(markdown)
  const reportsDigest = sha256(reportsJsonlContent)

  // Compact artifact manifest ready for `demos/review-app` & R2 publishing.
  const reviewAppFeed = {
    schemaVersion: 1,
    kind: "customer-onboarding-eval-wave",
    generatedAt: summaryPayload.generatedAt,
    wave: config.wave,
    tier: config.tier,
    runtime: config.runtime,
    waveName,
    kpis: {
      repoCount: repoRuns.length,
      validReports: aggregate.validReports,
      zeroTouch4To5RatePct: aggregate.overallZeroTouch4To5RatePct,
      ecstatic5RatePct: aggregate.overallEcstatic5RatePct,
      buyOrUseRatePct: aggregate.overallBuyOrUseRatePct,
      meanScore1to5: aggregate.overallMeanScore1to5,
      pooledSpeedupPct: aggregate.overallPooled.pooledSpeedupPct,
      meanCacheHitRatePct: aggregate.overallPooled.meanCacheHitRatePct,
      totalCloudCostMicroUsd
    },
    topFalseCacheMissCategories: aggregate.topFalseCacheMissCategories,
    default10PromotionSuggestions: aggregate.default10Promotion?.selectedDefault10 ?? [],
    r2Objects: [
      {
        id: `${waveSlug}-summary-json`,
        contentType: "application/json",
        sha256: summaryDigest,
        immutableKey: `evals/customer-onboarding/${waveSlug}/sha256/${summaryDigest}.summary.json`,
        latestKey: `evals/customer-onboarding/${waveSlug}/latest/summary.json`,
        localPath: summaryJsonPath
      },
      {
        id: `${waveSlug}-summary-md`,
        contentType: "text/markdown; charset=utf-8",
        sha256: markdownDigest,
        immutableKey: `evals/customer-onboarding/${waveSlug}/sha256/${markdownDigest}.summary.md`,
        latestKey: `evals/customer-onboarding/${waveSlug}/latest/summary.md`,
        localPath: summaryMarkdownPath
      },
      {
        id: `${waveSlug}-reports-jsonl`,
        contentType: "application/x-ndjson",
        sha256: reportsDigest,
        immutableKey: `evals/customer-onboarding/${waveSlug}/sha256/${reportsDigest}.reports.jsonl`,
        latestKey: `evals/customer-onboarding/${waveSlug}/latest/reports.jsonl`,
        localPath: reportsJsonlPath
      }
    ]
  }
  atomicWriteFile(reviewAppFeedPath, `${JSON.stringify(reviewAppFeed, null, 2)}\n`)

  return {
    aggregate,
    totalElapsedMs,
    totalCloudCostMicroUsd,
    resumedCount,
    summaryJsonPath,
    summaryMarkdownPath,
    reportsJsonlPath,
    reviewAppFeedPath,
    markdown
  }
}
