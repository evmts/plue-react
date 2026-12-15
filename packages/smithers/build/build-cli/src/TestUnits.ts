/**
 * Test units: one test file of a `Vitest` target as the unit of work.
 *
 * A target that declares `units: "file"` is read as one unit per test file.
 * A unit's inputs are what its test file reaches (the TypeScript dependency
 * closure the {@link Resolver} computes, `new URL(path, import.meta.url)`
 * references included) plus the inputs every unit of its target shares: the
 * runner's config and what it reaches, and every declared input no test file
 * reaches. A change reruns only the units whose inputs hold a changed file.
 * A unit whose closure has an import nothing could follow is affected by
 * every change.
 *
 * Walked resolver rows are compiled once into strongly connected components
 * (SCCs) with bitset reachability and a reverse-DAG inverted index, so shared
 * dependency subgraphs and import cycles are traversed once across the target
 * rather than once per test file.
 *
 * When coverage is enabled on the target, each selected unit runs as its own
 * `vitest run <file>` and writes a blob of its results and coverage; the
 * target's own row merges every unit's blob and judges the coverage thresholds
 * once every unit has a stored blob for its current inputs. When coverage is
 * explicitly disabled on the target, selected units run in deterministic
 * bounded Vitest batches verified strictly against Vitest's native JSON report,
 * and the run record flags that coverage was not judged.
 *
 * The design, its prior art and its limits are in the test units concept
 * page of the `@smthrs/build` documentation.
 *
 * @since 1.0.0
 */

import * as Exec from "@smthrs/targets/Exec"
import * as Input from "@smthrs/targets/Input"
import * as PackageManager from "@smthrs/targets/PackageManager"
import * as Runtime from "@smthrs/targets/Runtime"
import * as Target from "@smthrs/targets/Target"
import * as Vitest from "@smthrs/targets/Vitest"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { Minimatch } from "minimatch"
import * as NodeFs from "node:fs/promises"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import * as Affected from "./Affected.ts"
import { type CacheStore, openCache } from "./Cache.ts"
import * as ContainedProcess from "./internal/ContainedProcess.ts"
import type * as ModuleEvidence from "./internal/ModuleEvidence.ts"
import { containedRelative } from "./internal/Path.ts"
import {
  type CompiledUnitGraph,
  compileWalkedGraph,
  computeSccDependencies,
  computeUnitKey,
  globMatchingEntries,
  indexEntriesByScc,
  reachFrom,
  reverseReachableEntries,
  universeOfEntries
} from "./internal/TestUnitGraph.ts"
import {
  defaultMaxBatchSize,
  type ExpectedBatchUnit,
  normalizePositiveInt,
  planExecutionBatches,
  verifyVitestBatchReport
} from "./internal/TestUnitSchedule.ts"
import { byCodeUnit, posix, sha256Hex } from "./internal/Text.ts"
import type { PackageIndex } from "./PackageIndex.ts"
import * as Resolver from "./Resolver.ts"
import * as WorkspaceToolchain from "./WorkspaceToolchain.ts"

export {
  collectTypeScriptEvidence,
  decodeModuleEvidence,
  emptyEvidence,
  fromViteModuleGraph,
  mergeEvidence,
  prioritizeByPrediction,
  schemaVersion as evidenceSchemaVersion
} from "./internal/ModuleEvidence.ts"
export type {
  DiagnosticFact,
  EvidenceEdge,
  EvidenceEdgeKind,
  EvidenceSource,
  GlobFact,
  ModuleEvidence,
  NormalizedViteAlias,
  ResolvedSpecifierFact,
  SelectionPrediction,
  TypeScriptEvidenceOptions,
  UnprovenDynamicFact,
  VerifiedVirtualModule,
  VirtualModuleFact,
  ViteAliasLike,
  ViteEvidenceOptions,
  ViteModuleGraphLike,
  ViteModuleNodeLike,
  ViteServerLike
} from "./internal/ModuleEvidence.ts"

/**
 * The dependency-closure strategy units are computed with.
 *
 * @category constants
 * @since 1.0.0
 */
export const strategy = "typescript"

/**
 * The key format. Bump it when what a key covers changes.
 *
 * @category constants
 * @since 1.0.0
 */
export const keyFormat = "smthrs-test-unit/2"

const keyFormatJson = JSON.stringify(keyFormat)

/**
 * Units could not be read: the label names no single target, the target does
 * not declare `units: "file"`, or its `tests` are not files or globs.
 *
 * @category errors
 * @since 1.0.0
 */
export class UnitsError extends Data.TaggedError("smithers-build/UnitsError")<{
  readonly reason: "not_one_target" | "not_units" | "unsupported_input"
  readonly message: string
}> {
  constructor(reason: UnitsError["reason"], message: string) {
    super({ reason, message })
  }
}

/**
 * The label of one unit: its target's label, `#`, and the test file's path
 * from the target's package directory. A target name cannot hold `#`, so the
 * first `#` splits a unit label back into its two parts.
 *
 * @category labels
 * @since 1.0.0
 */
export const label = (target: string, packagePath: string, file: string): string => {
  const prefix = packagePath === "" ? "" : `${packagePath}/`
  return `${target}#${file.startsWith(prefix) ? file.slice(prefix.length) : `//${file}`}`
}

/**
 * Reads a unit label back into its target label and workspace-relative test
 * file, or `undefined` for a label that names no unit.
 *
 * @category labels
 * @since 1.0.0
 */
export const parse = (
  unit: string
): { readonly target: string; readonly packagePath: string; readonly file: string } | undefined => {
  const match = /^(\/\/([A-Za-z0-9._/-]*):[A-Za-z0-9._-]+)#(.+)$/.exec(unit)
  if (match === null) return undefined
  const [, target, packagePath, path] = match as unknown as [string, string, string, string]
  const file = path.startsWith("//") ? path.slice(2) : packagePath === "" ? path : `${packagePath}/${path}`
  return file === "" ? undefined : { target, packagePath, file }
}

/**
 * One file a unit reads, with the digest of its content.
 *
 * @category models
 * @since 1.0.0
 */
export interface ClosureFile {
  readonly path: string
  readonly digest: string
}

/**
 * An import the strategy could not follow to a file.
 *
 * @category models
 * @since 1.0.0
 */
export interface OpenImport {
  readonly from: string
  readonly specifier: string
}

/**
 * A dependency closure, in the shape `smithers-ci` contract 9 fixes.
 *
 * @category models
 * @since 1.0.0
 */
export interface Closure {
  readonly strategy: string
  readonly entries: ReadonlyArray<string>
  readonly files: ReadonlyArray<ClosureFile>
  readonly packages: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<OpenImport>
  readonly dynamic: ReadonlyArray<OpenImport>
}

