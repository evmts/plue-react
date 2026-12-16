/**
 * Strictly causal Git and live-workspace snapshot extractor for Smithers
 * Predictive CI.
 *
 * Reads historical revisions exclusively from Git objects at `<= commit` (never
 * from HEAD or future commits), memoizes parsed syntax trees by Git blob SHA
 * for fast multi-commit replay, and shares the exact pure `Impact` analyzer
 * with live checks so training, replay and live serving maintain causal parity.
 *
 * @since 1.0.0
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { gitArguments } from "../replay/GitArguments.ts"
import type { PredictiveObservation } from "./Contract.ts"
import {
  analyzeSnapshotImpact,
  type ModuleSyntax,
  parseTargetGraph,
  type SnapshotImpactResult,
  type WorkspacePackageEntry
} from "./Impact.ts"
import { compareText } from "./Rules.ts"

const MAX_GIT_BUFFER = 64 * 1024 * 1024
const MAX_READ_BYTES = 1024 * 1024

/**
 * Injectable synchronous git runner for deterministic testing and fault
 * injection without spawning external processes where unnecessary.
 *
 * @category models
 * @since 1.0.0
 */
export type GitRunner = (cwd: string, args: ReadonlyArray<string>) => string | undefined

const defaultGitRunner: GitRunner = (cwd, args) => {
  try {
    return execFileSync("git", gitArguments(["-c", "core.quotePath=false", ...args]), {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "ignore"]
    })
  } catch {
    return undefined
  }
}

