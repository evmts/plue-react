/**
 * Feature catalog, pure path/lexical/structural signal extractors and legacy
 * Contract 6 adapters for Smithers Predictive CI.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { Features as LegacyFeatures, Row as LegacyRow } from "../contract/Selection.vibe"
import type { PredictiveObservation } from "./Contract.ts"

/**
 * Milliseconds in one day.
 *
 * @category constants
 * @since 1.0.0
 */
export const DAY_MS = 86_400_000

/**
 * Ordered names of all 48 predictive features (34 historical/structural + 14
 * causal compiler/AST, import-closure, graph-cause and test-unit features).
 *
 * @category constants
 * @since 1.0.0
 */
export const FEATURE_NAMES = [
  "graph_distance_norm",
  "graph_reachable",
  "same_project",
  "max_dir_prefix_ratio",
  "token_overlap_dice",
  "direct_test_file_match",
  "target_kind_prior",
  "docs_only_change",
  "docs_target_match",
  "config_build_change",
  "test_count_log",
  "changed_files_log",
  "changed_projects_log",
  "changed_lines_log",
  "target_duration_log",
  "dependency_count_log",
  "dependent_count_log",
  "file_target_max_rate",
  "file_target_noisy_or",
  "file_target_ever_failed",
  "file_target_recency",
  "dir_target_max_rate",
  "ext_target_max_rate",
  "project_pair_rate",
  "target_fail_rate_7d",
  "target_fail_rate_14d",
  "target_fail_rate_28d",
  "target_fail_rate_56d",
  "target_fail_rate_decayed",
  "target_fail_streak_log",
  "target_flake_rate_28d",
  "target_novelty",
  "file_churn_14d_log",
  "file_churn_56d_log",
  "direct_input_match",
  "affected_input_ratio",
  "conservative_selection",
  "import_reachable",
  "import_distance_norm",
  "symbol_overlap_ratio",
  "affected_test_files_log",
  "affected_test_file_ratio",
  "exported_signature_change",
  "runtime_body_change",
  "type_only_change",
  "comment_only_change",
  "has_open_import",
  "direct_source_to_test_hit"
] as const

/**
 * Feature name union.
 *
 * @category models
 * @since 1.0.0
 */
export type FeatureName = (typeof FEATURE_NAMES)[number]

/**
 * Total number of numeric features produced per candidate target.
 *
 * @category constants
 * @since 1.0.0
 */
export const FEATURE_COUNT = FEATURE_NAMES.length

/**
 * Feature index constants for fast typed-array lookup.
 *
 * @category constants
 * @since 1.0.0
 */
export const FI = {
  graphDistanceNorm: 0,
  graphReachable: 1,
  sameProject: 2,
  maxDirPrefixRatio: 3,
  tokenOverlapDice: 4,
  directTestFileMatch: 5,
  targetKindPrior: 6,
  docsOnlyChange: 7,
  docsTargetMatch: 8,
  configBuildChange: 9,
  testCountLog: 10,
  changedFilesLog: 11,
  changedProjectsLog: 12,
  changedLinesLog: 13,
  targetDurationLog: 14,
  dependencyCountLog: 15,
  dependentCountLog: 16,
  fileTargetMaxRate: 17,
  fileTargetNoisyOr: 18,
  fileTargetEverFailed: 19,
  fileTargetRecency: 20,
  dirTargetMaxRate: 21,
  extTargetMaxRate: 22,
  projectPairRate: 23,
  targetFailRate7d: 24,
  targetFailRate14d: 25,
  targetFailRate28d: 26,
  targetFailRate56d: 27,
  targetFailRateDecayed: 28,
  targetFailStreakLog: 29,
  targetFlakeRate28d: 30,
  targetNovelty: 31,
  fileChurn14dLog: 32,
  fileChurn56dLog: 33,
  directInputMatch: 34,
  affectedInputRatio: 35,
  conservativeSelection: 36,
  importReachable: 37,
  importDistanceNorm: 38,
  symbolOverlapRatio: 39,
  affectedTestFilesLog: 40,
  affectedTestFileRatio: 41,
  exportedSignatureChange: 42,
  runtimeBodyChange: 43,
  typeOnlyChange: 44,
  commentOnlyChange: 45,
  hasOpenImport: 46,
  directSourceToTestHit: 47
} as const

