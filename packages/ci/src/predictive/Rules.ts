/**
 * Built-in Predictive CI stage policies, acceptance bars, mandatory check
 * rules, kill-switch helper and canonical SHA-256 hashing.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { digestSync } from "@smthrs/crypto/Sha256"
import type {
  CandidateTarget,
  EconomicsConfig,
  MandatoryPolicy,
  PredictiveConfig,
  Stage,
  StagePolicy
} from "./Contract.ts"

/**
 * Built-in stage policies from agent inner loop (95/95) through deterministic
 * release (100% required coverage, never skipping).
 *
 * @category constants
 * @since 1.0.0
 */
export const stagePolicies: Readonly<Record<Stage, StagePolicy>> = {
  agent: {
    stage: "agent",
    targetChangeRecall: 0.95,
    targetTestRecall: 0.9,
    targetComputeSavings: 0.95,
    allowSkipping: true,
    deterministicOnly: false,
    minGenuineFailingChanges: 30,
    minShadowDays: 7,
    densityExponent: 0.55,
    maxMissRateBudget: 0.05
  },
  local: {
    stage: "local",
    targetChangeRecall: 0.99,
    targetTestRecall: 0.92,
    targetComputeSavings: 0.9,
    allowSkipping: true,
    deterministicOnly: false,
    minGenuineFailingChanges: 50,
    minShadowDays: 14,
    densityExponent: 0.5,
    maxMissRateBudget: 0.01
  },
  draft: {
    stage: "draft",
    targetChangeRecall: 0.995,
    targetTestRecall: 0.95,
    targetComputeSavings: 0.85,
    allowSkipping: true,
    deterministicOnly: false,
    minGenuineFailingChanges: 100,
    minShadowDays: 14,
    densityExponent: 0.45,
    maxMissRateBudget: 0.005
  },
  pr: {
    stage: "pr",
    targetChangeRecall: 0.999,
    targetTestRecall: 0.95,
    targetComputeSavings: 0.8,
    allowSkipping: true,
    deterministicOnly: false,
    minGenuineFailingChanges: 300,
    minShadowDays: 30,
    densityExponent: 0.4,
    maxMissRateBudget: 0.001
  },
  merge: {
    stage: "merge",
    targetChangeRecall: 0.9999,
    targetTestRecall: 0.98,
    targetComputeSavings: 0.5,
    allowSkipping: true,
    deterministicOnly: false,
    minGenuineFailingChanges: 1000,
    minShadowDays: 30,
    densityExponent: 0.25,
    maxMissRateBudget: 0.0001
  },
  release: {
    stage: "release",
    targetChangeRecall: 1,
    targetTestRecall: 1,
    targetComputeSavings: 0,
    allowSkipping: false,
    deterministicOnly: true,
    minGenuineFailingChanges: 0,
    minShadowDays: 0,
    densityExponent: 0,
    maxMissRateBudget: 0
  }
}

/**
 * Monotonic safety rank for delivery stages (`agent` least strict -> `release` strictest).
 *
 * @category constants
 * @since 1.0.0
 */
export const STAGE_RANK: Readonly<Record<Stage, number>> = {
  agent: 0,
  local: 1,
  draft: 2,
  pr: 3,
  merge: 4,
  release: 5
}

/**
 * Infer delivery stage from host/CI environment variables. Generic CI, push and
 * merge-group runs never inherit `local` or `agent` permissions.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const inferEnvironmentStage = (environment: Readonly<Record<string, string | undefined>>): Stage => {
  const event = environment["GITHUB_EVENT_NAME"]?.trim()
  const ref = environment["GITHUB_REF"]?.trim() ?? ""
  if (event === "release" || /^refs\/tags\//.test(ref)) return "release"
  if (event === "merge_group") return "merge"
  if (event === "pull_request") {
    return environment["GITHUB_EVENT_DRAFT"]?.trim().toLowerCase() === "true" ? "draft" : "pr"
  }
  const inCi = Boolean(environment["CI"]?.trim()) || Boolean(environment["GITHUB_ACTIONS"]?.trim())
  if (event === "push" || inCi) return "merge"
  if (environment["SMITHERS_AGENT"] !== undefined && environment["SMITHERS_AGENT"].trim() !== "") return "agent"
  return "local"
}

/**
 * Resolve effective stage by allowing an explicit `requested` stage only to
 * tighten safety beyond `detected`, never to downgrade CI, PR, merge or release.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const resolveStage = (detected: Stage, requested: Stage | undefined): Stage => {
  if (requested === undefined) return detected
  return STAGE_RANK[requested] > STAGE_RANK[detected] ? requested : detected
}

/**
 * Multi-repository evidence requirements for general availability claims.
 *
 * @category constants
 * @since 1.0.0
 */
