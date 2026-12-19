/**
 * Node host helpers for `smithers-ci predict` benchmark subcommands:
 * `convert-gh`, `benchmark` (historical replay optimization signal) and
 * `compare-reports`.
 *
 * Strictly enforces safe input parsing, zero hidden exclusions, no forbidden
 * repositories (`eliza` / `@elizaos`) and isolated output writes.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { gitArguments } from "../replay/GitArguments.ts"
import { buildBenchmarkReport } from "./BenchmarkAggregate.ts"
import { blockedRepoBenchmarkBundle } from "./BenchmarkFresh.ts"
import { evaluateHistoricalRepoBenchmark, type RepoBenchmarkBundle } from "./BenchmarkHistorical.ts"
import { emptyExclusionAccounting, normalizeArchivedGhRuns, selectCorpusSubset } from "./BenchmarkNormalize.ts"
import { compareBenchmarkReports, renderBenchmarkComparison, renderBenchmarkReport } from "./BenchmarkReport.ts"
import { PredictiveBenchmarkReport } from "./BenchmarkReportSchema.ts"
import {
  ArchivedGhRun,
  type BenchmarkScope,
  ExclusionAccounting,
  parsePinnedCorpus,
  type PinnedRepoEntry,
  resolveRepoSlug
} from "./BenchmarkSchema.ts"
import { type PredictiveConfig, PredictiveObservation, type Stage } from "./Contract.ts"
import { canonicalDigest, defaultPredictiveConfig } from "./Rules.ts"

// Hash the decompressed corpus so a different gzip timestamp cannot change the baseline.
const archivedText = (path: string, digest?: string): string => {
  const data = readFileSync(path)
  const bytes = path.endsWith(".gz") ? gunzipSync(data, { maxOutputLength: 32 * 1024 * 1024 }) : data
  if (digest !== undefined && createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error(`Archive checksum mismatch for ${path}`)
  }
  return bytes.toString("utf8")
}

const resolveArchivedPath = (corpusDir: string, entry: PinnedRepoEntry, slug: string): string => {
  if (entry.archivedRunsFile !== undefined) return resolve(corpusDir, entry.archivedRunsFile)
  const gz = resolve(corpusDir, "gh-runs", `${slug}.jsonl.gz`)
  return existsSync(gz) ? gz : resolve(corpusDir, "gh-runs", `${slug}.jsonl`)
}

const decodeGhRun = Schema.decodeUnknownSync(ArchivedGhRun)
const decodeObservation = Schema.decodeUnknownSync(PredictiveObservation)
const decodeExclusions = Schema.decodeUnknownSync(ExclusionAccounting)
const decodeReport = Schema.decodeUnknownSync(PredictiveBenchmarkReport)

/**
 * Parse a JSONL string of raw archived GitHub Actions workflow runs.
 *
 * @category parsing
 * @since 1.0.0
 * @throws {Error} When any non-empty line fails JSON or schema decoding.
 */
export const parseArchivedGhRunsJsonl = (text: string): ReadonlyArray<ArchivedGhRun> => {
  const out: Array<ArchivedGhRun> = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1}: ${(error as Error).message}`)
    }
    out.push(decodeGhRun(parsed))
  }
  return out
}

/**
 * Read an archive locked to a specific repository and workflow. Both the
 * durable flow and the standalone command validate the same input bytes.
 *
 * @category corpus
 * @since 1.0.0
 * @throws {Error} If the digest or the pinned workflow does not match.
 */
export const readPinnedRuns = (path: string, entry: PinnedRepoEntry): ReadonlyArray<ArchivedGhRun> => {
  const allowed = new Set(entry.runIds)
  const runs = parseArchivedGhRunsJsonl(archivedText(path, entry.archiveSha256))
    .filter((run) => allowed.has(run.runId))
  if (runs.some((run) => run.repo !== entry.repo || run.workflowId !== entry.workflowId)) {
    throw new Error(`Repository or workflow mismatch for ${entry.repo}`)
  }
  return runs
}

const parseObsLines = (text: string): ReadonlyArray<PredictiveObservation> => {
  const out: Array<PredictiveObservation> = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1}: ${(error as Error).message}`)
    }
    out.push(decodeObservation(parsed))
  }
  return out
}

