/**
 * Feature catalog, pure path/lexical/structural signal extractors and legacy
 * Contract 6 adapters for Smithers Predictive CI.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { isDocsExtension } from "@smthrs/targets/Analysis"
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
 * Ordered names of all 51 predictive features (34 historical/structural + 14
 * causal compiler/AST, import-closure, graph-cause and test-unit features + 3
 * causal transition, preexisting-failure and surface-affinity features).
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
  "direct_source_to_test_hit",
  "prior_target_failed",
  "target_transition_rate",
  "surface_affinity"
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
  directSourceToTestHit: 47,
  priorTargetFailed: 48,
  targetTransitionRate: 49,
  surfaceAffinity: 50
} as const

export {
  CONFIG_FILE_PATTERN,
  extensionOfPath,
  isDocsFile,
  projectOfLabel,
  TEST_PATH_PATTERN
} from "@smthrs/targets/Analysis"

/**
 * Return hierarchical directory prefixes for directory-level co-failure stats.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const directoriesOfPath = (file: string): ReadonlyArray<string> => {
  const path = file.startsWith("/") || file.endsWith("/") || file.includes("//")
    ? file.split("/").filter((part) => part !== "").join("/")
    : file
  const end = path.lastIndexOf("/")
  if (end < 0) return ["."]
  const dir = path.slice(0, end)
  const parent = dir.lastIndexOf("/")
  if (parent < 0) return [dir]
  const dirs = [dir, dir.slice(0, parent)]
  const second = dir.indexOf("/", dir.indexOf("/") + 1)
  if (second >= 0 && second < parent) dirs.push(dir.slice(0, second))
  return dirs
}

const stemPluralToken = (token: string): string => {
  if (token.length <= 3) return token
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`
  if (token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")) {
    return token.slice(0, -1)
  }
  return token
}

const stopTokens = new Set([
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

/**
 * Tokenize a file path or target label into lowercase identifier tokens.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const tokenizePath = (value: string): ReadonlyArray<string> => {
  const expanded = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  const rawParts = expanded.split(/[^a-z0-9]+/)
  const out = new Set<string>()
  for (const part of rawParts) {
    if (part.length < 2 || stopTokens.has(part)) continue
    const stemmed = stemPluralToken(part)
    if (!stopTokens.has(stemmed)) out.add(stemmed)
  }
  return [...out]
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
  return /(?:^|[\s:/_-])(docs?|documentation|readme|site|words|links?|spell|markdown|splash)(?:$|[\s:/_-])/.test(text)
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
  if (/(?:^|[\s:/_-])(typecheck|types?|check|tsc|build|compile|lib|size)(?:$|[\s:/_-])/.test(text)) return 0.65
  if (/(?:^|[\s:/_-])(e2e|integration|fuzz|replay|smoke)(?:$|[\s:/_-])/.test(text)) return 0.6
  if (/(?:^|[\s:/_-])(unit|tests?|specs?)(?:$|[\s:/_-])/.test(text)) return 0.75
  if (
    /(?:^|[\s:/_-])(preview|publish|deploy|release|upload|codecov|image|deps|changes|diff|artifacts?|reports?)(?:$|[\s:/_-])/
      .test(text)
  ) {
    return 0.2
  }
  return 0.55
}

const SURFACE_RULES: ReadonlyArray<{ readonly file: RegExp; readonly target: RegExp }> = [
  {
    file:
      /\.(?:tsx|jsx|vue|svelte|css|scss|less|html)$|(?:^|\/)(?:ui|dom|web|browser|browsers|client|components?|widgets?|dialog|modal|popover|tooltip|playwright|cypress|storybook|aria|a11y|frontend)(?:\/|[._-]|$)|(?:Dialog|Modal|Popover|Tooltip|Dropdown|Overlay|Drawer|Toast|Button|Input)[A-Za-z0-9]*\.(?:ts|tsx|js|jsx)$/,
    target:
      /(?:^|[\s:/_-])(browser|browsers|dom|ui|web|playwright|cypress|chromium|firefox|webkit|e2e|frontend|widget|react|vue|svelte|solid|angular)(?:$|[\s:/_-])/i
  },
  {
    file: /\.rs$|(?:^|\/)Cargo\.(?:toml|lock)$|(?:^|\/)rust(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])(rust|cargo|clippy|rustc|ffi|wasm)(?:$|[\s:/_-])/i
  },
  {
    file: /\.zig$|(?:^|\/)build\.zig(?:\.zon)?$|(?:^|\/)zig(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])zig(?:$|[\s:/_-])/i
  },
  {
    file: /\.py$|(?:^|\/)(?:pyproject\.toml|uv\.lock|requirements[^/]*\.txt)$|(?:^|\/)python(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])(python|pytest|py|mypy|ruff|uv)(?:$|[\s:/_-])/i
  },
  {
    file: /\.go$|(?:^|\/)go\.(?:mod|sum)$|(?:^|\/)golang(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])(go|golang)(?:$|[\s:/_-])/i
  },
  {
    file: /\.(?:c|cc|cpp|cxx|h|hpp)$|(?:^|\/)CMakeLists\.txt$/i,
    target: /(?:^|[\s:/_-])(cpp|cxx|native|ffi|cmake|clang|gcc)(?:$|[\s:/_-])/i
  },
  {
    file: /\.(?:ps1|bat|cmd)$|(?:^|\/)(?:windows|win32)(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])(windows|win32)(?:$|[\s:/_-])/i
  },
  {
    file: /(?:^|\/)(?:macos|darwin|osx)(?:\/|[._-]|$)/i,
    target: /(?:^|[\s:/_-])(macos|darwin|osx)(?:$|[\s:/_-])/i
  }
]

/**
 * Generalizable surface/language/platform affinity score (`0` or `1`) between
 * changed file paths and a candidate target label.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const surfaceAffinityOf = (files: ReadonlyArray<string>, target: string): number => {
  if (files.length === 0) return 0
  for (const rule of SURFACE_RULES) {
    if (!rule.target.test(target)) continue
    for (const file of files) {
      if (rule.file.test(file)) return 1
    }
  }
  return 0
}

/**
 * Normalize a target label to its sibling matrix family by stripping runtime,
 * compiler/semver version, boolean flag and shard axes while keeping distinct
 * OS families separate.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const matrixFamilyOf = (target: string): string =>
  target
    // Node version axis while preserving trailing OS segment (e.g. -node-22-linux -> -linux)
    .replace(/-node-(?:latest|\d+(?:\.\d+)*)(?=-|$)/gi, "")
    // Explicit slash shard suffix (e.g. -1/4, -2/4-ubuntu)
    .replace(/-\d+\/\d+(?:-.*)?$/i, "")
    // Strip trailing -latest OS qualifier so -ubuntu-latest / -ubuntu group cleanly
    .replace(/-(ubuntu|linux|macos|windows)-latest$/i, "-$1")
    // TypeScript / semver / version matrices (e.g. -ts-5.9, -5.6.3-latest, -6.0.3, -5.x, -latest)
    .replace(/-(?:ts-)?(?:\d+\.\d+(?:\.(?:\d+|x))?|\d+\.x|latest)(?:-(?:latest|\d+\.\d+(?:\.(?:\d+|x))?))?$/i, "")
    // Runtime axes anywhere as a hyphenated segment (-bun, -deno, -node)
    .replace(/-(?:bun|deno|node)(?=-|$)/gi, "")
    // Flush / mode / boolean flag axes (-flush-1, -flush-queued, -flush-true, -true, -false)
    .replace(/-flush-[a-z0-9]+$/i, "")
    .replace(/-(?:[a-z]+-)?(?:true|false)$/i, "")
    // Hyphenated shard suffixes (-1-4, -2-3 where 1 <= shard <= total and total >= 2)
    .replace(/-(\d{1,2})-(\d{1,2})$/, (match, a: string, b: string) =>
      Number(a) >= 1 && Number(a) <= Number(b) && Number(b) >= 2 ? "" : match)
    // Hardfork/epoch tags immediately before stripped shards (e.g. -t13)
    .replace(/-t\d{1,2}$/i, "")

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
  const docsOnly = features.extensions.length > 0 && features.extensions.every((ext) => isDocsExtension(ext))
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