/**
 * One test file as a unit of work.
 *
 * `reached` is what the test file reaches, itself included. `dependencies`
 * are the target's dependencies whose outputs the unit reads. `key` covers
 * everything the unit reads; see {@link discover}.
 *
 * @category models
 * @since 1.0.0
 */
export interface Unit {
  readonly label: string
  readonly file: string
  readonly reached: ReadonlyArray<ClosureFile>
  readonly packages: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<OpenImport>
  readonly dynamic: ReadonlyArray<OpenImport>
  readonly dependencies: ReadonlyArray<string>
  readonly key: string
  /** Compiler error diagnostics reaching this unit, when compiler analysis ran and found any. */
  readonly diagnostics?: ReadonlyArray<ModuleEvidence.DiagnosticFact> | undefined
}

/**
 * Every unit of one target, with the inputs all of them share.
 *
 * @category models
 * @since 1.0.0
 */
export interface Units {
  readonly target: string
  readonly packagePath: string
  /** The target's attributes, with the workspace's package manager and runtime filled in. */
  readonly attrs: Vitest.Attrs
  readonly units: ReadonlyArray<Unit>
  /** Files every unit reads: the config's closure and each declared input no test file reaches. */
  readonly shared: ReadonlyArray<ClosureFile>
  /** The label of every dependency the target declares. */
  readonly dependencies: ReadonlyArray<string>
  /** Canonical digest of merged module evidence when compiler or bundler evidence was active. */
  readonly evidenceDigest?: string | undefined
  /** Merged verified module facts when compiler, bundler, or glob evidence was active. */
  readonly evidence?: ModuleEvidence.ModuleEvidence | undefined
}

/** Whether a unit's closure names every file its test file can read. */
const complete = (unit: Unit): boolean => unit.unresolved.length === 0 && unit.dynamic.length === 0

interface DiscoveredGraphMeta {
  readonly graph: CompiledUnitGraph
  readonly entriesByScc: ReadonlyMap<number, ReadonlyArray<number>>
  readonly sharedPaths: ReadonlySet<string>
  readonly universePaths: ReadonlySet<string>
}

interface SelectionIndex {
  readonly shared: ReadonlySet<string>
  readonly incompleteUnits: ReadonlyArray<number>
  readonly diagnosticUnits: ReadonlyArray<number>
  readonly dependencyReaders: ReadonlyMap<string, ReadonlyArray<number>>
  readonly readersOf: (file: string) => ReadonlyArray<number>
  readonly globReadersOf: (file: string) => ReadonlyArray<number>
  readonly hasReadPath: (file: string) => boolean
  readonly isTest: (path: string) => boolean
}

const discoveredMeta = new WeakMap<Units, DiscoveredGraphMeta>()
const selectionIndexCache = new WeakMap<Units, SelectionIndex>()

/**
 * The unit's closure as a contract 9 document: what its test file reaches
 * and what every unit of its target reads, so a consumer that reads only
 * `files` selects correctly.
 *
 * @category accessors
 * @since 1.0.0
 */
export const closure = (units: Units, unit: Unit): Closure => {
  const files = new Map(units.shared.map((file) => [file.path, file.digest]))
  for (const file of unit.reached) files.set(file.path, file.digest)
  return {
    strategy,
    entries: [unit.file],
    files: [...files.keys()].sort(byCodeUnit).map((path) => ({ path, digest: files.get(path)! })),
    packages: unit.packages,
    unresolved: unit.unresolved,
    dynamic: unit.dynamic
  }
}

/** Existing ancestor `node_modules` directories for `packagePath`, deepest first. */
const ancestorNodeModules = async (root: string, packagePath: string): Promise<ReadonlyArray<string>> => {
  const parts = packagePath.split("/").filter((part) => part !== "")
  const candidates: Array<string> = []
  for (let depth = parts.length; depth >= 0; depth -= 1) {
    candidates.push(NodePath.join(root, ...parts.slice(0, depth), "node_modules"))
  }
  const present = await Promise.all(
    candidates.map((directory) =>
      NodeFs.stat(directory).then((stats) => stats.isDirectory() ? directory : undefined, () => undefined)
    )
  )
  return present.filter((directory): directory is string => directory !== undefined)
}

/**
 * The workspace directory a package name resolves to from `packagePath`, or
 * `undefined` for a package installed from a registry or not installed.
 */
const workspacePackage = async (
  root: string,
  nodeModulesDirs: ReadonlyArray<string>,
  name: string
): Promise<string | undefined> => {
  for (const directory of nodeModulesDirs) {
    try {
      const real = await NodeFs.realpath(NodePath.join(directory, name))
      const relative = containedRelative(root, real)
      if (relative === undefined) return undefined
      const path = posix(relative)
      return path.split("/").includes("node_modules") ? undefined : path
    } catch {
      // Not installed at this level; the next one up may have it.
    }
  }
  return undefined
}

const indexEvidence = (
  evidence: ModuleEvidence.ModuleEvidence,
  shared: ReadonlyArray<{ readonly path: string }>
) => {
  const buckets = new Map<string, Array<unknown>>()
  for (
    const group of [
      evidence.edges,
      evidence.resolvedSpecifiers,
      evidence.virtualModules,
      evidence.unprovenDynamic,
      evidence.globs
    ]
  ) {
    for (const item of group) {
      const bucket = buckets.get(item.from)
      if (bucket === undefined) buckets.set(item.from, [item])
      else bucket.push(item)
    }
  }
  const hashes = new Map<string, string>()
  for (const [path, items] of buckets) hashes.set(path, sha256Hex(JSON.stringify(items)))
  const slice = (files: ReadonlyArray<{ readonly path: string }>) => {
    const result: Array<string> = []
    for (const { path } of files) {
      const hash = hashes.get(path)
      if (hash !== undefined) result.push(hash)
    }
    return result
  }
  const common = sha256Hex(
    JSON.stringify([evidence.schemaVersion, evidence.sources, evidence.viteAliases, slice(shared)])
  )
  return (files: ReadonlyArray<{ readonly path: string }>) =>
    JSON.stringify(sha256Hex(JSON.stringify([common, slice(files)])))
}

/**
 * Reads the units of one target that declares `units: "file"`.
 *
 * One resolver walk over every test file and the config gives the rows each
 * unit's closure is read from, so a file ten units reach is parsed once.
 * The walked graph is then condensed into strongly connected components once
 * so shared dependency subgraphs and cycles are propagated in one pass rather
 * than walked per test file.
 *
 * A unit's `key` is the digest of its label, the target's run settings, what
 * its test file reaches, the packages it imports by name, its open imports,
 * the shared inputs, and the dependencies it reads. It does not cover the
 * executed toolchain or a dependency's key, so on its own it does not make a
 * result safe to cache.
 *
 * @category discovery
 * @since 1.0.0
 */