/**
 * Parse `git diff --numstat -z` output into changed file paths and per-file
 * added+deleted line counts.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const parseNumstatZ = (
  raw: string
): { readonly files: ReadonlyArray<string>; readonly linesByFile: ReadonlyMap<string, number> } => {
  const files: Array<string> = []
  const linesByFile = new Map<string, number>()
  const entries = raw.split("\0")
  for (const entry of entries) {
    if (entry === "") continue
    const firstTab = entry.indexOf("\t")
    if (firstTab <= 0) continue
    const secondTab = entry.indexOf("\t", firstTab + 1)
    if (secondTab <= firstTab) continue
    const addedStr = entry.slice(0, firstTab)
    const deletedStr = entry.slice(firstTab + 1, secondTab)
    const path = entry.slice(secondTab + 1)
    if (path === "") continue
    const added = addedStr === "-" ? 0 : Number(addedStr)
    const deleted = deletedStr === "-" ? 0 : Number(deletedStr)
    const total = (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0)
    files.push(path)
    linesByFile.set(path, (linesByFile.get(path) ?? 0) + total)
  }
  return { files: [...new Set(files)].sort(compareText), linesByFile }
}

/**
 * Parse `git ls-tree -r -z <rev>` output into a `path -> blobSha` map.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const parseLsTreeZ = (raw: string): ReadonlyMap<string, string> => {
  const out = new Map<string, string>()
  for (const record of raw.split("\0")) {
    if (record === "") continue
    const tab = record.indexOf("\t")
    if (tab <= 0) continue
    const header = record.slice(0, tab).split(" ")
    if (header[1] !== "blob") continue
    const sha = header[2]
    const path = record.slice(tab + 1)
    if (sha !== undefined && sha !== "" && path !== "") out.set(path, sha)
  }
  return out
}

const resolveExportTarget = (dir: string, value: unknown): string | undefined => {
  if (typeof value === "string") {
    const cleaned = value.replace(/^\.\//, "")
    return dir === "" ? cleaned : `${dir}/${cleaned}`
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Readonly<Record<string, unknown>>
    for (const key of ["import", "default", "types", "require"]) {
      const nested = resolveExportTarget(dir, rec[key])
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/**
 * Parse one `package.json` string into a `WorkspacePackageEntry` for workspace
 * import resolution.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const parseWorkspacePackageManifest = (
  manifestPath: string,
  content: string
): WorkspacePackageEntry | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const rec = parsed as Readonly<Record<string, unknown>>
  const name = rec["name"]
  if (typeof name !== "string" || name === "") return undefined
  const slash = manifestPath.lastIndexOf("/")
  const dir = slash === -1 ? "" : manifestPath.slice(0, slash)
  const subpaths: Record<string, string> = {}
  let mainEntry: string | undefined

  const exportsField = rec["exports"]
  if (typeof exportsField === "string") {
    mainEntry = resolveExportTarget(dir, exportsField)
  } else if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    for (const [key, val] of Object.entries(exportsField as Readonly<Record<string, unknown>>)) {
      const resolved = resolveExportTarget(dir, val)
      if (resolved === undefined) continue
      if (key === ".") mainEntry = resolved
      else if (key.startsWith("./")) subpaths[key] = resolved
    }
  }
  if (mainEntry === undefined) {
    for (const field of ["module", "main"]) {
      const val = rec[field]
      if (typeof val === "string" && val !== "") {
        mainEntry = resolveExportTarget(dir, val)
        break
      }
    }
  }
  if (mainEntry === undefined) mainEntry = dir === "" ? "src/index.ts" : `${dir}/src/index.ts`
  return {
    name,
    dir,
    mainEntry,
    ...(Object.keys(subpaths).length > 0 ? { subpathEntries: subpaths } : {})
  }
}

const buildWorkspacePackages = (
  allFiles: ReadonlyArray<string>,
  readText: (path: string) => string | undefined,
  manifestCache?: Map<string, WorkspacePackageEntry | undefined>,
  blobKey?: (path: string) => string
): ReadonlyMap<string, WorkspacePackageEntry> => {
  const out = new Map<string, WorkspacePackageEntry>()
  for (const file of allFiles) {
    if (file !== "package.json" && !file.endsWith("/package.json")) continue
    // A fixture may be a complete example package, even with the same name
    // as a workspace member. It must never redirect a real package import.
    if (/(?:^|\/)(?:node_modules|fixtures|__fixtures__|test)\//.test(file)) continue
    const cacheKey = blobKey !== undefined ? `${file}\u0000${blobKey(file)}` : undefined
    let entry: WorkspacePackageEntry | undefined
    if (cacheKey !== undefined && manifestCache?.has(cacheKey)) {
      entry = manifestCache.get(cacheKey)
    } else {
      const raw = readText(file)
      entry = raw === undefined ? undefined : parseWorkspacePackageManifest(file, raw)
      if (cacheKey !== undefined && manifestCache !== undefined) manifestCache.set(cacheKey, entry)
    }
    if (entry !== undefined) out.set(entry.name, entry)
  }
  return out
}

const parseJsonSafe = (raw: string | undefined): unknown => {
  if (raw === undefined || raw.trim() === "") return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

const readContainedFile = (root: string, relPath: string): string | undefined => {
  try {
    const canonicalRoot = realpathSync(root)
    const full = realpathSync(resolve(canonicalRoot, relPath))
    if (!full.startsWith(canonicalRoot + sep)) return undefined
    const info = statSync(full)
    const maximum = relPath === ".smithers/target-index.json" ? MAX_GIT_BUFFER : MAX_READ_BYTES
    if (!info.isFile() || info.size > maximum) return undefined
    return readFileSync(full, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Shared cross-commit memoization caches for fast historical dataset
 * enrichment without cross-commit leakage (keyed strictly by Git blob SHA).
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotCaches {
  readonly syntaxByBlob: Map<string, ModuleSyntax>
  readonly manifestByBlob: Map<string, WorkspacePackageEntry | undefined>
  readonly graphByKey: Map<string, ReturnType<typeof parseTargetGraph>>
}

/**
 * Create an empty blob-keyed cache set for historical replay enrichment.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const createSnapshotCaches = (): SnapshotCaches => ({
  syntaxByBlob: new Map(),
  manifestByBlob: new Map(),
  graphByKey: new Map()
})

/**
 * Options for extracting a strictly causal historical snapshot at `commit`.
 *
 * @category models
 * @since 1.0.0
 */
export interface HistoricalSnapshotOptions {
  readonly repoRoot: string
  readonly commit: string
  readonly base?: string | undefined
  readonly changedFiles?: ReadonlyArray<string> | undefined
  readonly candidateLabels?: ReadonlyArray<string> | undefined
  readonly targetIndex?: unknown
  readonly targetIndexPath?: string | undefined
  readonly planDocument?: unknown
  readonly maxFilesToParse?: number | undefined
  readonly caches?: SnapshotCaches | undefined
  readonly git?: GitRunner | undefined
}

/**
 * Historical snapshot extraction output including resolved revisions, timing
 * and full causal `SnapshotImpactResult`.
 *
 * @category models
 * @since 1.0.0
 */
export interface HistoricalSnapshotOutput {
  readonly commit: string
  readonly base: string | undefined
  readonly targetIndexSource: "explicit" | "file" | "git-commit" | "none"
  readonly extractionMs: number
  readonly result: SnapshotImpactResult
}

