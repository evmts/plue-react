/**
 * Advisory snapshot comparison. This cannot authorize a cache hit or skipping a check.
 *
 * @since 1.0.0
 */

import { diffModuleSyntaxInternal, type FileSemanticDiff } from "./Diff.ts"
import type { CandidateTarget, TargetImpact } from "./Evidence.ts"
import {
  analyzeGraphImpact,
  parseUnitLabel,
  snapshotMatcher,
  type TargetGraph,
  type TargetGraphSignal
} from "./Graph.ts"
import { isAnalyzableCodeFile } from "./Lexer.ts"
import { compareText, projectOfLabel, TEST_PATH_PATTERN } from "./Paths.ts"
import { type ResolvedModuleEdges, resolveModuleEdges, type WorkspacePackageEntry } from "./Resolution.ts"
import { analyzeModuleSyntax, type ModuleDependencySyntax, type ModuleSyntax } from "./Syntax.ts"

/**
 * Incremental cache callbacks for reusing parsed module dependency syntax and
 * resolved import edges across snapshots.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotDependencyCache {
  readonly getResolvedEdges: (path: string) => ResolvedModuleEdges | undefined
  readonly setResolvedEdges: (path: string, edges: ResolvedModuleEdges) => void
  readonly getSyntax: (path: string) => ModuleDependencySyntax | undefined
  readonly setSyntax: (path: string, syntax: ModuleDependencySyntax) => void
}

/**
 * Load status of the persistent live dependency cache for one snapshot.
 *
 * @category models
 * @since 1.0.0
 */
export type LiveDependencyCacheStatus =
  | "hit"
  | "miss"
  | "stale-schema"
  | "corrupt"
  | "disabled"
  | "unavailable"

/**
 * Incremental reuse counts and persistence status for a live dependency
 * snapshot invocation.
 *
 * @category models
 * @since 1.0.0
 */
export interface LiveDependencyCacheStats {
  readonly status: LiveDependencyCacheStatus
  readonly edgeEpochReused: boolean
  readonly manifestHits: number
  readonly manifestParses: number
  readonly syntaxHits: number
  readonly filesParsed: number
  readonly edgeHits: number
  readonly edgeComputations: number
  readonly persisted: boolean
  readonly wroteCache: boolean
}