export const discover = async (options: {
  readonly index: PackageIndex
  readonly target: string
  readonly cacheDirectory?: string | undefined
  readonly cache?: CacheStore | undefined
  readonly compiler?: boolean | undefined
  readonly evidence?: ModuleEvidence.ModuleEvidence | undefined
  readonly tsconfig?: string | undefined
}): Promise<Units> => {
  const { index } = options
  const rows = index.resolve(options.target)
  const row = rows[0]
  if (row === undefined || rows.length !== 1) {
    throw new UnitsError("not_one_target", `${options.target} names ${rows.length} targets; units reads exactly one`)
  }
  const metadata = Target.metadata(row.target)
  const attrs = WorkspaceToolchain.fill(
    metadata.workspaceAttrs,
    metadata.attrs,
    WorkspaceToolchain.of(index.workspace)
  ) as Vitest.Attrs
  if (metadata.target !== "Vitest" || attrs.units !== "file") {
    throw new UnitsError("not_units", `${row.label} runs as one unit; a Vitest target declares units: "file" to split`)
  }
  const base = NodePath.join(index.root, row.packagePath)
  const anchored = (declared: ReadonlyArray<Input.Declared>, what: string, strict: boolean) =>
    declared.flatMap((source) => {
      if (source._tag === "File" || source._tag === "Glob") return [{ base, source }]
      if (strict) {
        throw new UnitsError("unsupported_input", `${row.label}: ${what} must be files or globs, not ${source._tag}`)
      }
      return []
    })
  const testSources = anchored(attrs.tests, "tests", true)
  const extraSources = anchored(attrs.sources, "sources", false)
  const tsconfig = posix(NodePath.join(row.packagePath, "tsconfig.json"))
  const tsconfigTest = posix(NodePath.join(row.packagePath, "tsconfig.test.json"))
  const [tests, sources, packageConfig, packageTestConfig] = await Promise.all([
    Resolver.expandAnchoredSources({
      workspaceRoot: index.root,
      cacheDirectory: options.cacheDirectory,
      sources: testSources,
      requireFiles: true
    }),
    Resolver.expandAnchoredSources({
      workspaceRoot: index.root,
      cacheDirectory: options.cacheDirectory,
      sources: extraSources,
      requireFiles: false
    }),
    NodeFs.access(NodePath.join(index.root, tsconfig)).then(() => true, () => false),
    options.compiler === true
      ? NodeFs.access(NodePath.join(index.root, tsconfigTest)).then(() => true, () => false)
      : Promise.resolve(false)
  ])
  const config = attrs.config === null ? undefined : Input.resolvePath(row.packagePath, attrs.config.path)
  const declared = new Set([...sources, ...tests])
  if (config !== undefined) declared.add(config)

  // The package's own tsconfig decides path aliases when it has one; compiler mode
  // prefers `tsconfig.test.json` when present so test files match the package's test check.
  const selectedTsconfig = options.tsconfig ??
    (options.compiler === true && packageTestConfig ? tsconfigTest : packageConfig ? tsconfig : undefined)
  const resolver = await Resolver.loadResolverConfig({
    workspaceRoot: index.root,
    tsconfig: selectedTsconfig
  })
  const walked = new Map<string, Resolver.FileRow>()
  const collectedEvidence: { current: ModuleEvidence.ModuleEvidence | undefined } = { current: undefined }
  await Resolver.computeClosure({
    config: resolver,
    entries: config === undefined ? tests : [...tests, config],
    cache: options.cache,
    references: true,
    rows: walked,
    compiler: options.compiler,
    evidence: options.evidence,
    collectedEvidence
  })

  const activeEvidence = collectedEvidence.current
  const graph = compileWalkedGraph(walked, { evidence: activeEvidence })
  const universe = universeOfEntries(graph, tests)
  const configured = config === undefined ? undefined : reachFrom(graph, config)

  const shared = new Map((configured?.files ?? []).map((file) => [file.path, file.digest]))
  const unreached = [...declared].filter((path) => !universe.filePaths.has(path) && !shared.has(path)).sort(byCodeUnit)
  // A declared file that vanished since the expansion digests as the text "undefined".
  for (const file of await Input.digestFiles(index.root, unreached)) shared.set(file.path, String(file.digest))
  const sharedFiles = [...shared.keys()].sort(byCodeUnit).map((path) => ({ path, digest: shared.get(path)! }))
  const sharedDigest = sha256Hex(JSON.stringify(sharedFiles))
  const sharedDigestJson = JSON.stringify(sharedDigest)

  const dependencies = metadata.dependencies.flatMap((dependency) => {
    const dependencyLabel = index.labelOf(dependency)
    return dependencyLabel === undefined ? [] : [dependencyLabel]
  }).sort(byCodeUnit)
  const dependencyPaths = new Map(dependencies.map((dependency) => [
    dependency,
    index.resolve(dependency)[0]!.packagePath
  ]))

  const packageDirectories = new Map<string, string | undefined>()
  if (dependencies.length > 0 && universe.builtPackages.length > 0) {
    const nodeModulesDirs = await ancestorNodeModules(index.root, row.packagePath)
    if (nodeModulesDirs.length > 0) {
      const resolved = await Effect.runPromise(
        Effect.forEach(
          universe.builtPackages,
          (name) =>
            Effect.promise(async () => [name, await workspacePackage(index.root, nodeModulesDirs, name)] as const),
          { concurrency: 16 }
        )
      )
      for (const [name, directory] of resolved) packageDirectories.set(name, directory)
    }
  }

  const dependenciesOfScc = computeSccDependencies(graph, {
    dependencies,
    dependencyPaths,
    declared,
    packageDirectories
  })

  const settingsJson = JSON.stringify({
    config: config ?? null,
    coverage: attrs.coverage,
    cwd: attrs.cwd,
    env: Object.entries(attrs.env ?? {}).sort(([left], [right]) => byCodeUnit(left, right)),
    environment: attrs.environment,
    passWithNoTests: attrs.passWithNoTests
  })
  const configuredUnresolved = configured?.unresolved ?? []
  const configuredDynamic = configured?.dynamic ?? []
  const configuredUnresolvedJson = configured?.unresolvedItemsJson ?? []
  const configuredDynamicJson = configured?.dynamicItemsJson ?? []
  const configuredDiagnostics = configured?.diagnostics ?? []
  const configuredDiagnosticsJson = configured?.diagnosticsItemsJson ?? []
  // The complete graph digest belongs on the report. A unit depends only
  // on facts reachable from its test or shared setup. Hash each importer
  // once, including the destination so a rewired edge changes the key even
  // if the transitive file set happens to be unchanged.
  const evidenceFor = activeEvidence === undefined ? undefined : indexEvidence(activeEvidence, sharedFiles)

  const units = tests.map((file): Unit => {
    const reached = reachFrom(graph, file)
    const unitLabel = label(row.label, row.packagePath, file)
    // A dependency is read through its outputs: a reached file in its package
    // that this target does not declare, or its package imported by name for
    // more than its manifest.
    const read = dependenciesOfScc(reached.sccId)
    const unresolved = configuredUnresolved.length === 0
      ? reached.unresolved
      : [...reached.unresolved, ...configuredUnresolved]
    const dynamic = configuredDynamic.length === 0
      ? reached.dynamic
      : [...reached.dynamic, ...configuredDynamic]
    const diagList: Array<ModuleEvidence.DiagnosticFact> = []
    const diagJsonList: Array<string> = []
    const seenDiags = new Set<string>()
    const addDiag = (diag: ModuleEvidence.DiagnosticFact, encoded: string): void => {
      if (seenDiags.has(encoded)) return
      seenDiags.add(encoded)
      diagList.push(diag)
      diagJsonList.push(encoded)
    }
    for (let i = 0; i < reached.diagnostics.length; i += 1) {
      addDiag(reached.diagnostics[i]!, reached.diagnosticsItemsJson[i]!)
    }
    for (let i = 0; i < configuredDiagnostics.length; i += 1) {
      addDiag(configuredDiagnostics[i]!, configuredDiagnosticsJson[i]!)
    }
    for (let i = 0; i < graph.projectDiagnostics.length; i += 1) {
      addDiag(graph.projectDiagnostics[i]!, graph.projectDiagnosticJson[i]!)
    }
    return {
      label: unitLabel,
      file,
      reached: reached.files,
      packages: reached.packages,
      unresolved,
      dynamic,
      dependencies: read,
      ...(diagList.length === 0 ? {} : { diagnostics: diagList }),
      key: computeUnitKey({
        formatJson: keyFormatJson,
        unitLabel,
        settingsJson,
        reached,
        configuredUnresolvedJson,
        configuredDynamicJson,
        sharedDigestJson,
        dependencies: read,
        evidenceDigestJson: evidenceFor?.(reached.files),
        diagnosticsItemsJson: diagJsonList.length === 0 ? undefined : diagJsonList,
        globsJson: reached.globsJson === "[]" ? undefined : reached.globsJson
      })
    }
  })

  const result: Units = {
    target: row.label,
    packagePath: row.packagePath,
    attrs,
    units,
    shared: sharedFiles,
    dependencies,
    ...(activeEvidence === undefined ? {} : { evidenceDigest: activeEvidence.digest, evidence: activeEvidence })
  }
  discoveredMeta.set(result, {
    graph,
    entriesByScc: indexEntriesByScc(graph, tests),
    sharedPaths: new Set(shared.keys()),
    universePaths: universe.filePaths
  })
  return result
}