export const evidenceRequirements = {
  minRepositories: 50,
  minEcosystems: 8,
  minChanges: 1_000_000,
  minObservations: 100_000_000,
  minGenuineFailingChanges: 30_000,
  minShadowDays: 30,
  minReposMeetingHalfSavings: 0.8,
  minSavingsPerQualifyingRepo: 0.5,
  minSavingsToPriceRatio: 5
} as const

/**
 * Target recall-to-compute curve goals.
 *
 * @category constants
 * @since 1.0.0
 */
export const curveGoals: ReadonlyArray<{ readonly recall: number; readonly maxComputeFraction: number }> = [
  { recall: 0.9, maxComputeFraction: 0.05 },
  { recall: 0.95, maxComputeFraction: 0.1 },
  { recall: 0.99, maxComputeFraction: 0.15 },
  { recall: 0.999, maxComputeFraction: 0.2 },
  { recall: 0.9999, maxComputeFraction: 0.4 },
  { recall: 1.0, maxComputeFraction: 1.0 }
]

/**
 * Cold-start savings goals at 99.9% change recall by observed history size.
 *
 * @category constants
 * @since 1.0.0
 */
export const coldStartGoals: ReadonlyArray<{
  readonly changes: number
  readonly minSavings: number
  readonly maxTargetSavings: number
}> = [
  { changes: 0, minSavings: 0.1, maxTargetSavings: 0.2 },
  { changes: 100, minSavings: 0.3, maxTargetSavings: 0.3 },
  { changes: 1_000, minSavings: 0.5, maxTargetSavings: 0.5 },
  { changes: 10_000, minSavings: 0.7, maxTargetSavings: 0.7 },
  { changes: 100_000, minSavings: 0.8, maxTargetSavings: 0.9 }
]

/**
 * Facebook Predictive Test Selection parity and weekly check bars
 * (Machalica et al., arXiv:1810.05286).
 *
 * @category constants
 * @since 1.0.0
 */
export const paperBars = {
  facebookTestRecall: 0.95,
  facebookChangeRecall: 0.999,
  facebookMaxSelectionRate: 0.33,
  weeklyTestRecall: 0.9,
  weeklyMaxSelectionRate: 0.3
} as const

/**
 * Simultaneous performance targets (MVP, product acceptance, stretch).
 *
 * @category constants
 * @since 1.0.0
 */
export const performanceTargets = {
  mvp: {
    changeRecall: 0.99,
    testRecall: 0.9,
    skippedFraction: 0.5,
    computeSaved: 0.4,
    firstFailureSpeedup: 2,
    greenSpeedup: 1.5,
    predictionP95Ms: 2000,
    maxCostPerChangeUsd: 0.05,
    maxInstallMinutes: 30
  },
  acceptance: {
    changeRecall: 0.999,
    testRecall: 0.95,
    skippedFraction: 0.8,
    computeSaved: 0.8,
    firstFailureSpeedup: 5,
    greenSpeedup: 3,
    predictionP95Ms: 200,
    maxCostPerChangeUsd: 0.001,
    maxInstallMinutes: 5
  },
  stretch: {
    changeRecall: 0.9999,
    testRecall: 0.99,
    skippedFraction: 0.95,
    computeSaved: 0.9,
    firstFailureSpeedup: 10,
    greenSpeedup: 5,
    predictionP95Ms: 50,
    maxCostPerChangeUsd: 0.0001,
    maxInstallMinutes: 1
  }
} as const