/**
 * Convert an archived GitHub Actions runs JSONL file into normalized
 * `PredictiveObservation` JSONL and an explicit `ExclusionAccounting` ledger.
 *
 * @category normalization
 * @since 1.0.0
 * @throws {Error} When input decoding fails or references a forbidden repository.
 */
export const convertGhRunsFile = (params: {
  readonly inputPath: string
  readonly ecosystem?: string | undefined
  readonly criticalTargets?: ReadonlyArray<string> | undefined
}): {
  readonly jsonl: string
  readonly accounting: ExclusionAccounting
  readonly observationsCount: number
} => {
  const raw = archivedText(params.inputPath)
  const runs = parseArchivedGhRunsJsonl(raw)
  const normalized = normalizeArchivedGhRuns(runs, {
    ecosystem: params.ecosystem,
    criticalTargets: params.criticalTargets
  })
  const jsonl = normalized.observations.length === 0
    ? ""
    : `${normalized.observations.map((entry) => JSON.stringify(entry)).join("\n")}\n`
  return {
    jsonl,
    accounting: normalized.accounting,
    observationsCount: normalized.observations.length
  }
}

const resolveGitHead = (cwd: string): string => {
  try {
    const out = execFileSync("git", gitArguments(["--no-optional-locks", "rev-parse", "--verify", "HEAD"]), {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim()
    return out
  } catch {
    return "unknown"
  }
}

/**
 * Options for running the CLI historical-replay benchmark over a pinned corpus.
 *
 * @category models
 * @since 1.0.0
 */
export interface HistoricalCorpusBenchmarkOptions {
  readonly corpusPath: string
  readonly repoRoot: string
  readonly scope?: BenchmarkScope | undefined
  readonly onlyRepos?: ReadonlyArray<string> | undefined
  readonly stage?: Stage | undefined
  readonly holdoutFraction?: number | undefined
  readonly seed?: number | undefined
  readonly maxFastRepos?: number | undefined
  readonly maxFastRunsPerRepo?: number | undefined
  readonly config?: PredictiveConfig | undefined
  readonly generatedAt?: string | undefined
}

/**
 * Run a repeatable `historical-replay` benchmark over a pinned corpus manifest
 * (`packages/ci/benchmarks/predictive-repos.json`) using real Smithers
 * Predictive CI training, scoring and chronological evaluation.
 *
 * Never certifies release readiness (`certification.eligible` is always `false`).
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {Error} When the corpus manifest is missing, malformed or forbidden.
 */
export const runHistoricalCorpusBenchmark = (
  options: HistoricalCorpusBenchmarkOptions
): {
  readonly report: PredictiveBenchmarkReport
  readonly markdown: string
} => {
  const rawText = readFileSync(options.corpusPath, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(`Invalid corpus JSON at ${options.corpusPath}: ${(error as Error).message}`)
  }
  const corpus = parsePinnedCorpus(parsed)
  const scope: BenchmarkScope = options.scope ?? "fast"
  const stage: Stage = options.stage ?? "pr"
  const holdoutFraction = options.holdoutFraction ?? 0.3
  const seed = options.seed ?? 20261215
  if (!(holdoutFraction >= 0.05 && holdoutFraction <= 0.5)) {
    throw new Error("Benchmark holdout must be between 0.05 and 0.5")
  }
  const config = options.config ?? defaultPredictiveConfig

  const subset = selectCorpusSubset(corpus, {
    scope,
    onlyRepos: options.onlyRepos,
    maxFastRepos: options.maxFastRepos,
    maxFastRunsPerRepo: options.maxFastRunsPerRepo
  })

  const corpusDir = dirname(resolve(options.corpusPath))
  const bundles: Array<RepoBenchmarkBundle> = []

  for (const entry of subset.entries) {
    const slug = resolveRepoSlug(entry)
    const archivedPath = resolveArchivedPath(corpusDir, entry, slug)
    const obsPath = entry.observationsFile !== undefined
      ? resolve(corpusDir, entry.observationsFile)
      : resolve(corpusDir, "observations", `${slug}.jsonl`)
    const exclPath = entry.exclusionsFile !== undefined
      ? resolve(corpusDir, entry.exclusionsFile)
      : resolve(corpusDir, "observations", `${slug}.exclusions.json`)

    const allowedRunIds = new Set(entry.runIds.map(String))
    if (existsSync(archivedPath)) {
      const runs = readPinnedRuns(archivedPath, entry)
      const normalized = normalizeArchivedGhRuns(runs, {
        ecosystem: entry.ecosystem ?? "typescript",
        criticalTargets: entry.criticalTargets,
        mandatoryPolicy: config.mandatory,
        requireCompleteRoster: true,
        ciJobs: entry.ciJobs,
        pinnedRunIds: entry.runIds
      })
      const constraints = normalized.missingPinnedRunIds.length > 0
        ? [`Missing ${normalized.missingPinnedRunIds.length} pinned runIds in ${archivedPath}.`]
        : []
      bundles.push(
        evaluateHistoricalRepoBenchmark(entry, normalized.observations, normalized.accounting, {
          stage,
          holdoutFraction,
          seed,
          config,
          externalConstraints: constraints
        })
      )
      continue
    }

    if (existsSync(obsPath)) {
      const allObs = parseObsLines(readFileSync(obsPath, "utf8"))
      const filtered = allObs.filter((obs) => obs.runId !== undefined && allowedRunIds.has(obs.runId))
      const distinctRuns = new Set(filtered.map((obs) => `${obs.commit}:${obs.runId}`)).size
      const hasLedger = existsSync(exclPath) && filtered.length === allObs.length
      const accounting = hasLedger
        ? decodeExclusions(JSON.parse(readFileSync(exclPath, "utf8")))
        : emptyExclusionAccounting(distinctRuns)
      const constraints = hasLedger
        ? []
        : [`No matching companion exclusions ledger at ${exclPath}; exclusion completeness unverified.`]
      bundles.push(
        evaluateHistoricalRepoBenchmark(entry, filtered, accounting, {
          stage,
          holdoutFraction,
          seed,
          config,
          externalConstraints: constraints
        })
      )
      continue
    }

    bundles.push(
      blockedRepoBenchmarkBundle(
        entry,
        "historical-replay",
        stage,
        `Missing historical data input (checked ${archivedPath} and ${obsPath}).`
      )
    )
  }

  const report = buildBenchmarkReport({
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    smithersCommit: resolveGitHead(options.repoRoot),
    configDigest: canonicalDigest(config),
    mode: "historical-replay",
    scope,
    stage,
    seed,
    holdoutFraction,
    corpusDigest: subset.corpusDigest,
    resourceProfile: null,
    workers: config.economics.parallelRunners,
    bundles
  })

  return { report, markdown: renderBenchmarkReport(report) }
}

/**
 * Load and compare two versioned `PredictiveBenchmarkReport` JSON files.
 *
 * @category reporting
 * @since 1.0.0
 * @throws {Error} When either file cannot be parsed or fails schema validation.
 */
export const compareBenchmarkReportFiles = (baselinePath: string, candidatePath: string) => {
  const base = decodeReport(JSON.parse(readFileSync(baselinePath, "utf8")))
  const cand = decodeReport(JSON.parse(readFileSync(candidatePath, "utf8")))
  const comparison = compareBenchmarkReports(base, cand)
  return { comparison, markdown: renderBenchmarkComparison(comparison) }
}