/**
 * Why a change reaches one unit.
 *
 * `incomplete`: the unit's closure has an import nothing could follow.
 * `global`: a file every target depends on changed, such as a lockfile.
 * `shared`: a file every unit of the target reads changed. `closure`: a file
 * the test file reaches changed. `dependency`: a dependency the unit reads
 * is affected. `unattributed`: a changed file reaches the target and nothing
 * says which units read it.
 *
 * @category models
 * @since 1.0.0
 */
export type Reason =
  | { readonly kind: "incomplete" }
  | { readonly kind: "diagnostic"; readonly file: string | null; readonly code: number; readonly message: string }
  | { readonly kind: "global" | "shared" | "closure" | "glob" | "unattributed"; readonly file: string }
  | { readonly kind: "dependency"; readonly dependency: string }

/**
 * One change as the target sees it.
 *
 * `global` holds the files that select every target. `reaching` holds the
 * changed files that reach the target itself. `dependencies` maps each
 * affected dependency to the changed files that reach it.
 *
 * @category models
 * @since 1.0.0
 */
export interface Change {
  readonly files: ReadonlyArray<string>
  readonly global: ReadonlyArray<string>
  readonly reaching: ReadonlyArray<string>
  readonly dependencies: ReadonlyMap<string, ReadonlyArray<string>>
}

/** Whether a path that may no longer exist is one the target's `tests` declare. */
const declaresTest = (units: Units): (path: string) => boolean => {
  const matchers = units.attrs.tests.map((source): (path: string) => boolean => {
    if (source._tag === "File") {
      const resolved = Input.resolvePath(units.packagePath, source.path)
      return (path) => path === resolved
    }
    const glob = source as Input.Glob
    const pattern = new Minimatch(Input.resolvePath(units.packagePath, glob.pattern), { dot: true })
    const excludes = glob.exclude.map((exclude) =>
      new Minimatch(Input.resolvePath(units.packagePath, exclude), { dot: true })
    )
    return (path) => pattern.match(path) && !excludes.some((exclude) => exclude.match(path))
  })
  return (path) => matchers.some((matches) => matches(path))
}

const emptyIndices: ReadonlyArray<number> = []