/**
 * Input snapshot passed to `analyzeSnapshotImpact` for both live checkouts and
 * historical git revisions.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotInput {
  readonly changedFiles: ReadonlyArray<string>
  readonly candidateLabels: ReadonlyArray<string>
  readonly graph: TargetGraph
  readonly allFiles: ReadonlyArray<string>
  readonly workspacePackages?: ReadonlyMap<string, WorkspacePackageEntry> | undefined
  readonly readBefore: (path: string) => string | undefined
  readonly readAfter: (path: string) => string | undefined
  readonly changedLinesByFile?: ReadonlyMap<string, number> | undefined
  readonly syntaxCache?: Map<string, ModuleSyntax> | undefined
  readonly dependencyCache?: SnapshotDependencyCache | undefined
  readonly maxFilesToParse?: number | undefined
}

/**
 * Complete pre-dispatch impact analysis for one change snapshot, providing
 * enriched `CandidateTarget` entries, per-file syntax diffs and estimated
 * affected test files.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotImpactResult {
  readonly changedFiles: ReadonlyArray<string>
  readonly totalChangedLines: number
  readonly fileDiffs: ReadonlyArray<FileSemanticDiff>
  readonly candidates: ReadonlyArray<CandidateTarget>
  readonly graphSignals: ReadonlyMap<string, TargetGraphSignal>
  readonly parsedFilesCount: number
  readonly syntaxCacheHits: number
  readonly edgeCacheHits: number
  readonly edgeComputations: number
  readonly liveCache?: LiveDependencyCacheStats | undefined
}

const isTestSourceFile = (path: string): boolean => isAnalyzableCodeFile(path) && TEST_PATH_PATTERN.test(path)

/**
 * Compute full causal pre-dispatch impact across target graph, AST/syntax
 * diffs, workspace import closures and test-file granularity.
 *
 * Shared identically by live verification (`Check.vibe`), `predict score`,
 * `predict impact`, and historical `predict enrich`.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeSnapshotImpact = (input: SnapshotInput): SnapshotImpactResult => {
  const changedFiles = [...new Set(input.changedFiles)].sort(compareText)
  const changedSet = new Set(changedFiles)
  // Deleted files are absent from the new tree, but still affect their importers.
  const fileSet = new Set([...input.allFiles, ...changedFiles])
  const workspacePackages = input.workspacePackages ?? new Map<string, WorkspacePackageEntry>()
  const syntaxCache = input.syntaxCache ?? new Map<string, ModuleSyntax>()
  const depCache = input.dependencyCache
  const maxFilesToParse = input.maxFilesToParse ?? 2500

  // 1. Semantic diff of each changed file
  const fileDiffs: Array<FileSemanticDiff> = []
  const diffByPath = new Map<string, FileSemanticDiff>()
  let totalChangedLines = 0
  for (const file of changedFiles) {
    // Git already counted changed lines. A binary or private fixture's contents
    // are unnecessary for following a file reference.
    const inspect = isAnalyzableCodeFile(file) || !input.changedLinesByFile?.has(file)
    const { afterSyntax, diff } = diffModuleSyntaxInternal(
      file,
      inspect ? input.readBefore(file) : undefined,
      inspect ? input.readAfter(file) : undefined,
      input.changedLinesByFile?.get(file)
    )
    if (afterSyntax !== undefined && depCache !== undefined) depCache.setSyntax(file, afterSyntax)
    fileDiffs.push(diff)
    diffByPath.set(file, diff)
    totalChangedLines += diff.changedLines
  }
  const allChangedCommentOnly = fileDiffs.length > 0 && fileDiffs.every((d) => d.commentOrFormatOnly)

  // 2. Target-graph BFS distances, fan-out and direct input causes
  const matchesInput = snapshotMatcher()
  const graphSignals = analyzeGraphImpact(input.graph, changedFiles, input.candidateLabels)

  // 3. Cached syntax and resolved-edge reader with bounded parse budget
  let parsedFilesCount = 0
  let syntaxCacheHits = 0
  let edgeCacheHits = 0
  let edgeComputations = 0
  const consulted = new Set<string>()
  const localEdges = new Map<string, ResolvedModuleEdges>()
  const resolvedEdgesOf = (path: string): ResolvedModuleEdges | undefined => {
    if (!fileSet.has(path) || !isAnalyzableCodeFile(path)) return undefined
    const memo = localEdges.get(path)
    if (memo !== undefined) return memo
    if (!consulted.has(path) && consulted.size >= maxFilesToParse) return undefined
    consulted.add(path)

    const cachedEdges = depCache?.getResolvedEdges(path)
    if (cachedEdges !== undefined) {
      edgeCacheHits += 1
      localEdges.set(path, cachedEdges)
      return cachedEdges
    }

    let syn: ModuleDependencySyntax | undefined = syntaxCache.get(path)
    if (syn !== undefined) {
      syntaxCacheHits += 1
    } else {
      syn = depCache?.getSyntax(path)
      if (syn !== undefined) {
        syntaxCacheHits += 1
      } else {
        const text = input.readAfter(path)
        if (text === undefined) return undefined
        parsedFilesCount += 1
        const parsed = analyzeModuleSyntax(text)
        syntaxCache.set(path, parsed)
        syn = { imports: parsed.imports, hasOpenImport: parsed.hasOpenImport }
        depCache?.setSyntax(path, syn)
      }
    }

    edgeComputations += 1
    const edges = resolveModuleEdges(path, syn, fileSet, workspacePackages)
    localEdges.set(path, edges)
    depCache?.setResolvedEdges(path, edges)
    return edges
  }

  // 4. Identify test files belonging to each candidate package/target
  const testsByProject = new Map<string, Array<string>>()
  const candidateProjects = new Set<string>()
  for (const label of input.candidateLabels) {
    const unit = parseUnitLabel(label)
    const proj = unit?.packagePath ?? input.graph.targets.get(label)?.project ?? projectOfLabel(label)
    candidateProjects.add(proj)
  }
  const nestedProjects = new Set(candidateProjects)
  for (const node of input.graph.targets.values()) nestedProjects.add(node.project)
  for (const entry of workspacePackages.values()) nestedProjects.add(entry.dir)
  const belongsToRoot = (file: string): boolean => {
    for (let i = file.indexOf("/"); i > 0; i = file.indexOf("/", i + 1)) {
      if (nestedProjects.has(file.slice(0, i))) return false
    }
    return true
  }
  for (const file of input.allFiles) {
    if (!isTestSourceFile(file)) continue
    for (const proj of candidateProjects) {
      if (proj === "." ? belongsToRoot(file) : file.startsWith(`${proj}/`)) {
        let list = testsByProject.get(proj)
        if (list === undefined) {
          list = []
          testsByProject.set(proj, list)
        }
        list.push(file)
      }
    }
  }

  // 5. Memoized import-closure impact per file (distance to any changed file + reached symbols)
  interface FileReach {
    readonly distance: number
    readonly open: boolean
    readonly reachedChanged: ReadonlySet<string>
    readonly matchedExports: ReadonlySet<string>
  }

  const fileReachCache = new Map<string, FileReach>()
  // A shared import can be reached by thousands of paths through barrel modules.
  // Cache every subproblem by remaining depth. Depth increases on every edge
  // (including cycles), so a truncated traversal cannot poison a shallower one.

  const reachOf = (file: string, depth: number): FileReach => {
    const key = `${depth}:${file}`
    const cached = fileReachCache.get(key)
    if (cached !== undefined) return cached
    if (changedSet.has(file)) {
      const selfDiff = diffByPath.get(file)!
      const direct: FileReach = {
        distance: 0,
        open: false,
        reachedChanged: new Set([file]),
        matchedExports: new Set(selfDiff.changedExportNames.map((exp) => `${file}:${exp}`))
      }
      fileReachCache.set(key, direct)
      return direct
    }
    if (depth >= 8) {
      return { distance: -1, open: true, reachedChanged: new Set(), matchedExports: new Set() }
    }
    const resolved = resolvedEdgesOf(file)
    let bestDist = -1
    let open = resolved?.hasOpenImport ?? true
    const reachedChanged = new Set<string>()
    const matchedExports = new Set<string>()

    if (resolved !== undefined) {
      for (const cwdRef of resolved.cwdRefs) {
        // A working-directory-relative read is possible, not a proven import.
        if (changedFiles.some((path) => ("/" + path + "/").includes("/" + cwdRef + "/"))) open = true
      }
      for (const dirRef of resolved.directoryRefs) {
        // A directory reference covers every changed path below it.
        for (const changed of changedFiles) {
          if (dirRef === "" || changed.startsWith(dirRef + "/")) {
            bestDist = 1
            reachedChanged.add(changed)
          }
        }
      }
      for (const edge of resolved.edges) {
        if (changedSet.has(edge.target)) {
          bestDist = 1
          reachedChanged.add(edge.target)
          const diff = diffByPath.get(edge.target)!
          for (const exp of diff.changedExportNames) {
            if (edge.anyExport || edge.names.includes(exp) || exp.startsWith("*:")) {
              matchedExports.add(`${edge.target}:${exp}`)
            }
          }
          continue
        }
        if (!isAnalyzableCodeFile(edge.target)) continue
        const child = reachOf(edge.target, depth + 1)
        if (child.open) open = true
        if (child.distance >= 0) {
          const d = child.distance + 1
          if (bestDist === -1 || d < bestDist) bestDist = d
          for (const c of child.reachedChanged) reachedChanged.add(c)
          for (const e of child.matchedExports) matchedExports.add(e)
        }
      }
    }
    const result: FileReach = { distance: bestDist, open, reachedChanged, matchedExports }
    fileReachCache.set(key, result)
    return result
  }

  // Non-code fixture edits also reach tests through their import closures.
  const changedCodeFiles = fileDiffs.filter((d) => d.isCode)
  const totalChangedExports = changedCodeFiles.reduce((sum, d) => sum + d.changedExportNames.length, 0)

  const candidates: Array<CandidateTarget> = []
  for (const label of input.candidateLabels) {
    const unit = parseUnitLabel(label)
    const graphLabel = unit?.target ?? label
    const node = input.graph.targets.get(graphLabel)
    const signal = graphSignals.get(label)!
    const project = unit?.packagePath ?? node?.project ?? projectOfLabel(graphLabel)

    // Determine the exact test files owned by this target (or single test file for a unit target)
    let targetTests: ReadonlyArray<string>
    if (unit !== undefined) {
      targetTests = [unit.file]
    } else if (node !== undefined && node.inputs.length > 0) {
      const projectTests = testsByProject.get(project) ?? []
      const matched = projectTests.filter((file) => node.inputs.some((inp) => matchesInput(inp, file)))
      targetTests = matched.length > 0 ? matched : projectTests
    } else {
      targetTests = testsByProject.get(project) ?? []
    }

    // A fixture or dynamic loader may cross project boundaries without a target edge.
    const sameProjectChanged = changedFiles.some((f) =>
      project === "." ? belongsToRoot(f) : f.startsWith(`${project}/`)
    )
    const shouldWalkImports = changedFiles.length > 0 && targetTests.length > 0

    let minImportDist = -1
    let openImport = false
    const reachedFiles = new Set<string>()
    const matchedExportKeys = new Set<string>()
    const hitTests: Array<{ readonly file: string; readonly dist: number; readonly symbols: number }> = []

    if (shouldWalkImports) {
      for (const testFile of targetTests) {
        if (!isAnalyzableCodeFile(testFile)) continue
        const r = reachOf(testFile, 0)
        if (r.open) openImport = true
        if (r.distance >= 0) {
          if (minImportDist === -1 || r.distance < minImportDist) minImportDist = r.distance
          for (const c of r.reachedChanged) reachedFiles.add(c)
          for (const e of r.matchedExports) matchedExportKeys.add(e)
          hitTests.push({ file: testFile, dist: r.distance, symbols: r.matchedExports.size })
        } else if (r.open) {
          // An incomplete closure is never evidence that the test is unaffected.
          hitTests.push({ file: testFile, dist: Number.POSITIVE_INFINITY, symbols: 0 })
        }
      }
    }

    hitTests.sort((a, b) => a.dist - b.dist || b.symbols - a.symbols || compareText(a.file, b.file))
    const affectedTestPaths = hitTests.map((t) => t.file)

    // Semantic change flags over reached files (or directly matching package files when no test files exist, e.g. typecheck/lint)
    const relevantDiffs = reachedFiles.size > 0
      ? [...reachedFiles].map((f) => diffByPath.get(f)!).filter((d) => d !== undefined)
      : sameProjectChanged
      ? fileDiffs.filter((d) => (project === "." ? belongsToRoot(d.path) : d.path.startsWith(`${project}/`)))
      : signal.directInputMatch && node !== undefined && node.inputs.length > 0
      ? fileDiffs.filter((d) => node.inputs.some((inp) => matchesInput(inp, d.path)))
      : []

    const exportedSignatureChange = relevantDiffs.some((d) => d.exportedSignatureChanged)
    const runtimeBodyChange = relevantDiffs.some((d) => d.runtimeBodyChanged)
    const typeOnlyChange = relevantDiffs.length > 0 && relevantDiffs.every((d) => d.typeOnlyChange)
    const symbolOverlapRatio = totalChangedExports > 0
      ? Math.min(1, matchedExportKeys.size / totalChangedExports)
      : 0

    // If import closure proves reachability when graph lacked edges, refine graphDistance causally
    const effectiveGraphDistance = signal.graphDistance >= 0
      ? signal.graphDistance
      : minImportDist >= 0
      ? minImportDist
      : -1

    const impact: TargetImpact = {
      directInputMatch: signal.directInputMatch,
      affectedInputRatio: signal.affectedInputRatio,
      conservativeSelection: signal.conservativeSelection && minImportDist < 0,
      importReachable: minImportDist >= 0,
      importDistance: minImportDist,
      symbolOverlapRatio,
      affectedTestFiles: hitTests.length,
      affectedTestFileRatio: targetTests.length === 0 ? 0 : hitTests.length / targetTests.length,
      exportedSignatureChange,
      runtimeBodyChange,
      typeOnlyChange,
      commentOnlyChange: allChangedCommentOnly,
      hasOpenImport: openImport,
      unitGranularity: unit !== undefined
    }

    candidates.push({
      target: label,
      project,
      graphDistance: effectiveGraphDistance,
      testCount: targetTests.length,
      ...(signal.rule === undefined ? {} : { rule: signal.rule }),
      ...(signal.tags === undefined ? {} : { tags: signal.tags }),
      ...(signal.mandatory === undefined ? {} : { mandatory: signal.mandatory }),
      dependencyCount: signal.dependencyCount,
      dependentCount: signal.dependentCount,
      ...(signal.dependencies.length > 0 ? { dependencies: signal.dependencies } : {}),
      impact,
      ...(affectedTestPaths.length > 0 ? { affectedTestPaths } : {})
    })
  }

  return {
    changedFiles,
    totalChangedLines,
    fileDiffs,
    candidates,
    graphSignals,
    parsedFilesCount,
    syntaxCacheHits,
    edgeCacheHits,
    edgeComputations
  }
}
