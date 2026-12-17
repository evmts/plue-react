/**
 * Persistent content-fingerprinted incremental dependency cache for Smithers
 * Predictive CI live snapshots.
 *
 * Stores only compact, source-free dependency metadata (module import
 * directives, open-import flags, resolved import edges and workspace package
 * entries) inside the repository's private Git metadata directory
 * (`<gitDir>/smithers-ci/predictive/live-dependency-cache.json`) with `0o700`
 * directory and `0o600` file permissions and atomic temp-rename writes.
 *
 * Never writes into the working tree and never stores raw source code,
 * normalized token streams, export bodies or non-code fixture contents.
 *
 * @since 1.0.0
 */

import { createHash, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type {
  ModuleDependencySyntax,
  ResolvedImportEdge,
  ResolvedModuleEdges,
  SyntaxImport,
  WorkspacePackageEntry
} from "./Impact.ts"
import { compareText } from "./Rules.ts"

/**
 * Current schema version of the persistent live dependency cache format.
 *
 * @category constants
 * @since 1.0.0
 */
export const LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION = 1

/**
 * Analyzer version embedded in persistent cache files so syntax or import
 * resolution changes invalidate older cached entries deterministically.
 *
 * @category constants
 * @since 1.0.0
 */
export const LIVE_DEPENDENCY_ANALYZER_VERSION = "impact-v2"

/**
 * Default filename inside `<gitDir>/smithers-ci/predictive/` for the live
 * incremental dependency cache.
 *
 * @category constants
 * @since 1.0.0
 */
export const LIVE_DEPENDENCY_CACHE_FILENAME = "live-dependency-cache.json"

const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 16_000
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

/**
 * One persisted resolved-edge entry tied to the importing file's content
 * fingerprint.
 *
 * @category models
 * @since 1.0.0
 */
export interface CachedResolvedModuleEdges {
  readonly fingerprint: string
  readonly resolved: ResolvedModuleEdges
}

/**
 * Validated in-memory representation of a persisted live dependency cache.
 *
 * @category models
 * @since 1.0.0
 */
export interface LiveDependencyCacheData {
  readonly schemaVersion: number
  readonly analyzerVersion: string
  readonly resolutionFingerprint: string
  readonly syntaxByFingerprint: Map<string, ModuleDependencySyntax>
  readonly manifestsByKey: Map<string, WorkspacePackageEntry | undefined>
  readonly edgesByPath: Map<string, CachedResolvedModuleEdges>
}

/**
 * Result of reading and validating a persisted live dependency cache file.
 *
 * @category models
 * @since 1.0.0
 */
export type LiveDependencyCacheLoadResult =
  | { readonly status: "hit"; readonly data: LiveDependencyCacheData }
  | { readonly status: "miss" | "stale-schema" | "corrupt" }

/**
 * Compute a deterministic SHA-256 content fingerprint for live file contents.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const contentFingerprint = (content: string): string =>
  `sha256:${createHash("sha256").update(content).digest("hex")}`

/**
 * Compute a deterministic SHA-256 fingerprint of the workspace file set and
 * resolved package manifests that govern import-edge resolution.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const computeResolutionFingerprint = (
  fileSet: ReadonlySet<string>,
  workspacePackages: ReadonlyMap<string, WorkspacePackageEntry>
): string => {
  const hash = createHash("sha256")
  hash.update(JSON.stringify([...fileSet].sort(compareText)))
  for (const name of [...workspacePackages.keys()].sort(compareText)) {
    const pkg = workspacePackages.get(name)!
    const subpaths = Object.entries(pkg.subpathEntries ?? {}).sort(([a], [b]) => compareText(a, b))
    hash.update(JSON.stringify([name, pkg.dir, pkg.mainEntry, subpaths]))
  }
  return hash.digest("hex")
}

const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

const parseImportForm = (value: unknown): SyntaxImport["form"] | undefined =>
  value === "import" ||
    value === "export" ||
    value === "require" ||
    value === "dynamic-import" ||
    value === "reference"
    ? value
    : undefined

const parseSyntaxImport = (raw: unknown): SyntaxImport | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const form = parseImportForm(raw["form"])
  const specifier = raw["specifier"]
  const typeOnly = raw["typeOnly"]
  const dynamic = raw["dynamic"]
  const names = raw["names"]
  const namespaceOrDefault = raw["namespaceOrDefault"]
  if (
    form === undefined ||
    typeof specifier !== "string" ||
    typeof typeOnly !== "boolean" ||
    typeof dynamic !== "boolean" ||
    typeof namespaceOrDefault !== "boolean" ||
    !isStringArray(names)
  ) {
    return undefined
  }
  return {
    specifier,
    form,
    typeOnly,
    dynamic,
    names: [...names],
    namespaceOrDefault
  }
}

const parseDependencySyntax = (raw: unknown): ModuleDependencySyntax | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const hasOpenImport = raw["hasOpenImport"]
  const rawImports = raw["imports"]
  if (typeof hasOpenImport !== "boolean" || !Array.isArray(rawImports)) return undefined
  const imports: Array<SyntaxImport> = []
  for (const item of rawImports) {
    const parsed = parseSyntaxImport(item)
    if (parsed === undefined) return undefined
    imports.push(parsed)
  }
  return { hasOpenImport, imports }
}

const parseManifestEntry = (raw: unknown): { readonly value: WorkspacePackageEntry | undefined } | undefined => {
  if (raw === null) return { value: undefined }
  if (!isPlainRecord(raw)) return undefined
  const name = raw["name"]
  const dir = raw["dir"]
  const mainEntry = raw["mainEntry"]
  const subpathEntries = raw["subpathEntries"]
  if (typeof name !== "string" || name === "" || typeof dir !== "string") return undefined
  if (mainEntry !== undefined && typeof mainEntry !== "string") return undefined
  let parsedSubpaths: Record<string, string> | undefined
  if (subpathEntries !== undefined) {
    if (!isPlainRecord(subpathEntries)) return undefined
    parsedSubpaths = {}
    for (const [key, val] of Object.entries(subpathEntries)) {
      if (FORBIDDEN_KEYS.has(key) || typeof val !== "string") return undefined
      parsedSubpaths[key] = val
    }
  }
  return {
    value: {
      name,
      dir,
      ...(mainEntry === undefined ? {} : { mainEntry }),
      ...(parsedSubpaths === undefined ? {} : { subpathEntries: parsedSubpaths })
    }
  }
}

const parseResolvedEdge = (raw: unknown): ResolvedImportEdge | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const target = raw["target"]
  const anyExport = raw["anyExport"]
  const names = raw["names"]
  if (typeof target !== "string" || target === "" || typeof anyExport !== "boolean" || !isStringArray(names)) {
    return undefined
  }
  return { target, anyExport, names: [...names] }
}

const parseCachedEdges = (raw: unknown): CachedResolvedModuleEdges | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const fingerprint = raw["fingerprint"]
  const hasOpenImport = raw["hasOpenImport"]
  const rawEdges = raw["edges"]
  const directoryRefs = raw["directoryRefs"]
  const cwdRefs = raw["cwdRefs"]
  if (
    typeof fingerprint !== "string" ||
    fingerprint === "" ||
    typeof hasOpenImport !== "boolean" ||
    !Array.isArray(rawEdges) ||
    !isStringArray(directoryRefs) ||
    !isStringArray(cwdRefs)
  ) {
    return undefined
  }
  const edges: Array<ResolvedImportEdge> = []
  for (const item of rawEdges) {
    const edge = parseResolvedEdge(item)
    if (edge === undefined) return undefined
    edges.push(edge)
  }
  return {
    fingerprint,
    resolved: {
      hasOpenImport,
      edges,
      directoryRefs: [...directoryRefs],
      cwdRefs: [...cwdRefs]
    }
  }
}

/**
 * Validate a parsed JSON value as a current-schema live dependency cache.
 * Rejects stale schema or analyzer versions and any malformed or corrupt entry.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const validateLiveDependencyCache = (raw: unknown): LiveDependencyCacheLoadResult => {
  if (!isPlainRecord(raw)) return { status: "corrupt" }
  const schemaVersion = raw["schemaVersion"]
  const analyzerVersion = raw["analyzerVersion"]
  if (typeof schemaVersion !== "number" || typeof analyzerVersion !== "string") return { status: "corrupt" }
  if (
    schemaVersion !== LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION ||
    analyzerVersion !== LIVE_DEPENDENCY_ANALYZER_VERSION
  ) {
    return { status: "stale-schema" }
  }
  const resolutionFingerprint = raw["resolutionFingerprint"]
  const syntaxByFingerprint = raw["syntaxByFingerprint"]
  const manifestsByKey = raw["manifestsByKey"]
  const edgesByPath = raw["edgesByPath"]
  if (
    typeof resolutionFingerprint !== "string" ||
    !isPlainRecord(syntaxByFingerprint) ||
    !isPlainRecord(manifestsByKey) ||
    !isPlainRecord(edgesByPath)
  ) {
    return { status: "corrupt" }
  }

  const syntaxMap = new Map<string, ModuleDependencySyntax>()
  for (const [key, value] of Object.entries(syntaxByFingerprint)) {
    if (key === "" || FORBIDDEN_KEYS.has(key)) return { status: "corrupt" }
    const parsed = parseDependencySyntax(value)
    if (parsed === undefined) return { status: "corrupt" }
    syntaxMap.set(key, parsed)
  }

  const manifestMap = new Map<string, WorkspacePackageEntry | undefined>()
  for (const [key, value] of Object.entries(manifestsByKey)) {
    if (key === "" || FORBIDDEN_KEYS.has(key)) return { status: "corrupt" }
    const parsed = parseManifestEntry(value)
    if (parsed === undefined) return { status: "corrupt" }
    manifestMap.set(key, parsed.value)
  }

  const edgesMap = new Map<string, CachedResolvedModuleEdges>()
  for (const [key, value] of Object.entries(edgesByPath)) {
    if (key === "" || FORBIDDEN_KEYS.has(key)) return { status: "corrupt" }
    const parsed = parseCachedEdges(value)
    if (parsed === undefined) return { status: "corrupt" }
    edgesMap.set(key, parsed)
  }

  return {
    status: "hit",
    data: {
      schemaVersion,
      analyzerVersion,
      resolutionFingerprint,
      syntaxByFingerprint: syntaxMap,
      manifestsByKey: manifestMap,
      edgesByPath: edgesMap
    }
  }
}

/**
 * Resolve the default private cache file path inside the repository's Git
 * metadata directory (`<gitDir>/smithers-ci/predictive/live-dependency-cache.json`)
 * so the working tree stays clean with zero tracked or untracked dirt.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const resolveDefaultLiveCachePath = (
  repoRoot: string,
  git: (cwd: string, args: ReadonlyArray<string>) => string | undefined
): string | undefined => {
  const gitDir = git(repoRoot, ["rev-parse", "--absolute-git-dir"])?.trim()
  if (gitDir === undefined || gitDir === "") return undefined
  return join(resolve(repoRoot, gitDir), "smithers-ci", "predictive", LIVE_DEPENDENCY_CACHE_FILENAME)
}

/**
 * Read and strictly validate a persisted live dependency cache from disk.
 * Rejects symlinks, non-files, oversized files, corrupt JSON, invalid entries
 * and stale schema/analyzer versions without throwing.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const loadLiveDependencyCache = (
  cachePath: string,
  maxCacheBytes: number = DEFAULT_MAX_CACHE_BYTES
): LiveDependencyCacheLoadResult => {
  let parsed: unknown
  try {
    const info = lstatSync(cachePath, { throwIfNoEntry: false })
    if (info === undefined) return { status: "miss" }
    if (!info.isFile() || info.size > maxCacheBytes) return { status: "corrupt" }
    parsed = JSON.parse(readFileSync(cachePath, "utf8"))
  } catch {
    return { status: "corrupt" }
  }
  return validateLiveDependencyCache(parsed)
}

/**
 * Atomically serialize and persist a validated live dependency cache with
 * private `0o700` directory and `0o600` file permissions. Never throws on I/O
 * failures so callers fall back deterministically.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const saveLiveDependencyCache = (
  cachePath: string,
  data: LiveDependencyCacheData
): boolean => {
  const dir = dirname(cachePath)
  const tempPath = join(dir, `.live-dependency-cache.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  let tempWritten = false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const syntaxObj = Object.create(null) as Record<string, ModuleDependencySyntax>
    for (const [fp, syn] of data.syntaxByFingerprint) syntaxObj[fp] = syn
    const manifestObj = Object.create(null) as Record<string, WorkspacePackageEntry | null>
    for (const [key, entry] of data.manifestsByKey) manifestObj[key] = entry ?? null
    const edgesObj = Object.create(null) as Record<
      string,
      {
        readonly fingerprint: string
        readonly hasOpenImport: boolean
        readonly edges: ReadonlyArray<ResolvedImportEdge>
        readonly directoryRefs: ReadonlyArray<string>
        readonly cwdRefs: ReadonlyArray<string>
      }
    >
    for (const [path, entry] of data.edgesByPath) {
      edgesObj[path] = {
        fingerprint: entry.fingerprint,
        hasOpenImport: entry.resolved.hasOpenImport,
        edges: entry.resolved.edges,
        directoryRefs: entry.resolved.directoryRefs,
        cwdRefs: entry.resolved.cwdRefs
      }
    }
    const payload = JSON.stringify({
      schemaVersion: data.schemaVersion,
      analyzerVersion: data.analyzerVersion,
      resolutionFingerprint: data.resolutionFingerprint,
      syntaxByFingerprint: syntaxObj,
      manifestsByKey: manifestObj,
      edgesByPath: edgesObj
    })
    writeFileSync(tempPath, payload, { flag: "wx", mode: 0o600 })
    tempWritten = true
    renameSync(tempPath, cachePath)
    return true
  } catch {
    if (tempWritten) rmSync(tempPath, { force: true })
    return false
  }
}

/**
 * Prune stale syntax, manifest and resolved-edge entries not active in the
 * current checkout and enforce upper bounds on cache size.
 *
 * @category cache
 * @since 1.0.0
 * @throws {never}
 */
export const pruneLiveDependencyCache = (options: {
  readonly resolutionFingerprint: string
  readonly fileSet: ReadonlySet<string>
  readonly fileFingerprints: ReadonlyMap<string, string | undefined>
  readonly usedFingerprints: ReadonlySet<string>
  readonly activeManifestKeys: ReadonlySet<string>
  readonly syntaxByFingerprint: ReadonlyMap<string, ModuleDependencySyntax>
  readonly manifestsByKey: ReadonlyMap<string, WorkspacePackageEntry | undefined>
  readonly edgesByPath: ReadonlyMap<string, CachedResolvedModuleEdges>
  readonly maxEntries?: number | undefined
}): { readonly data: LiveDependencyCacheData; readonly pruned: boolean } => {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  let pruned = false

  const keptEdges = new Map<string, CachedResolvedModuleEdges>()
  const keptEdgeFingerprints = new Set<string>()
  for (const [path, entry] of options.edgesByPath) {
    const valid = options.fileSet.has(path) && entry.fingerprint === options.fileFingerprints.get(path)
    if (!valid || keptEdges.size >= maxEntries) {
      pruned = true
      continue
    }
    keptEdges.set(path, entry)
    keptEdgeFingerprints.add(entry.fingerprint)
  }

  const keptSyntax = new Map<string, ModuleDependencySyntax>()
  for (const [fp, syn] of options.syntaxByFingerprint) {
    const keep = options.usedFingerprints.has(fp) ||
      keptEdgeFingerprints.has(fp)
    if (!keep || keptSyntax.size >= maxEntries) {
      pruned = true
      continue
    }
    keptSyntax.set(fp, syn)
  }

  const keptManifests = new Map<string, WorkspacePackageEntry | undefined>()
  for (const [key, entry] of options.manifestsByKey) {
    if (!options.activeManifestKeys.has(key) || keptManifests.size >= maxEntries) {
      pruned = true
      continue
    }
    keptManifests.set(key, entry)
  }

  return {
    pruned,
    data: {
      schemaVersion: LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION,
      analyzerVersion: LIVE_DEPENDENCY_ANALYZER_VERSION,
      resolutionFingerprint: options.resolutionFingerprint,
      syntaxByFingerprint: keptSyntax,
      manifestsByKey: keptManifests,
      edgesByPath: keptEdges
    }
  }
}