const selectionIndexOf = (units: Units): SelectionIndex => {
  const cached = selectionIndexCache.get(units)
  if (cached !== undefined) return cached

  const meta = discoveredMeta.get(units)
  const shared = meta === undefined ? new Set(units.shared.map((file) => file.path)) : meta.sharedPaths
  const incompleteUnits: Array<number> = []
  const diagnosticUnits: Array<number> = []
  const dependencyReaders = new Map<string, Array<number>>()
  for (let i = 0; i < units.units.length; i += 1) {
    const unit = units.units[i]!
    if (!complete(unit)) incompleteUnits.push(i)
    if (unit.diagnostics !== undefined && unit.diagnostics.length > 0) diagnosticUnits.push(i)
    for (const dependency of unit.dependencies) {
      const list = dependencyReaders.get(dependency)
      if (list === undefined) dependencyReaders.set(dependency, [i])
      else list.push(i)
    }
  }

  let testMatcher: ((path: string) => boolean) | undefined
  const isTest = (path: string): boolean => {
    testMatcher ??= declaresTest(units)
    return testMatcher(path)
  }

  let readersOf: (file: string) => ReadonlyArray<number>
  let globReadersOf: (file: string) => ReadonlyArray<number>
  let hasReadPath: (file: string) => boolean

  if (meta !== undefined) {
    const memo = new Map<string, ReadonlyArray<number>>()
    readersOf = (file: string): ReadonlyArray<number> => {
      const existing = memo.get(file)
      if (existing !== undefined) return existing
      const found = reverseReachableEntries(meta.graph, meta.entriesByScc, file)
      memo.set(file, found)
      return found
    }
    const globMemo = new Map<string, ReadonlyArray<number>>()
    globReadersOf = (file: string): ReadonlyArray<number> => {
      const existing = globMemo.get(file)
      if (existing !== undefined) return existing
      const found = globMatchingEntries(meta.graph, meta.entriesByScc, file)
      globMemo.set(file, found)
      return found
    }
    hasReadPath = (file: string): boolean => shared.has(file) || meta.universePaths.has(file)
  } else {
    let fallbackReaders: Map<string, Array<number>> | undefined
    const buildFallbackReaders = (): Map<string, Array<number>> => {
      if (fallbackReaders !== undefined) return fallbackReaders
      const readers = new Map<string, Array<number>>()
      for (let i = 0; i < units.units.length; i += 1) {
        for (const file of units.units[i]!.reached) {
          const reading = readers.get(file.path)
          if (reading === undefined) readers.set(file.path, [i])
          else reading.push(i)
        }
      }
      fallbackReaders = readers
      return readers
    }
    readersOf = (file: string): ReadonlyArray<number> => buildFallbackReaders().get(file) ?? emptyIndices
    const evidenceGlobs = units.evidence?.globs ?? []
    if (evidenceGlobs.length === 0) {
      globReadersOf = () => emptyIndices
    } else {
      const compiled = evidenceGlobs.map((glob) => ({
        from: glob.from,
        positive: glob.patterns.map((pattern) => new Minimatch(pattern, { dot: false })),
        negative: glob.excludes.map((pattern) => new Minimatch(pattern, { dot: false }))
      }))
      globReadersOf = (file: string): ReadonlyArray<number> => {
        const matched = new Set<number>()
        for (const entry of compiled) {
          if (
            entry.positive.some((matcher) => matcher.match(file)) &&
            !entry.negative.some((matcher) => matcher.match(file))
          ) {
            for (const idx of readersOf(entry.from)) matched.add(idx)
          }
        }
        return matched.size === 0 ? emptyIndices : [...matched].sort((left, right) => left - right)
      }
    }
    hasReadPath = (file: string): boolean => shared.has(file) || buildFallbackReaders().has(file)
  }

  const index: SelectionIndex = {
    shared,
    incompleteUnits,
    diagnosticUnits,
    dependencyReaders,
    readersOf,
    globReadersOf,
    hasReadPath,
    isTest
  }
  selectionIndexCache.set(units, index)
  return index
}

/**
 * Reads one set of changed files as the target sees it, with the same
 * selection `smithers-build affected` makes for whole targets. One
 * difference: `affected` selects every target when the build tool's own
 * source changes. A unit that reads such a file by import is selected by it
 * as by any source file; a tool source no unit reads still selects them all.
 *
 * @category selection
 * @since 1.0.0
 */
export const changeOf = (
  index: PackageIndex,
  units: Units,
  files: ReadonlyArray<string>,
  options: { readonly cacheDirectory?: string } = {}
): Change => {
  const explain = (toolSources: boolean) =>
    Affected.select(index, [units.target, ...units.dependencies], files, { ...options, explain: true, toolSources })
  const strict = explain(true)
  const selection = strict.conservative ? explain(false) : strict
  if (selection.conservative) {
    return { files: selection.files, global: selection.globalInputs, reaching: [], dependencies: new Map() }
  }
  const targetsByLabel = new Map(selection.targets.map((root) => [root.label, root]))
  // The changed files that reach one selected label. For the target itself
  // only its own causes count, and not the one that selects a target with no
  // cache contract on any change: a unit's inputs are stated, so that cause
  // says nothing about a unit. A dependency keeps every cause.
  const reaching = (label: string, own: boolean): ReadonlyArray<string> => {
    const reached = new Set<string>()
    for (const position of targetsByLabel.get(label)?.sources ?? []) {
      const source = selection.sources[position]!
      if (own && source.label !== label) continue
      for (const set of source.changes) {
        for (const entry of selection.changeSets[set]!) {
          const change = selection.changes[entry]!
          if (!own || change.kind !== "uncacheable") reached.add(change.file)
        }
      }
    }
    return [...reached].sort(byCodeUnit)
  }
  // What is left of a conservative selection is the build tool's own sources.
  // One a unit reads is that unit's source file. Any other reaches every unit.
  const global = strict.conservative
    ? (() => {
      const unitIndex = selectionIndexOf(units)
      return strict.globalInputs.filter((file) => !unitIndex.hasReadPath(file))
    })()
    : []
  return {
    files: selection.files,
    global,
    reaching: reaching(units.target, true),
    dependencies: new Map(units.dependencies.flatMap((dependency) => {
      const reached = reaching(dependency, false)
      return reached.length === 0 ? [] : [[dependency, reached] as const]
    }))
  }
}

/**
 * The units one change reaches, in the target's order, each with every
 * reason.
 *
 * A changed file that reaches the target is read in this order. A shared
 * file reaches every unit. A file some test file reaches reaches those
 * units. A deleted test file reaches nothing: its unit is gone. A file that
 * reaches the target only through an affected dependency reaches the units
 * that read that dependency. Any other file reaches every unit, because
 * nothing says who reads it. A unit with an open import is reached by any
 * change at all.
 *
 * @category selection
 * @since 1.0.0
 */
export const select = (
  units: Units,
  change: Change
): ReadonlyArray<{ readonly unit: Unit; readonly reasons: ReadonlyArray<Reason> }> => {
  if (
    change.files.length === 0 &&
    change.global.length === 0 &&
    change.reaching.length === 0 &&
    change.dependencies.size === 0
  ) {
    return []
  }

  const unitIndex = selectionIndexOf(units)
  const every: Array<Reason> = change.global.map((file) => ({ kind: "global", file }))
  const own = new Map<number, Array<Reason>>()
  let viaDependency: ReadonlySet<string> | undefined

  for (const file of change.reaching) {
    if (unitIndex.shared.has(file)) {
      every.push({ kind: "shared", file })
    } else {
      const readers = unitIndex.readersOf(file)
      if (readers.length > 0) {
        const reason: Reason = { kind: "closure", file }
        for (const index of readers) {
          const existing = own.get(index)
          if (existing === undefined) own.set(index, [reason])
          else existing.push(reason)
        }
      } else {
        const globReaders = unitIndex.globReadersOf(file)
        if (globReaders.length > 0) {
          const reason: Reason = { kind: "glob", file }
          for (const index of globReaders) {
            const existing = own.get(index)
            if (existing === undefined) own.set(index, [reason])
            else existing.push(reason)
          }
        } else {
          viaDependency ??= new Set([...change.dependencies.values()].flat())
          if (!unitIndex.isTest(file) && !viaDependency.has(file)) every.push({ kind: "unattributed", file })
        }
      }
    }
  }

  const buildRow = (index: number): { readonly unit: Unit; readonly reasons: ReadonlyArray<Reason> } => {
    const unit = units.units[index]!
    const reasons: Array<Reason> = []
    if (change.files.length > 0 && !complete(unit)) reasons.push({ kind: "incomplete" })
    if (change.files.length > 0 && unit.diagnostics !== undefined) {
      for (const diag of unit.diagnostics) {
        reasons.push({ kind: "diagnostic", file: diag.file, code: diag.code, message: diag.message })
      }
    }
    for (const reason of every) reasons.push(reason)
    const closureReasons = own.get(index)
    if (closureReasons !== undefined) {
      for (const reason of closureReasons) reasons.push(reason)
    }
    if (change.dependencies.size > 0 && unit.dependencies.length > 0) {
      for (const dependency of unit.dependencies) {
        if (change.dependencies.has(dependency)) reasons.push({ kind: "dependency", dependency })
      }
    }
    return { unit, reasons }
  }

  if (every.length > 0) {
    return units.units.map((_, index) => buildRow(index))
  }

  const affected = new Set<number>()
  if (change.files.length > 0) {
    for (const index of unitIndex.incompleteUnits) affected.add(index)
    for (const index of unitIndex.diagnosticUnits) affected.add(index)
  }
  for (const index of own.keys()) affected.add(index)
  for (const dependency of change.dependencies.keys()) {
    for (const index of unitIndex.dependencyReaders.get(dependency) ?? emptyIndices) affected.add(index)
  }
  const ordered = [...affected].sort((left, right) => left - right)
  return ordered.map(buildRow)
}