/**
 * Default mandatory protection rules guarding security, release and workflow integrity.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultMandatoryPolicy: MandatoryPolicy = {
  mandatoryPatterns: ["**:security*", "**:auth*", "**:release*", "**:migrations*"],
  criticalTags: ["security", "critical", "auth", "crypto", "migration", "release", "required", "compliance"],
  criticalFilePatterns: [
    ".github/workflows/**",
    "SECURITY*",
    "CODEOWNERS",
    ".github/CODEOWNERS",
    "WORKSPACE*",
    ".smithers/WORKSPACE*"
  ],
  escalateAllOnCriticalFile: true
}

/**
 * Default economic configuration ($0.008/min Linux runner, 4 parallel runners).
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultEconomics: EconomicsConfig = {
  runnerCostUsdPerSec: 0.008 / 60,
  pricePerChangeUsd: 0.0001,
  parallelRunners: 4,
  fixedOverheadMs: 0
}

/**
 * Safe default configuration: shadow mode enabled, skipping blocked until
 * verified evidence passes, all mandatory protections active.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultPredictiveConfig: PredictiveConfig = {
  enabled: true,
  defaultStage: "local",
  mode: "shadow",
  mandatory: defaultMandatoryPolicy,
  economics: defaultEconomics,
  maxModelAgeHours: 168,
  driftWindowHours: 24
}

/**
 * Check whether the one-setting kill switch is active in `env` or `config`.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const killSwitchActive = (
  env: Readonly<Record<string, string | undefined>>,
  config?: Pick<PredictiveConfig, "enabled">
): boolean => {
  if (config !== undefined && !config.enabled) return true
  const primary = env["SMITHERS_PREDICTIVE_CI"]?.trim().toLowerCase()
  if (primary === "0" || primary === "off" || primary === "false" || primary === "disabled") return true
  const explicitOff = env["SMITHERS_CI_PREDICTIVE_OFF"]?.trim().toLowerCase()
  return explicitOff === "1" || explicitOff === "true" || explicitOff === "yes" || explicitOff === "on"
}

/**
 * Linear-time, ReDoS-free wildcard matcher supporting `*` and `**`.
 *
 * @category matching
 * @since 1.0.0
 * @throws {never}
 */
export const matchesPattern = (pattern: string, value: string): boolean => {
  let pi = 0
  let vi = 0
  let starPi = -1
  let starVi = -1
  let starMatchesSlash = false
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === "*") {
      const doubleStar = pattern[pi + 1] === "*"
      starMatchesSlash = doubleStar
      pi += doubleStar ? 2 : 1
      if (doubleStar && pattern[pi] === "/") pi += 1
      starPi = pi
      starVi = vi
    } else if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi += 1
      vi += 1
    } else if (starPi !== -1 && (starMatchesSlash || value[starVi] !== "/")) {
      starVi += 1
      vi = starVi
      pi = starPi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1
  return pi === pattern.length
}

/**
 * Determine whether `candidate` is mandatory and must never be skipped.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const isMandatoryTarget = (
  candidate: Pick<CandidateTarget, "target" | "mandatory" | "tags" | "rule">,
  policy: MandatoryPolicy = defaultMandatoryPolicy
): boolean => {
  if (candidate.mandatory === true) return true
  const criticalSet = new Set(policy.criticalTags.map((tag) => tag.toLowerCase()))
  if (candidate.tags !== undefined && candidate.tags.some((tag) => criticalSet.has(tag.toLowerCase()))) return true
  if (candidate.rule !== undefined && criticalSet.has(candidate.rule.toLowerCase())) return true
  return policy.mandatoryPatterns.some((pattern) => matchesPattern(pattern, candidate.target))
}

/**
 * Determine whether any changed file matches a critical file pattern.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const hasCriticalFileChange = (
  files: ReadonlyArray<string>,
  policy: MandatoryPolicy = defaultMandatoryPolicy
): boolean => files.some((file) => policy.criticalFilePatterns.some((pattern) => matchesPattern(pattern, file)))

/**
 * Deterministic code-unit string comparator (`-1`, `0`, `1`).
 *
 * @category hashing
 * @since 1.0.0
 * @throws {never}
 */
export const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/**
 * Deterministic canonical JSON serializer sorting object keys recursively.
 *
 * @category hashing
 * @since 1.0.0
 * @throws {never}
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  const entries = Object.entries(value as Readonly<Record<string, unknown>>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => compareText(a, b))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`
}

/**
 * Deterministic SHA-256 hex digest of any canonicalizable JSON value.
 *
 * @category hashing
 * @since 1.0.0
 * @throws {never}
 */
export const canonicalDigest = (value: unknown): string => digestSync(canonicalJson(value))