/**
 * Extract strictly causal compiler/AST, import-closure, target-graph and
 * test-file impact evidence for a historical Git revision `commit`.
 *
 * Reads all file trees, manifests, target graphs and before/after file blobs
 * strictly from Git at `base` and `commit` — never from the live working tree
 * or any later commit.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const extractSnapshotFromGit = (options: HistoricalSnapshotOptions): HistoricalSnapshotOutput => {
  const started = performance.now()
  const git = options.git ?? defaultGitRunner
  const caches = options.caches ?? createSnapshotCaches()
  const resolvedCommit =
    git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${options.commit}^{commit}`])
      ?.trim() ?? options.commit
  const resolvedBase = options.base !== undefined
    ? git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`])?.trim()
    : git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${resolvedCommit}^`])?.trim()

  const treeRaw = git(options.repoRoot, ["ls-tree", "-r", "-z", resolvedCommit]) ?? ""
  const treeBlobs = parseLsTreeZ(treeRaw)
  const allFiles = [...treeBlobs.keys()].sort(compareText)

  const diffRaw = resolvedBase !== undefined
    ? git(options.repoRoot, ["diff", "--numstat", "--no-renames", "-z", resolvedBase, resolvedCommit, "--"]) ?? ""
    : git(options.repoRoot, [
      "diff-tree",
      "--root",
      "--numstat",
      "--no-renames",
      "-r",
      "-z",
      "--no-commit-id",
      resolvedCommit
    ]) ??
      ""
  const numstat = parseNumstatZ(diffRaw)
  const changedFiles = options.changedFiles !== undefined && options.changedFiles.length > 0
    ? [...new Set(options.changedFiles)].sort(compareText)
    : numstat.files

  let targetIndexDoc: unknown = options.targetIndex
  let targetIndexSource: HistoricalSnapshotOutput["targetIndexSource"] = targetIndexDoc !== undefined
    ? "explicit"
    : "none"
  let graphCacheKey: string | undefined

  if (targetIndexDoc === undefined && options.targetIndexPath !== undefined) {
    targetIndexDoc = parseJsonSafe(readFileSafe(options.targetIndexPath))
    if (targetIndexDoc !== undefined) {
      targetIndexSource = "file"
      graphCacheKey = `file:${options.targetIndexPath}`
    }
  }
  if (targetIndexDoc === undefined && treeBlobs.has(".smithers/target-index.json")) {
    const idxBlob = treeBlobs.get(".smithers/target-index.json")!
    graphCacheKey = `blob:${idxBlob}`
    if (!caches.graphByKey.has(graphCacheKey)) {
      targetIndexDoc = parseJsonSafe(git(options.repoRoot, ["cat-file", "blob", idxBlob]))
    }
    targetIndexSource = "git-commit"
  }

  let graph = graphCacheKey !== undefined && options.planDocument === undefined
    ? caches.graphByKey.get(graphCacheKey)
    : undefined
  if (graph === undefined) {
    graph = parseTargetGraph(targetIndexDoc, options.planDocument)
    if (graphCacheKey !== undefined && options.planDocument === undefined) {
      caches.graphByKey.set(graphCacheKey, graph)
    }
  }

  const candidateLabels = options.candidateLabels !== undefined && options.candidateLabels.length > 0
    ? [...new Set(options.candidateLabels)]
    : [...graph.targets.keys()].sort(compareText)

  const afterTextCache = new Map<string, string | undefined>()
  const readAfter = (path: string): string | undefined => {
    if (afterTextCache.has(path)) return afterTextCache.get(path)
    const sha = treeBlobs.get(path)
    const text = sha === undefined ? undefined : git(options.repoRoot, ["cat-file", "blob", sha])
    afterTextCache.set(path, text)
    return text
  }

  const readBefore = (path: string): string | undefined =>
    resolvedBase === undefined ? undefined : git(options.repoRoot, ["show", `${resolvedBase}:./${path}`])

  const workspacePackages = buildWorkspacePackages(
    allFiles,
    readAfter,
    caches.manifestByBlob,
    (path) => treeBlobs.get(path)!
  )

  // Pre-seed path cache for any blob already parsed in earlier commits
  const commitSyntaxCache = new Map<string, ModuleSyntax>()
  for (const [path, sha] of treeBlobs) {
    const hit = caches.syntaxByBlob.get(sha)
    if (hit !== undefined) commitSyntaxCache.set(path, hit)
  }

  const result = analyzeSnapshotImpact({
    changedFiles,
    candidateLabels,
    graph,
    allFiles,
    workspacePackages,
    readBefore,
    readAfter,
    changedLinesByFile: numstat.linesByFile,
    syntaxCache: commitSyntaxCache,
    maxFilesToParse: options.maxFilesToParse
  })

  // Persist newly parsed files back to the cross-commit blob cache
  for (const [path, syntax] of commitSyntaxCache) {
    const sha = treeBlobs.get(path)
    if (sha !== undefined && !caches.syntaxByBlob.has(sha)) caches.syntaxByBlob.set(sha, syntax)
  }

  return {
    commit: resolvedCommit,
    base: resolvedBase,
    targetIndexSource,
    extractionMs: Math.max(0, performance.now() - started),
    result
  }
}

const readFileSafe = (path: string): string | undefined => {
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Options for extracting causal pre-dispatch impact on a live checkout.
 *
 * @category models
 * @since 1.0.0
 */