/**
 * One execution of a unit, as a run record's attempt.
 *
 * @category models
 * @since 1.0.0
 */
export interface Attempt {
  readonly passed: boolean
  readonly durationMs: number
}

/**
 * One row of a run record: a unit's outcome, or the target's own row, which
 * is the merge of every unit's blob and the coverage verdict.
 *
 * @category models
 * @since 1.0.0
 */
export interface Result {
  readonly label: string
  readonly status: "ran" | "failed"
  readonly key: string
  readonly durationMs: number
  readonly target: string
  readonly attempts: ReadonlyArray<Attempt>
  readonly error?: string
}

/**
 * The record of one run of units, in the shape `smithers-ci` contract 1
 * fixes. `units` counts the units the target has; `results` holds the ones
 * that ran.
 *
 * @category models
 * @since 1.0.0
 */
export interface RunRecord {
  readonly ok: boolean
  readonly counts: { readonly hit: number; readonly ran: number; readonly failed: number; readonly skipped: number }
  readonly results: ReadonlyArray<Result>
  readonly verb: "units"
  readonly pattern: string
  readonly jobs: number
  readonly durationMs: number
  readonly units: number
  /** Why the target's coverage was not judged, when it was not. */
  readonly coverage?: string
}

/** The last lines of a failed process's output, bounded for a result row. */
const tail = (text: string): string => {
  const trimmed = text.trimEnd()
  return trimmed.length > 4000 ? trimmed.slice(trimmed.length - 4000) : trimmed
}

/**
 * The directory the blobs of one target are kept in, workspace-relative.
 *
 * @category execution
 * @since 1.0.0
 */
export const blobDirectory = (cacheDirectory: string, target: string): string =>
  posix(NodePath.join(cacheDirectory, "test-units", sha256Hex(target).slice(0, 16)))

const blobStem = (name: string): string => {
  const dot = name.indexOf(".")
  return dot === -1 ? "" : name.slice(0, dot)
}

const expectedAliasesFor = async (root: string, unit: Unit): Promise<ExpectedBatchUnit<Unit>> => {
  const resolved = NodePath.resolve(root, unit.file)
  const real = await NodeFs.realpath(resolved).catch(() => resolved)
  return {
    unit,
    aliases: real === resolved ? [resolved] : [resolved, real]
  }
}

/**
 * Runs the selected units, at most `jobs` concurrently, then judges the target.
 *
 * When coverage is enabled (`attrs.coverage !== false`), each selected unit
 * runs as its own `vitest run <file>` and writes a blob under its key, so a
 * unit that did not run retains the coverage of its last run with the same
 * inputs. Every stale blob is removed first. When every unit of the target has
 * a blob for its current key, the target's own row merges them and judges the
 * coverage thresholds; otherwise the record flags incomplete coverage evidence.
 *
 * When coverage is explicitly disabled (`attrs.coverage === false`), selected
 * units run in deterministic bounded batches (unless `bail` is set or
 * `batchSize` is `1`) verified strictly against Vitest's native JSON report.
 * Missing, malformed, or ambiguous batch reports fail closed rather than
 * treating unverified units as passed, and `coverage` records that coverage
 * was disabled on the target.
 *
 * @category execution
 * @since 1.0.0
 */