const DOCS_EXT = new Set([".md", ".mdx", ".txt", ".rst", ".adoc", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"])
const DOCS_BASENAME = /^(?:readme|license|copying|notice|changelog|authors|contributors|contributing|code_of_conduct)/i

/**
 * Regex matching build, manifest, lockfile and workflow configuration files.
 *
 * @category constants
 * @since 1.0.0
 */
export const CONFIG_FILE_PATTERN =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|tsconfig(?:\.[^/]+)?\.json|cargo\.toml|cargo\.lock|go\.mod|go\.sum|pyproject\.toml|poetry\.lock|requirements[^/]*\.txt|gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?|makefile|justfile|dockerfile(?:\.[^/]+)?|workspace(?:\.[^/]+)?|package\.(?:ts|vibe)|\.github\/workflows\/.+|[^/]+\.config\.[^/]+)$/i

/**
 * Regex matching test file paths across common language conventions.
 *
 * @category constants
 * @since 1.0.0
 */
export const TEST_PATH_PATTERN = /(^|[/._-])(tests?|spec|__tests__)([/._-]|$)/i

/**
 * Extract the project directory from a target label.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const projectOfLabel = (label: string): string => {
  const path = label.replace(/#.*$/, "").replace(/^\/\//, "").replace(/:[^:]*$/, "")
  return path === "" ? "." : path
}

/**
 * Extract normalized lowercase extension from a file path, or `(none)`.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const extensionOfPath = (file: string): string => {
  const slash = file.lastIndexOf("/")
  const name = slash === -1 ? file : file.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot).toLowerCase() : "(none)"
}

/**
 * Return hierarchical directory prefixes for directory-level co-failure stats.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const directoriesOfPath = (file: string): ReadonlyArray<string> => {
  const parts = file.split("/").filter((part) => part !== "")
  if (parts.length <= 1) return ["."]
  const dirs = new Set<string>()
  dirs.add(parts.slice(0, -1).join("/"))
  if (parts.length >= 3) dirs.add(parts.slice(0, -2).join("/"))
  dirs.add(parts.slice(0, Math.min(2, parts.length - 1)).join("/"))
  return [...dirs]
}

/**
 * Tokenize a file path or target label into lowercase identifier tokens.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const tokenizePath = (value: string): ReadonlyArray<string> => {
  const stop = new Set([
    "src",
    "test",
    "tests",
    "spec",
    "index",
    "packages",
    "apps",
    "lib",
    "dist",
    "build",
    "ts",
    "js"
  ])
  const expanded = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  const parts = expanded.split(/[^a-z0-9]+/).filter((token) => token.length >= 2 && !stop.has(token))
  return [...new Set(parts)]
}

/**
 * Check whether a file path is documentation or static image asset only.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const isDocsFile = (file: string): boolean => {
  const normalized = file.toLowerCase()
  const slash = normalized.lastIndexOf("/")
  const base = slash === -1 ? normalized : normalized.slice(slash + 1)
  if (DOCS_BASENAME.test(base)) return true
  return DOCS_EXT.has(extensionOfPath(normalized))
}

/**
 * Check whether a target label represents documentation or prose checks.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const isDocsTarget = (label: string, rule?: string): boolean => {
  const text = `${label} ${rule ?? ""}`.trim().toLowerCase()
  return /(?:^|[\s:/_-])(docs?|readme|site|words|links?|spell|markdown|splash)(?:$|[\s:/_-])/.test(text)
}

/**
 * Static target-kind risk prior used for cold-start structural ranking.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const targetKindPrior = (label: string, rule?: string): number => {
  const text = `${label} ${rule ?? ""}`.trim().toLowerCase()
  if (isDocsTarget(label, rule)) return 0.2
  if (/(?:^|[\s:/_-])(bench|benchmark|perf)(?:$|[\s:/_-])/.test(text)) return 0.25
  if (/(?:^|[\s:/_-])(fmt|format|dprint|prettier|lint|eslint|cspell)(?:$|[\s:/_-])/.test(text)) return 0.45
  if (/(?:^|[\s:/_-])(typecheck|check|tsc|build|compile|lib)(?:$|[\s:/_-])/.test(text)) return 0.65
  if (/(?:^|[\s:/_-])(e2e|integration|fuzz|replay)(?:$|[\s:/_-])/.test(text)) return 0.6
  if (/(?:^|[\s:/_-])(unit|test|spec)(?:$|[\s:/_-])/.test(text)) return 0.75
  return 0.55
}

/**
 * File basename stem without `.test` / `.spec` and extension.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const stemOfPath = (file: string): string => {
  const slash = file.lastIndexOf("/")
  const name = (slash === -1 ? file : file.slice(slash + 1)).toLowerCase()
  return name.replace(/(?:\.(?:test|spec))?\.[^.]+$/, "")
}

/**
 * Ratio of shared leading directory segments between `file` and `project`.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const commonDirPrefixRatio = (file: string, project: string): number => {
  if (project === ".") return 0.25
  const fileDirs = file.split("/").slice(0, -1)
  const projDirs = project.split("/").filter((part) => part !== "")
  if (projDirs.length === 0) return 0.25
  let shared = 0
  const bound = Math.min(fileDirs.length, projDirs.length)
  while (shared < bound && fileDirs[shared] === projDirs[shared]) shared += 1
  return shared / projDirs.length
}

/**
 * Sorensen-Dice lexical similarity between token sets.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const diceSimilarity = (left: ReadonlySet<string>, right: ReadonlyArray<string>): number => {
  if (left.size === 0 || right.length === 0) return 0
  let overlap = 0
  for (const token of right) if (left.has(token)) overlap += 1
  return (2 * overlap) / (left.size + right.length)
}

/**
 * Convert legacy Contract 6 `Selection.Features` to the 34-feature vector.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const vectorFromLegacyFeatures = (target: string, features: LegacyFeatures): Float64Array => {
  const out = new Float64Array(FEATURE_COUNT)
  const distance = features.graphDistance
  const docsOnly = features.extensions.length > 0 && features.extensions.every((ext) => DOCS_EXT.has(ext.toLowerCase()))
  out[FI.graphDistanceNorm] = distance < 0 ? 1 : distance / (1 + distance)
  out[FI.graphReachable] = distance >= 0 ? 1 : 0
  out[FI.sameProject] = distance === 0 ? 1 : 0
  out[FI.maxDirPrefixRatio] = distance === 0 ? 1 : 0
  out[FI.targetKindPrior] = targetKindPrior(target)
  out[FI.docsOnlyChange] = docsOnly ? 1 : 0
  out[FI.docsTargetMatch] = docsOnly && isDocsTarget(target) ? 1 : 0
  out[FI.testCountLog] = Math.log1p(features.testCount)
  out[FI.targetFailRate7d] = features.failureRates.d7
  out[FI.targetFailRate14d] = features.failureRates.d14
  out[FI.targetFailRate28d] = features.failureRates.d28
  out[FI.targetFailRate56d] = features.failureRates.d56
  out[FI.targetFailRateDecayed] = features.failureRates.d7 * 0.5 + features.failureRates.d14 * 0.3 +
    features.failureRates.d56 * 0.2
  out[FI.fileChurn14dLog] = Math.log1p(features.fileChanges.d14)
  out[FI.fileChurn56dLog] = Math.log1p(features.fileChanges.d56)
  out[FI.importDistanceNorm] = 1
  return out
}

/**
 * Adapt a legacy Contract 6 ledger entry into a `PredictiveObservation`.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const observationFromLegacyEntry = (
  entry: { readonly at: number; readonly row: LegacyRow },
  durationMs = 1000
): PredictiveObservation => ({
  commit: entry.row.commit,
  at: entry.at,
  target: entry.row.target,
  project: entry.row.features.project,
  files: entry.row.features.extensions.map((ext, index) => ext === "(none)" ? `file_${index}` : `file_${index}${ext}`),
  attempts: [...entry.row.attempts],
  failed: entry.row.failed,
  flaky: entry.row.flaky,
  durationMs,
  graphDistance: entry.row.features.graphDistance,
  testCount: entry.row.features.testCount
})

/**
 * Optional per-target metadata extracted from a decoded `smthrs` plan JSON
 * payload (rule name, tags, mandatory flag and dependency count).
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const extractTargetMetadata = (
  plan: unknown
): ReadonlyMap<
  string,
  {
    readonly rule?: string
    readonly tags?: ReadonlyArray<string>
    readonly mandatory?: boolean
    readonly dependencyCount?: number
    readonly dependencies?: ReadonlyArray<string>
  }
> => {
  const out = new Map<
    string,
    {
      readonly rule?: string
      readonly tags?: ReadonlyArray<string>
      readonly mandatory?: boolean
      readonly dependencyCount?: number
      readonly dependencies?: ReadonlyArray<string>
    }
  >()
  if (plan === null || typeof plan !== "object") return out
  const rawTargets = (plan as Readonly<Record<string, unknown>>)["targets"]
  if (!Array.isArray(rawTargets)) return out
  for (const entry of rawTargets) {
    if (entry === null || typeof entry !== "object") continue
    const rec = entry as Readonly<Record<string, unknown>>
    const label = rec["label"]
    if (typeof label !== "string" || label === "") continue
    const rule = typeof rec["rule"] === "string" && rec["rule"] !== ""
      ? rec["rule"]
      : typeof rec["target"] === "string" && rec["target"] !== ""
      ? rec["target"]
      : undefined
    const rawTags = rec["tags"]
    const tags = Array.isArray(rawTags) ? rawTags.filter((t): t is string => typeof t === "string") : undefined
    const mandatory = typeof rec["mandatory"] === "boolean" ? rec["mandatory"] : undefined
    const deps = rec["dependencies"]
    const dependencies = Array.isArray(deps) ? deps.filter((d): d is string => typeof d === "string") : undefined
    const dependencyCount = dependencies?.length
    out.set(label, {
      ...(rule === undefined ? {} : { rule }),
      ...(tags === undefined ? {} : { tags }),
      ...(mandatory === undefined ? {} : { mandatory }),
      ...(dependencyCount === undefined ? {} : { dependencyCount }),
      ...(dependencies !== undefined && dependencies.length > 0 ? { dependencies } : {})
    })
  }
  return out
}