export interface LiveSnapshotOptions {
  readonly repoRoot: string
  readonly base?: string | undefined
  readonly changedFiles: ReadonlyArray<string>
  readonly candidateLabels: ReadonlyArray<string>
  readonly planDocuments?: ReadonlyArray<unknown> | undefined
  readonly maxFilesToParse?: number | undefined
  readonly git?: GitRunner | undefined
}

/**
 * Extract strictly causal compiler/AST, import-closure, target-graph and
 * test-file impact evidence on a live checkout before check execution.
 *
 * Uses the exact same `analyzeSnapshotImpact` engine as historical snapshots so
 * live serving, live recording and historical replay share identical features.
 *
 * @category impact
 * @since 1.0.0
 * @throws {Error} When Git inspection fails or a change exceeds the live inspection budget.
 */
export const extractLiveSnapshot = (options: LiveSnapshotOptions): SnapshotImpactResult => {
  const git = options.git ?? defaultGitRunner
  if (options.changedFiles.length > 64) throw new Error("Live diff exceeds the predictive inspection budget.")
  const diffRef = options.base ?? "HEAD~1"
  const diffArgs = options.base !== undefined
    ? ["diff", "--numstat", "--no-renames", "-z", options.base, "--"]
    : ["diff", "--numstat", "--no-renames", "-z", "HEAD~1", "HEAD", "--"]
  const listed = git(options.repoRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  if (listed === undefined) throw new Error("Could not list workspace files.")
  const raw = git(options.repoRoot, diffArgs)
  // A shallow tip still names its parent in the commit object. Counting
  // visible commits would misidentify it as the root of the repository.
  const tree = git(options.repoRoot, ["ls-tree", "-r", "-z", diffRef])
  if (raw === undefined || tree === undefined) {
    const header = git(options.repoRoot, ["cat-file", "commit", "HEAD"])?.split("\n\n", 1)[0]
    if (options.base !== undefined || header === undefined || /^parent /m.test(header)) {
      throw new Error("Could not read the workspace diff.")
    }
  }
  const beforeBlobs = parseLsTreeZ(tree ?? "")
  const numstat = parseNumstatZ(raw ?? "")
  const allFiles = [...new Set(listed.split("\0").filter((entry) => entry !== ""))].sort(compareText)

  const targetIndexDoc = parseJsonSafe(readContainedFile(options.repoRoot, ".smithers/target-index.json"))
  const graph = parseTargetGraph(targetIndexDoc, ...(options.planDocuments ?? []))

  const afterCache = new Map<string, string | undefined>()
  const readAfter = (path: string): string | undefined => {
    if (afterCache.has(path)) return afterCache.get(path)
    const text = readContainedFile(options.repoRoot, path)
    afterCache.set(path, text)
    return text
  }

  const readBefore = (path: string): string | undefined => {
    const sha = beforeBlobs.get(path)
    if (sha === undefined) return undefined
    const text = git(options.repoRoot, ["cat-file", "blob", sha])
    if (text === undefined) throw new Error("Could not read a base file.")
    return text
  }

  const workspacePackages = buildWorkspacePackages(allFiles, readAfter)

  return analyzeSnapshotImpact({
    changedFiles: options.changedFiles,
    candidateLabels: options.candidateLabels,
    graph,
    allFiles,
    workspacePackages,
    readBefore,
    readAfter,
    changedLinesByFile: numstat.linesByFile,
    maxFilesToParse: options.maxFilesToParse
  })
}

/**
 * Options for causally enriching a recorded historical observation dataset
 * using Git commits and historical `target-index.json` snapshots.
 *
 * @category models
 * @since 1.0.0
 */
export interface EnrichObservationsOptions {
  readonly repoRoot: string
  readonly targetIndexDir?: string | undefined
  readonly maxFilesToParse?: number | undefined
  readonly git?: GitRunner | undefined
}

/**
 * Summary returned by `enrichObservationsFromGit`.
 *
 * @category models
 * @since 1.0.0
 */
export interface EnrichObservationsResult {
  readonly observations: ReadonlyArray<PredictiveObservation>
  readonly commitsTotal: number
  readonly commitsEnriched: number
  readonly commitsUnresolved: number
  readonly elapsedMs: number
}

const resolveCommitTargetIndexPath = (
  commit: string,
  options: EnrichObservationsOptions
): string | undefined => {
  if (options.targetIndexDir !== undefined) {
    const candidate = join(options.targetIndexDir, `${commit}.json`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Enrich historical `PredictiveObservation` entries strictly causally at each
 * observation's own `commit`, populating real `graphDistance`, `testCount`,
 * `changedLines`, `dependencyCount`, `dependentCount`, `dependencies` and
 * syntax, import and test-file `impact`.
 *
 * Group by commit, run, timestamp and file set to isolate reruns. Commits
 * absent from the local Git repository are preserved unmodified.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const enrichObservationsFromGit = (
  observations: ReadonlyArray<PredictiveObservation>,
  options: EnrichObservationsOptions
): EnrichObservationsResult => {
  const started = performance.now()
  const git = options.git ?? defaultGitRunner
  const caches = createSnapshotCaches()

  // A rerun of a commit can carry a different working-tree diff. Never union it with a prior dispatch.
  const byCommit = new Map<string, Array<number>>()
  for (let i = 0; i < observations.length; i++) {
    const item = observations[i]!
    const commit = JSON.stringify([
      item.commit,
      item.baseCommit,
      item.runId,
      item.at,
      [...item.files].sort(compareText)
    ])
    const list = byCommit.get(commit)
    if (list === undefined) byCommit.set(commit, [i])
    else list.push(i)
  }

  const enriched: Array<PredictiveObservation> = [...observations]
  const resolved = new Set<string>()
  const unresolved = new Set<string>()

  for (const indices of byCommit.values()) {
    const commit = observations[indices[0]!]!.commit
    const verified = git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`])?.trim()
    if (verified === undefined || verified === "") {
      unresolved.add(commit)
      continue
    }
    const base = observations[indices[0]!]!.baseCommit
    if (
      base !== undefined && !git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])
    ) {
      unresolved.add(commit)
      continue
    }
    const candidateLabels = [...new Set(indices.map((idx) => observations[idx]!.target))]
    const recordedFiles = [...new Set(indices.flatMap((idx) => observations[idx]!.files))]
    const snapshot = extractSnapshotFromGit({
      repoRoot: options.repoRoot,
      commit: verified,
      base,
      changedFiles: recordedFiles.length > 0 ? recordedFiles : undefined,
      candidateLabels,
      targetIndexPath: resolveCommitTargetIndexPath(verified, options),
      maxFilesToParse: options.maxFilesToParse,
      caches,
      git
    })
    const byTarget = new Map(snapshot.result.candidates.map((candidate) => [candidate.target, candidate]))
    for (const idx of indices) {
      const obs = observations[idx]!
      // A live observation may include uncommitted edits and plan-specific
      // evidence that cannot be reconstructed from a later Git checkout.
      if (obs.impact !== undefined) continue
      const cand = byTarget.get(obs.target)!
      enriched[idx] = {
        ...obs,
        files: obs.files.length > 0 ? obs.files : [...snapshot.result.changedFiles],
        graphDistance: cand.graphDistance,
        testCount: cand.testCount!,
        changedLines: snapshot.result.totalChangedLines,
        ...(cand.rule === undefined ? {} : { rule: obs.rule ?? cand.rule }),
        ...(cand.tags === undefined ? {} : { tags: obs.tags ?? cand.tags }),
        ...(cand.mandatory === undefined ? {} : { mandatory: obs.mandatory ?? cand.mandatory }),
        dependencyCount: cand.dependencyCount!,
        dependentCount: cand.dependentCount!,
        ...(cand.dependencies === undefined ? {} : { dependencies: cand.dependencies }),
        impact: cand.impact!
      }
    }
    resolved.add(commit)
  }

  return {
    observations: enriched,
    commitsTotal: resolved.size + unresolved.size,
    commitsEnriched: resolved.size,
    commitsUnresolved: unresolved.size,
    elapsedMs: Math.max(0, performance.now() - started)
  }
}
