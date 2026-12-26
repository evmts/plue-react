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
  type CachedResolvedModuleEdges,
  computeResolutionFingerprint,
  contentFingerprint,
  loadLiveDependencyCache,
  pruneLiveDependencyCache,
  resolveDefaultLiveCachePath,
  saveLiveDependencyCache
} from "./DependencyCache.ts"
import {
  analyzeSnapshotImpact,
  type LiveDependencyCacheStatus,
  type ModuleDependencySyntax,
  type ModuleSyntax,
  parseTargetGraph,
  type SnapshotDependencyCache,
  type SnapshotImpactResult,
  type WorkspacePackageEntry
} from "./Impact.ts"
import { compareText } from "./Rules.ts"

export {
  type CachedResolvedModuleEdges,
  computeResolutionFingerprint,
  contentFingerprint,
  LIVE_DEPENDENCY_ANALYZER_VERSION,
  LIVE_DEPENDENCY_CACHE_FILENAME,
  LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION,
  type LiveDependencyCacheData,
  type LiveDependencyCacheLoadResult,
  loadLiveDependencyCache,
  pruneLiveDependencyCache,
  resolveDefaultLiveCachePath,
  saveLiveDependencyCache,
  validateLiveDependencyCache
} from "./DependencyCache.ts"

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
    return execFileSync("git", gitArguments(["--no-optional-locks", "-c", "core.quotePath=false", ...args]), {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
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

interface BuildWorkspacePackagesResult {
  readonly packages: ReadonlyMap<string, WorkspacePackageEntry>
  readonly hits: number
  readonly parses: number
  readonly activeKeys: ReadonlySet<string>
}

const buildWorkspacePackages = (
  allFiles: ReadonlyArray<string>,
  readText: (path: string) => string | undefined,
  manifestCache: Map<string, WorkspacePackageEntry | undefined>,
  fingerprintOf: (path: string) => string | undefined
): BuildWorkspacePackagesResult => {
  const packages = new Map<string, WorkspacePackageEntry>()
  const activeKeys = new Set<string>()
  let hits = 0
  let parses = 0
  for (const file of allFiles) {
    if (file !== "package.json" && !file.endsWith("/package.json")) continue
    // A fixture may be a complete example package, even with the same name
    // as a workspace member. It must never redirect a real package import.
    if (/(?:^|\/)(?:node_modules|fixtures|__fixtures__|test)\//.test(file)) continue
    const fp = fingerprintOf(file)
    if (fp === undefined) continue
    const cacheKey = `${file}\u0000${fp}`
    let entry: WorkspacePackageEntry | undefined
    if (manifestCache.has(cacheKey)) {
      hits += 1
      activeKeys.add(cacheKey)
      entry = manifestCache.get(cacheKey)
    } else {
      const raw = readText(file)
      if (raw === undefined) continue
      parses += 1
      entry = parseWorkspacePackageManifest(file, raw)
      manifestCache.set(cacheKey, entry)
      activeKeys.add(cacheKey)
    }
    if (entry !== undefined) packages.set(entry.name, entry)
  }
  return { packages, hits, parses, activeKeys }
}

const parseJsonSafe = (raw: string | undefined): unknown => {
  if (raw === undefined || raw.trim() === "") return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

const canonicalRootOf = (root: string): string | undefined => {
  try {
    return realpathSync(root)
  } catch {
    return undefined
  }
}

const readContainedFile = (canonicalRoot: string | undefined, relPath: string): string | undefined => {
  if (canonicalRoot === undefined) return undefined
  try {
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
  readonly edgesByResolution?: Map<string, Map<string, CachedResolvedModuleEdges>> | undefined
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
  graphByKey: new Map(),
  edgesByResolution: new Map()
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
 * @throws {Error} When the revision, tree or comparison is unavailable.
 */
export const extractSnapshotFromGit = (options: HistoricalSnapshotOptions): HistoricalSnapshotOutput => {
  const started = performance.now()
  const git = options.git ?? defaultGitRunner
  const caches = options.caches ?? createSnapshotCaches()
  const resolvedCommit = git(options.repoRoot,
    ["rev-parse", "--verify", "--end-of-options", options.commit + "^{commit}"])?.trim()
  if (!resolvedCommit) throw new Error("Could not resolve historical commit.")
  const parent = options.base === undefined ? resolvedCommit + "^" : options.base + "^{commit}"
  const resolvedBase = git(options.repoRoot, ["rev-parse", "--verify", "--end-of-options", parent])?.trim()
  if (!resolvedBase) {
    const header = git(options.repoRoot, ["cat-file", "commit", resolvedCommit])?.split("\n\n", 1)[0]
    if (options.base !== undefined || !header?.startsWith("tree ") || /^parent /m.test(header)) {
      throw new Error("Could not resolve historical base.")
    }
  }

  const treeRaw = git(options.repoRoot, ["ls-tree", "-r", "-z", resolvedCommit])
  if (treeRaw === undefined) throw new Error("Could not list historical tree.")
  const treeBlobs = parseLsTreeZ(treeRaw)
  const allFiles = [...treeBlobs.keys()].sort(compareText)
  const diffRaw = resolvedBase
    ? git(options.repoRoot, ["diff", "--numstat", "--no-renames", "-z", resolvedBase, resolvedCommit, "--"])
    : git(options.repoRoot, [
      "diff-tree", "--root", "--numstat", "--no-renames", "-r", "-z", "--no-commit-id", resolvedCommit
    ])
  if (diffRaw === undefined) throw new Error("Could not read historical diff.")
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
    const indexText = readFileSafe(options.targetIndexPath)
    targetIndexDoc = parseJsonSafe(indexText)
    if (targetIndexDoc !== undefined) {
      targetIndexSource = "file"
      graphCacheKey = "file:" + contentFingerprint(indexText!)
    }
  }
  if (targetIndexDoc === undefined && treeBlobs.has(".smithers/target-index.json")) {
    const idxBlob = treeBlobs.get(".smithers/target-index.json")!
    graphCacheKey = `blob:${idxBlob}`
    if (options.planDocument !== undefined || !caches.graphByKey.has(graphCacheKey)) {
      const rawIndex = git(options.repoRoot, ["cat-file", "blob", idxBlob])
      if (rawIndex === undefined) throw new Error("Could not read historical target index.")
      targetIndexDoc = parseJsonSafe(rawIndex)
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

  const builtPackages = buildWorkspacePackages(
    allFiles,
    readAfter,
    caches.manifestByBlob,
    (path) => treeBlobs.get(path)
  )
  const workspacePackages = builtPackages.packages

  const fileSet = new Set([...allFiles, ...changedFiles])
  const resolutionFp = computeResolutionFingerprint(fileSet, workspacePackages)
  let edgeMap = caches.edgesByResolution?.get(resolutionFp)
  if (edgeMap === undefined && caches.edgesByResolution !== undefined) {
    edgeMap = new Map()
    caches.edgesByResolution.set(resolutionFp, edgeMap)
  }
  const historicalDepCache: SnapshotDependencyCache | undefined = edgeMap === undefined
    ? undefined
    : {
      getResolvedEdges: (path) => {
        const sha = treeBlobs.get(path)!
        const entry = edgeMap.get(path)
        return entry !== undefined && entry.fingerprint === sha ? entry.resolved : undefined
      },
      setResolvedEdges: (path, resolved) => {
        edgeMap.set(path, { fingerprint: treeBlobs.get(path)!, resolved })
      },
      getSyntax: () => undefined,
      setSyntax: () => {}
    }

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
    dependencyCache: historicalDepCache,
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
  readonly cachePath?: string | false | undefined
  readonly git?: GitRunner | undefined
}

/**
 * Extract strictly causal compiler/AST, import-closure, target-graph and
 * test-file impact evidence on a live checkout before check execution.
 *
 * Uses the exact same `analyzeSnapshotImpact` engine as historical snapshots so
 * live serving, live recording and historical replay share identical features,
 * while persisting content-fingerprinted syntax, resolved import edges and
 * package manifest entries inside `<gitDir>/smithers-ci/predictive/` across
 * CLI invocations.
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
  const fileSet = new Set([...allFiles, ...options.changedFiles])

  const canonicalRoot = canonicalRootOf(options.repoRoot)
  const targetIndexDoc = parseJsonSafe(readContainedFile(canonicalRoot, ".smithers/target-index.json"))
  const graph = parseTargetGraph(targetIndexDoc, ...(options.planDocuments ?? []))

  const afterCache = new Map<string, string | undefined>()
  const readAfter = (path: string): string | undefined => {
    if (afterCache.has(path)) return afterCache.get(path)
    const text = readContainedFile(canonicalRoot, path)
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

  const cachePath = options.cachePath === false
    ? undefined
    : options.cachePath ?? resolveDefaultLiveCachePath(options.repoRoot, git)
  const loaded = cachePath === undefined ? undefined : loadLiveDependencyCache(cachePath)
  const loadedData = loaded?.status === "hit" ? loaded.data : undefined
  const cacheStatus: LiveDependencyCacheStatus = options.cachePath === false
    ? "disabled"
    : loaded === undefined
    ? "unavailable"
    : loaded.status

  // Live bytes can differ from the index even on a clean-looking checkout
  // (filters, skip-worktree or assume-unchanged). Hash exactly what we parse.
  const fileFingerprints = new Map<string, string | undefined>()
  const fingerprintOf = (path: string): string | undefined => {
    if (fileFingerprints.has(path)) return fileFingerprints.get(path)
    const text = readAfter(path)
    const fp = text === undefined ? undefined : contentFingerprint(text)
    fileFingerprints.set(path, fp)
    return fp
  }

  const syntaxMap = loadedData !== undefined
    ? new Map(loadedData.syntaxByFingerprint)
    : new Map<string, ModuleDependencySyntax>()
  const manifestCache = loadedData !== undefined
    ? new Map(loadedData.manifestsByKey)
    : new Map<string, WorkspacePackageEntry | undefined>()

  let cacheDirty = false
  const builtPackages = buildWorkspacePackages(allFiles, readAfter, manifestCache, fingerprintOf)
  if (builtPackages.parses > 0) cacheDirty = true

  const resolutionFingerprint = computeResolutionFingerprint(fileSet, builtPackages.packages)
  const reusableEdges = loadedData !== undefined && loadedData.resolutionFingerprint === resolutionFingerprint
    ? loadedData.edgesByPath
    : undefined
  const edgeEpochReused = reusableEdges !== undefined
  const edgesMap = reusableEdges !== undefined
    ? new Map(reusableEdges)
    : new Map<string, CachedResolvedModuleEdges>()
  if (loadedData !== undefined && !edgeEpochReused) cacheDirty = true

  const usedFingerprints = new Set<string>()
  const dependencyCache: SnapshotDependencyCache | undefined = cachePath === undefined
    ? undefined
    : {
      getResolvedEdges: (path) => {
        const fp = fingerprintOf(path)
        if (fp === undefined) return undefined
        usedFingerprints.add(fp)
        const entry = edgesMap.get(path)
        return entry !== undefined && entry.fingerprint === fp ? entry.resolved : undefined
      },
      setResolvedEdges: (path, resolved) => {
        const fp = fingerprintOf(path)!
        usedFingerprints.add(fp)
        edgesMap.set(path, { fingerprint: fp, resolved })
        cacheDirty = true
      },
      getSyntax: (path) => {
        const fp = fingerprintOf(path)
        if (fp === undefined) return undefined
        usedFingerprints.add(fp)
        return syntaxMap.get(fp)
      },
      setSyntax: (path, syntax) => {
        const fp = fingerprintOf(path)!
        usedFingerprints.add(fp)
        if (!syntaxMap.has(fp)) {
          syntaxMap.set(fp, syntax)
          cacheDirty = true
        }
      }
    }

  const impact = analyzeSnapshotImpact({
    changedFiles: options.changedFiles,
    candidateLabels: options.candidateLabels,
    graph,
    allFiles,
    workspacePackages: builtPackages.packages,
    readBefore,
    readAfter,
    changedLinesByFile: numstat.linesByFile,
    dependencyCache,
    maxFilesToParse: options.maxFilesToParse
  })

  let persisted = false
  let wroteCache = false
  if (cachePath !== undefined) {
    const { data: prunedData, pruned } = pruneLiveDependencyCache({
      resolutionFingerprint,
      fileSet,
      fileFingerprints,
      usedFingerprints,
      activeManifestKeys: builtPackages.activeKeys,
      syntaxByFingerprint: syntaxMap,
      manifestsByKey: manifestCache,
      edgesByPath: edgesMap
    })
    if (cacheStatus !== "hit" || cacheDirty || pruned) {
      wroteCache = saveLiveDependencyCache(cachePath, prunedData)
      persisted = wroteCache
    } else {
      persisted = true
    }
  }

  return {
    ...impact,
    liveCache: {
      status: cacheStatus,
      edgeEpochReused,
      manifestHits: builtPackages.hits,
      manifestParses: builtPackages.parses,
      syntaxHits: impact.syntaxCacheHits,
      filesParsed: impact.parsedFilesCount,
      edgeHits: impact.edgeCacheHits,
      edgeComputations: impact.edgeComputations,
      persisted,
      wroteCache
    }
  }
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
    let snapshot: HistoricalSnapshotOutput
    try {
      snapshot = extractSnapshotFromGit({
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
    } catch {
      unresolved.add(commit)
      continue
    }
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