export const run = async (options: {
  readonly root: string
  readonly units: Units
  readonly selected: ReadonlyArray<Unit>
  readonly cacheDirectory: string
  readonly jobs: number
  readonly batchSize?: number | undefined
  readonly durations?: ReadonlyMap<string, number> | undefined
  readonly signal?: AbortSignal | undefined
  readonly log?: ((line: string) => void) | undefined
  readonly spawn?: typeof ContainedProcess.run | undefined
}): Promise<RunRecord> => {
  const { units } = options
  const { attrs } = units
  const spawn = options.spawn ?? ContainedProcess.run
  const log = options.log ?? (() => {})
  const started = performance.now()
  const cwd = NodePath.join(options.root, attrs.cwd)
  const environment = Exec.toolEnvironment(Runtime.environment(attrs.runtime, attrs.env), [])
  const vitest = (args: ReadonlyArray<string>) =>
    PackageManager.exec(PackageManager.under(attrs.packageManager, attrs.runtime), ["vitest", ...args])
  const execute = async (
    argv: ReadonlyArray<string>
  ): Promise<{ readonly passed: boolean; readonly output: string }> => {
    let output = ""
    const collect = (text: string) => {
      output += text
    }
    try {
      const code = await spawn({
        command: argv[0]!,
        args: argv.slice(1),
        cwd,
        environment,
        signal: options.signal,
        timeoutMs: attrs.timeoutMs,
        maxOutputBytes: 64 * 1024 * 1024,
        stdout: collect,
        stderr: collect
      })
      return { passed: code === 0, output }
    } catch (cause) {
      return { passed: false, output: `${output}\n${cause instanceof Error ? cause.message : String(cause)}` }
    }
  }
  const order = new Map(units.units.map((unit, position) => [unit.label, position]))
  const concurrency = Math.max(1, Math.min(normalizePositiveInt(options.jobs, 1), Math.max(1, options.selected.length)))
  const results: Array<Result> = []
  let coverage: string | undefined

  if (attrs.coverage) {
    const blobs = NodePath.join(options.root, blobDirectory(options.cacheDirectory, units.target))
    await NodeFs.mkdir(blobs, { recursive: true })
    const blobOf = (unit: Unit) => NodePath.join(blobs, `${unit.key}.blob`)
    // The store holds one blob per unit: whatever no current key names goes,
    // so an edited or deleted test leaves no coverage behind and the store
    // does not grow with every edit.
    const keys = new Set(units.units.map((unit) => unit.key))
    const staleEntries = (await NodeFs.readdir(blobs)).filter((name) => !keys.has(blobStem(name)))
    if (staleEntries.length > 0) {
      await Effect.runPromise(
        Effect.forEach(
          staleEntries,
          (name) => Effect.promise(() => NodeFs.rm(NodePath.join(blobs, name), { recursive: true, force: true })),
          { concurrency: 16 }
        )
      )
    }

    const row = async (
      rowLabel: string,
      key: string,
      argv: ReadonlyArray<string>,
      produced: string | undefined
    ): Promise<Result> => {
      const before = performance.now()
      const outcome = await execute(argv)
      // A run that wrote no blob has nothing to merge, whatever it exited with.
      const written = produced === undefined || await NodeFs.access(produced).then(() => true, () => false)
      const passed = outcome.passed && written
      if (!passed && produced !== undefined) await NodeFs.rm(produced, { force: true })
      const durationMs = Math.round(performance.now() - before)
      log(`${passed ? "ran" : "failed"} ${rowLabel} ${durationMs}ms`)
      return {
        label: rowLabel,
        status: passed ? "ran" : "failed",
        key,
        durationMs,
        target: "Vitest",
        attempts: [{ passed, durationMs }],
        ...(passed ? {} : { error: tail(outcome.passed ? `${outcome.output}\nthe run wrote no blob` : outcome.output) })
      }
    }

    const plannedUnits = planExecutionBatches(options.selected, {
      jobs: options.jobs,
      maxBatchSize: 1,
      durations: options.durations,
      targetOrder: order
    }).map((batch) => batch[0]!)

    const unitResults = await Effect.runPromise(
      Effect.forEach(
        plannedUnits,
        (unit) =>
          Effect.promise(async () => {
            const blob = blobOf(unit)
            // Each run reports into its own directory, so runs side by side never share one.
            const reports = NodePath.join(blobs, `${unit.key}.reports`)
            await NodeFs.rm(blob, { force: true })
            const file = posix(NodePath.relative(cwd, NodePath.join(options.root, unit.file)))
            const result = await row(
              unit.label,
              unit.key,
              vitest(Vitest.unitArguments(attrs, { file, blob, reports })),
              blob
            )
            await NodeFs.rm(reports, { recursive: true, force: true })
            return result
          }),
        { concurrency }
      )
    )
    results.push(...unitResults)
    results.sort((left, right) => order.get(left.label)! - order.get(right.label)!)

    // The target's own row: every unit's blob, merged, with thresholds judged.
    const present = new Set(await NodeFs.readdir(blobs))
    let missing = 0
    for (const unit of units.units) {
      if (!present.has(`${unit.key}.blob`)) missing += 1
    }
    if (results.some((result) => result.status === "failed")) coverage = "a unit failed"
    else if (missing > 0) coverage = `${missing} of ${units.units.length} units have no stored run for their inputs`
    else if (options.selected.length > 0) {
      results.push(
        await row(
          units.target,
          sha256Hex(JSON.stringify({ format: keyFormat, units: units.units.map((unit) => unit.key) })),
          vitest(Vitest.mergeArguments(attrs, blobs)),
          undefined
        )
      )
    }
  } else if (options.selected.length > 0) {
    const maxBatchSize = attrs.bail !== undefined
      ? 1
      : normalizePositiveInt(options.batchSize, defaultMaxBatchSize)
    const batches = planExecutionBatches(options.selected, {
      jobs: options.jobs,
      maxBatchSize,
      durations: options.durations,
      targetOrder: order
    })
    const reportDir = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "smthrs-unit-batch-"))
    let reportCounter = 0

    const recordUnitResult = (unit: Unit, passed: boolean, durationMs: number, error?: string): Result => {
      log(`${passed ? "ran" : "failed"} ${unit.label} ${durationMs}ms`)
      return {
        label: unit.label,
        status: passed ? "ran" : "failed",
        key: unit.key,
        durationMs,
        target: "Vitest",
        attempts: [{ passed, durationMs }],
        ...(passed ? {} : { error: tail(error ?? "") })
      }
    }

    const runBatch = async (batch: ReadonlyArray<Unit>): Promise<ReadonlyArray<Result>> => {
      const reportPath = NodePath.join(reportDir, `batch-${reportCounter++}.json`)
      const expected = await Promise.all(batch.map((unit) => expectedAliasesFor(options.root, unit)))
      const files = batch.map((unit) => posix(NodePath.relative(cwd, NodePath.join(options.root, unit.file))))
      const argv = vitest([
        ...Vitest.runArguments(attrs),
        ...files,
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${reportPath}`
      ])
      const before = performance.now()
      const outcome = await execute(argv)
      const wallMs = Math.round(performance.now() - before)
      const reportText = await NodeFs.readFile(reportPath, "utf8").catch(() => undefined)
      const fallbackError = outcome.output
      const verification = verifyVitestBatchReport(reportText, expected, {
        cwd,
        exitPassed: outcome.passed,
        fallbackError
      })

      if (batch.length === 1) {
        const unit = batch[0]!
        const verdict = verification.verdicts.get(unit)!
        if (verification.reportValid && !verification.globalFailure && verdict.status === "passed") {
          return [recordUnitResult(unit, true, verdict.durationMs > 0 ? verdict.durationMs : wallMs)]
        }
        const errorText = verdict.status === "failed"
          ? verdict.error
          : outcome.passed
          ? `${outcome.output}\n${
            verification.failureReason ??
              (verdict.status === "unaccounted" ? verdict.reason : "batch report verification failed")
          }`
          : outcome.output
        return [
          recordUnitResult(
            unit,
            false,
            verdict.status === "failed" && verdict.durationMs > 0 ? verdict.durationMs : wallMs,
            errorText
          )
        ]
      }

      if (verification.reportValid && !verification.globalFailure) {
        const settled: Array<Result> = []
        const unaccounted: Array<Unit> = []
        for (const unit of batch) {
          const verdict = verification.verdicts.get(unit)!
          if (verdict.status === "passed") {
            settled.push(recordUnitResult(unit, true, verdict.durationMs))
          } else if (verdict.status === "failed") {
            settled.push(recordUnitResult(unit, false, verdict.durationMs, verdict.error))
          } else {
            unaccounted.push(unit)
          }
        }
        if (unaccounted.length === 0) return settled
        if (outcome.passed || options.signal?.aborted) {
          for (const unit of unaccounted) {
            const verdict = verification.verdicts.get(unit)!
            const reason = verdict.status === "unaccounted" ? verdict.reason : "unit unaccounted in batch report"
            settled.push(recordUnitResult(unit, false, wallMs, `${outcome.output}\n${reason}`))
          }
          return settled
        }
        for (const unit of unaccounted) {
          settled.push(...await runBatch([unit]))
        }
        return settled
      }

      // Report missing, corrupt, or global failure across a multi-file batch.
      if (outcome.passed || options.signal?.aborted) {
        return batch.map((unit) => {
          const verdict = verification.verdicts.get(unit)!
          const detail = verdict.status === "failed"
            ? verdict.error
            : `${outcome.output}\n${
              verification.failureReason ??
                (verdict.status === "unaccounted" ? verdict.reason : "batch report verification failed")
            }`
          return recordUnitResult(unit, false, wallMs, detail)
        })
      }

      const settled: Array<Result> = []
      const retryIndividually: Array<Unit> = []
      for (const unit of batch) {
        const verdict = verification.verdicts.get(unit)!
        if (verdict.status === "failed") {
          // Never retry a unit that already failed in the batch.
          settled.push(
            recordUnitResult(unit, false, verdict.durationMs > 0 ? verdict.durationMs : wallMs, verdict.error)
          )
        } else {
          retryIndividually.push(unit)
        }
      }
      for (const unit of retryIndividually) {
        settled.push(...await runBatch([unit]))
      }
      return settled
    }

    try {
      const batchResults = await Effect.runPromise(
        Effect.forEach(
          batches,
          (batch) => Effect.promise(() => runBatch(batch)),
          { concurrency: Math.min(concurrency, batches.length) }
        )
      )
      for (const group of batchResults) results.push(...group)
    } finally {
      await NodeFs.rm(reportDir, { recursive: true, force: true })
    }
    results.sort((left, right) => order.get(left.label)! - order.get(right.label)!)
    coverage = results.some((result) => result.status === "failed")
      ? "a unit failed"
      : "coverage disabled on target"
  }

  const count = (status: Result["status"]) => results.filter((result) => result.status === status).length
  return {
    ok: count("failed") === 0,
    counts: { hit: 0, ran: count("ran"), failed: count("failed"), skipped: 0 },
    results,
    verb: "units",
    pattern: units.target,
    jobs: options.jobs,
    durationMs: Math.round(performance.now() - started),
    units: units.units.length,
    ...(coverage === undefined ? {} : { coverage })
  }
}

/**
 * What `smithers-build units --list` prints: every unit of the target, with
 * whether the change selects it and why.
 *
 * @category models
 * @since 1.0.0
 */
export interface Listing {
  readonly target: string
  /** The changed files the selection was made from; empty with `--all`. */
  readonly files: ReadonlyArray<string>
  /** How many files every unit shares. */
  readonly shared: number
  readonly selected: number
  readonly units: ReadonlyArray<{
    readonly label: string
    readonly file: string
    readonly key: string
    readonly complete: boolean
    /** How many files the test file reaches, itself included. */
    readonly reached: number
    readonly selected: boolean
    readonly reasons: ReadonlyArray<Reason | { readonly kind: "all" }>
    readonly closure?: Closure
  }>
}

/**
 * Options of {@link command}, as `smithers-build units` reads them.
 *
 * @category models
 * @since 1.0.0
 */
export interface CommandOptions {
  readonly index: PackageIndex
  readonly label: string
  readonly cacheDirectory: string
  readonly base: string
  readonly head?: string | undefined
  readonly files?: ReadonlyArray<string> | undefined
  readonly all: boolean
  readonly list: boolean
  readonly closures: boolean
  readonly jobs?: number | undefined
  readonly batchSize?: number | undefined
  readonly resultsFile?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
  readonly log?: ((line: string) => void) | undefined
  readonly spawn?: typeof ContainedProcess.run | undefined
  readonly compiler?: boolean | undefined
  readonly evidence?: ModuleEvidence.ModuleEvidence | undefined
  readonly tsconfig?: string | undefined
}

/**
 * `smithers-build units <label>`: lists or runs the units of one target that
 * a change reaches.
 *
 * The change is the same one `affected` reads: `--files`, or the Git
 * comparison of `--base` with `--head` or the working tree. `--all` selects
 * every unit. `--list` returns the {@link Listing}; otherwise the selected
 * units run and the {@link RunRecord} is returned and, with `--results-file`,
 * written there.
 *
 * @category commands
 * @since 1.0.0
 */
export const command = async (options: CommandOptions): Promise<Listing | RunRecord> => {
  const { index } = options
  const cache = await openCache({ workspaceRoot: index.root, cacheDirectory: options.cacheDirectory })
  let units: Units
  try {
    units = await discover({
      index,
      target: options.label,
      cacheDirectory: options.cacheDirectory,
      cache,
      compiler: options.compiler,
      evidence: options.evidence,
      tsconfig: options.tsconfig
    })
  } finally {
    await cache.close()
  }
  const files = options.all ? [] : await Affected.changedPaths(index.root, {
    base: options.base,
    head: options.head,
    files: options.files,
    signal: options.signal,
    environment: options.environment
  })
  const reasons = new Map<Unit, ReadonlyArray<Reason | { readonly kind: "all" }>>(
    options.all
      ? units.units.map((unit) => [unit, [{ kind: "all" }]])
      : select(units, changeOf(index, units, files, { cacheDirectory: options.cacheDirectory })).map((
        selected
      ) => [selected.unit, selected.reasons])
  )
  if (options.list) {
    return {
      target: units.target,
      files,
      shared: units.shared.length,
      selected: reasons.size,
      units: units.units.map((unit) => ({
        label: unit.label,
        file: unit.file,
        key: unit.key,
        complete: complete(unit),
        reached: unit.reached.length,
        selected: reasons.has(unit),
        reasons: reasons.get(unit) ?? [],
        ...(options.closures ? { closure: closure(units, unit) } : {})
      }))
    }
  }
  const record = await run({
    root: index.root,
    units,
    selected: units.units.filter((unit) => reasons.has(unit)),
    cacheDirectory: options.cacheDirectory,
    jobs: options.jobs ?? Math.min(4, NodeOs.availableParallelism()),
    batchSize: options.batchSize,
    signal: options.signal,
    log: options.log,
    spawn: options.spawn
  })
  if (options.resultsFile !== undefined) {
    const path = NodePath.resolve(index.root, options.resultsFile)
    await NodeFs.mkdir(NodePath.dirname(path), { recursive: true })
    await NodeFs.writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
  }
  return record
}
