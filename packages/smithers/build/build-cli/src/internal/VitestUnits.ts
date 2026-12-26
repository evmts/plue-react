/**
 * Plans fine-grained per-file cached Vitest unit nodes and their exact merge
 * (or suite) root inside `PackagePlanner`.
 *
 * Reuses the existing {@link Resolver} and {@link TestUnitGraph} dependency
 * closure machinery while failing closed on any unresolved specifier, dynamic
 * import, open runtime path probe (`import.meta.dirname`, `__dirname`,
 * `process.cwd()`, unclosed `import.meta.url`), or unclosed Vitest config.
 *
 * @since 1.0.0
 */

import * as Input from "@smthrs/targets/Input"
import type * as SafeFs from "@smthrs/targets/SafeFs"
import * as Target from "@smthrs/targets/Target"
import type * as Vitest from "@smthrs/targets/Vitest"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import type { CacheStore } from "../Cache.ts"
import * as Planner from "../Planner.ts"
import * as Resolver from "../Resolver.ts"
import type * as Workspace from "../Workspace.ts"
import * as CoreRuleSelection from "./CoreRuleSelection.ts"
import type { PackageNode } from "./PackageOptions.ts"
import type * as RuleContract from "./RuleContract.ts"
import * as RulePolicy from "./RulePolicy.ts"
import { compileWalkedGraph, labelForFile, reachFrom, universeOfEntries } from "./TestUnitGraph.ts"
import { byCodeUnit, posix } from "./Text.ts"
import { classifyOpenProbeFiles } from "./VitestOpenProbes.ts"
import {
  blobBaseDirectory,
  registerSynthetic,
  syntheticMetaOf,
  type SyntheticVitestMeta,
  unitBlobPath,
  VitestMerge,
  VitestUnitCoverage,
  VitestUnitPlain,
  VitestUnitSuite
} from "./VitestUnitTargets.ts"

/**
 * Node fields shared with `PackagePlanner`'s `PlannedKindNode`.
 *
 * @category models
 * @since 1.0.0
 */
export type PlannedVitestNode = PackageNode & { readonly planningKind: Target.Kind | undefined }

/**
 * Host context hooks passed from `PackagePlanner` when expanding a `Vitest`
 * target with `units: "file"`.
 *
 * @category models
 * @since 1.0.0
 */
export interface ExpansionContext {
  readonly root: string
  readonly cacheDirectory: string
  readonly packageFormat: number
  readonly signal: AbortSignal | undefined
  readonly io: SafeFs.Io | undefined
  readonly digests: SafeFs.DigestIndex
  readonly walks: Input.WalkCache
  readonly nodes: Map<string, PackageNode>
  readonly store: () => Promise<CacheStore | undefined>
  /** When replanning a merge/suite root, already-settled unit nodes keep their run keys. */
  readonly settledUnits?: ReadonlyMap<string, PackageNode> | undefined
}

const frozenFileExpanded = (
  paths: ReadonlyArray<string>,
  rows: ReadonlyMap<string, Input.FileDigest>
): ReadonlyArray<Workspace.ExpandedInput> =>
  paths.map((path) => {
    const frozenRow = Object.freeze({ ...rows.get(path)! })
    const files = Object.freeze([frozenRow])
    return {
      declaration: Input.file(`//${path}`),
      files,
      digest: Input.digestText(JSON.stringify(files))
    }
  })

const sharedVitestAttrs = (attrs: Vitest.Attrs) => ({
  ...(attrs.packageManager === undefined ? {} : { packageManager: attrs.packageManager }),
  ...(attrs.runtime === undefined ? {} : { runtime: attrs.runtime }),
  config: attrs.config,
  environment: attrs.environment,
  passWithNoTests: attrs.passWithNoTests,
  coverage: attrs.coverage,
  ...(attrs.bail === undefined ? {} : { bail: attrs.bail }),
  cwd: attrs.cwd,
  ...(attrs.env === undefined ? {} : { env: attrs.env }),
  ...(attrs.hosts === undefined ? {} : { hosts: attrs.hosts }),
  timeoutMs: attrs.timeoutMs
})

const anchoredInputs = (
  base: string,
  declarations: ReadonlyArray<Input.Declared>,
  strict: boolean
): ReadonlyArray<{ readonly base: string; readonly source: Input.File | Input.Glob }> | undefined => {
  const out: Array<{ readonly base: string; readonly source: Input.File | Input.Glob }> = []
  for (const source of declarations) {
    if (source._tag === "File" || source._tag === "Glob") {
      out.push({ base, source })
      continue
    }
    if (strict) return undefined
  }
  return out
}

const depRowsOf = (parentNode: PackageNode): ReadonlyArray<{ readonly label: string; readonly key: string }> => {
  const inputs = parentNode.keyMaterial.inputs as Readonly<Record<string, unknown>>
  // The execution graph can omit service and gate rows that are still
  // required in the cache key. Inherit the complete runtime identity.
  return inputs["dependencies"] as ReadonlyArray<{ readonly label: string; readonly key: string }>
}

/**
 * Expands an eligible `Vitest({ units: "file" })` parent node into per-file
 * cached unit nodes plus a root merge node (when `coverage: true`) or `Suite`
 * node (when `coverage: false`) at the original root label.
 *
 * Returns `parentNode` unchanged whenever expansion is ineligible or cannot be
 * proven sound (monolithic fallback).
 *
 * @category planning
 * @since 1.0.0
 */
export const expandVitestNode = async (
  context: ExpansionContext,
  parentNode: PlannedVitestNode
): Promise<PlannedVitestNode> => {
  const attrs = parentNode.attrs as Vitest.Attrs
  // The portable report wrappers need an executable, not a Windows
  // package-manager command shim. Preserve native Vitest dispatch there.
  if (
    process.platform === "win32" || parentNode.refusal !== undefined || attrs.units !== "file" || !parentNode.cacheable
  ) {
    return parentNode
  }

  const packageBase = NodePath.join(context.root, parentNode.packagePath)
  const testAnchors = anchoredInputs(packageBase, attrs.tests, true)
  if (testAnchors === undefined) return parentNode
  const sourceAnchors = anchoredInputs(packageBase, attrs.sources, false)!

  let tests: ReadonlyArray<string>
  let sources: ReadonlyArray<string>
  try {
    ;[tests, sources] = await Promise.all([
      Resolver.expandAnchoredSources({
        workspaceRoot: context.root,
        cacheDirectory: context.cacheDirectory,
        sources: testAnchors,
        requireFiles: true
      }),
      Resolver.expandAnchoredSources({
        workspaceRoot: context.root,
        cacheDirectory: context.cacheDirectory,
        sources: sourceAnchors,
        requireFiles: false
      })
    ])
  } catch {
    return parentNode
  }

  // Zero or one test file gains nothing from splitting and preserves empty-suite
  // semantics (`passWithNoTests`) identically on the monolithic node.
  if (tests.length <= 1) return parentNode

  const configPath = attrs.config === null ? undefined : Input.resolvePath(parentNode.packagePath, attrs.config.path)
  const declaredPaths = new Set<string>([...sources, ...tests])
  if (configPath !== undefined) declaredPaths.add(configPath)

  const tsconfigRel = posix(NodePath.join(parentNode.packagePath, "tsconfig.json"))
  const hasTsconfig = await Fs.access(NodePath.join(context.root, ...tsconfigRel.split("/"))).then(
    () => true,
    () => false
  )

  const walked = new Map<string, Resolver.FileRow>()
  try {
    const resolverConfig = await Resolver.loadResolverConfig({
      workspaceRoot: context.root,
      tsconfig: hasTsconfig ? tsconfigRel : undefined
    })
    await Resolver.computeClosure({
      config: resolverConfig,
      entries: configPath === undefined ? tests : [...tests, configPath],
      cache: await context.store(),
      references: true,
      // Generated bundles can exceed the module parse limit. Only the
      // consumers of such URL references need to retain the full input set.
      followReference: (path) => !path.split("/").includes("dist"),
      rows: walked,
      io: context.io
    })
  } catch {
    return parentNode
  }

  const graph = compileWalkedGraph(walked)
  const explicit = new Set(
    parentNode.declaredInputs.flatMap((entry) =>
      entry.declaration._tag === "File" ? entry.files.map((file) => file.path) : []
    )
  )
  const openProbeFiles = await classifyOpenProbeFiles(walked.keys(), {
    readText: (path) => Fs.readFile(NodePath.join(context.root, ...path.split("/")), "utf8"),
    sharedSetup: (path) => explicit.has(posix(NodePath.join(parentNode.packagePath, path)))
  })
  const configured = configPath === undefined ? undefined : reachFrom(graph, configPath)
  const configuredHasOpenProbe = configured !== undefined &&
    configured.files.some((file) => openProbeFiles.has(file.path))

  // Fail closed to the monolithic target when the Vitest config closure itself
  // cannot be proven closed: otherwise every unit would have to carry the full
  // declared tree anyway, multiplying runner startup with zero reuse benefit.
  if (
    configured !== undefined &&
    (configured.unresolved.length > 0 || configured.dynamic.length > 0 || configuredHasOpenProbe)
  ) {
    return parentNode
  }

  const universe = universeOfEntries(graph, tests)
  const sharedPathSet = new Set<string>((configured?.files ?? []).map((file) => file.path))
  for (const path of declaredPaths) {
    if (!universe.filePaths.has(path)) sharedPathSet.add(path)
  }

  // Reuse already-digested rows from parentNode.declaredInputs; digest only any
  // reached paths not yet present (such as transitive workspace files outside globs).
  // Non-file/glob source inputs (Link, NodeModules, GitDiff, PnpmWorkspace) are
  // carried verbatim on every unit so none can be dropped.
  const rowByPath = new Map<string, Input.FileDigest>()
  const extraSharedExpanded: Array<Workspace.ExpandedInput> = []
  for (const expanded of parentNode.declaredInputs) {
    if (expanded.declaration._tag !== "File" && expanded.declaration._tag !== "Glob") {
      extraSharedExpanded.push(expanded)
    }
    if (expanded.declaration._tag === "GitDiff") continue
    // Explicit support files (global setup, teardown, etc.) are shared even
    // when an individual test also imports one of them directly.
    if (expanded.declaration._tag === "File") {
      for (const file of expanded.files) sharedPathSet.add(file.path)
    }
    for (const file of expanded.files) rowByPath.set(file.path, file)
  }
  const missingToDigest = new Set<string>()
  for (const path of [...sharedPathSet, ...universe.filePaths]) {
    if (!rowByPath.has(path)) missingToDigest.add(path)
  }
  if (missingToDigest.size > 0) {
    const digested = await Input.digestFiles(context.root, [...missingToDigest].sort(byCodeUnit), {
      signal: context.signal,
      io: context.io,
      digests: context.digests
    })
    for (const row of digested) rowByPath.set(row.path, row)
  }

  const parentInputs = parentNode.keyMaterial.inputs as Readonly<Record<string, unknown>>
  const parentDepRows = depRowsOf(parentNode)
  const configInputDigests = new Map<Input.Declared, string>()
  if (attrs.config !== null) {
    for (const expanded of parentNode.declaredInputs) {
      if (expanded.declaration._tag === "File" && expanded.declaration.path === attrs.config.path) {
        configInputDigests.set(attrs.config, expanded.digest)
        break
      }
    }
  }

  const coverage = attrs.coverage
  const blobBase = coverage ? blobBaseDirectory(context.root, context.cacheDirectory) : undefined
  const sharedParent: RuleContract.SharedFields & { readonly planningKind: Target.Kind | undefined } = parentNode
  const vitestSelection: RuleContract.Selection = CoreRuleSelection.select("Vitest", undefined)!
  const sharedAttrs = sharedVitestAttrs(attrs)
  const unitLabels: Array<string> = []
  const unitNodes: Array<PackageNode> = []
  const blobPaths: Array<string> = []

  // Files with open probes all depend on exactly the same inputs. Running
  // them one at a time would pay for many Vitest starts on every change.
  const closures = tests.map((file) => {
    const reached = reachFrom(graph, file)
    const complete = reached.unresolved.length === 0 && reached.dynamic.length === 0 &&
      !reached.files.some((item) => openProbeFiles.has(item.path))
    return { file, reached, complete }
  })
  const broad = coverage ? closures.filter((item) => !item.complete).map((item) => item.file) : []
  // A failed confined run discards the entire report. Bound the retry without
  // narrowing any file's inputs. A 66-file replay group took 18 minutes in CI.
  const maxGroupSize = 8
  if (broad.length === tests.length && broad.length <= maxGroupSize) return parentNode
  const siblings = new Map<string, ReadonlyArray<string>>()
  const batches: Array<ReadonlyArray<string>> = []
  for (let start = 0; start < broad.length; start += maxGroupSize) {
    const batch = broad.slice(start, start + maxGroupSize)
    batches.push(batch)
    siblings.set(batch[0]!, batch.slice(1))
  }
  // Each batch has its own command. Only the merge sees every report path.
  // Check each list before registering any synthetic targets.
  if (coverage) {
    const reports = closures.filter(({ file, complete }) => complete || siblings.has(file)).map(({ file }) =>
      Input.rootRelative(attrs.cwd, `//${unitBlobPath(blobBase!, parentNode.label, file)}`)
    )
    if ([...batches, reports].some((list) => Buffer.byteLength(JSON.stringify(list)) > 16_384)) return parentNode
  }
  for (const { file: unitFile, reached, complete: unitComplete } of closures) {
    const additionalFiles = unitComplete || !coverage ? [] : siblings.get(unitFile)
    if (additionalFiles === undefined) continue
    const unitLabel = labelForFile(parentNode.label, parentNode.packagePath, unitFile)
    unitLabels.push(unitLabel)
    const blobPath = blobBase === undefined ? undefined : unitBlobPath(blobBase, parentNode.label, unitFile)
    if (blobPath !== undefined) blobPaths.push(blobPath)

    const settled = context.settledUnits?.get(unitLabel)
    if (settled !== undefined) {
      context.nodes.set(unitLabel, settled)
      unitNodes.push(settled)
      continue
    }

    // Complete units receive only their static closure plus shared/unreached
    // inputs. Any unit with unresolved/dynamic imports or open runtime path
    // probes fails closed to the parent target's full declared input set.
    let unitDeclaredInputs: ReadonlyArray<Workspace.ExpandedInput>
    if (unitComplete) {
      const unitPaths = new Set<string>(sharedPathSet)
      for (const file of reached.files) unitPaths.add(file.path)
      unitDeclaredInputs = [
        ...frozenFileExpanded([...unitPaths].sort(byCodeUnit), rowByPath),
        ...extraSharedExpanded
      ]
    } else {
      unitDeclaredInputs = parentNode.declaredInputs
    }

    const unitDeclaration = registerSynthetic(
      coverage
        ? VitestUnitCoverage({ ...sharedAttrs, unitFile, additionalFiles, blobPath: blobPath! })
        : VitestUnitPlain({ ...sharedAttrs, unitFile }),
      {
        kind: "unit",
        parentTarget: parentNode.declaration,
        parentLabel: parentNode.label,
        unitLabel,
        unitFile
      }
    )
    const unitMetadata = Target.metadata(unitDeclaration)
    const unitOutFiles = blobPath === undefined ? [] : [blobPath]
    const unitKeyMaterial: Planner.KeyMaterial = {
      body: {
        flow: unitDeclaration._tag,
        target: "Vitest",
        schemas: unitMetadata.schemaIdentity,
        mode: parentNode.mode,
        cwd: parentNode.cwd,
        outputs: unitOutFiles.length === 0 ? null : { dirs: [], files: [...unitOutFiles] },
        executionFormat: Planner.EXECUTION_FORMAT,
        packageFormat: context.packageFormat,
        vitestUnit: {
          kind: coverage ? "coverage-unit" : "plain-unit",
          parent: parentNode.label,
          unitFile,
          // Vitest v8 serializes absolute paths. Never mix restored coverage
          // from another checkout with fresh coverage from this checkout.
          coverageRoot: coverage ? Input.digestText(context.root) : null,
          additionalFiles,
          complete: unitComplete
        }
      },
      inputs: {
        ambient: parentInputs["ambient"],
        attrs: Planner.attrsValue(unitMetadata.attrs, new Map(), configInputDigests),
        declared: unitDeclaredInputs,
        dependencies: parentDepRows,
        toolchain: parentInputs["toolchain"],
        execution: parentInputs["execution"],
        overlays: parentInputs["overlays"],
        submodules: null,
        writeSetState: null,
        repository: null
      },
      layers: [],
      capabilities: RulePolicy.capabilities("Vitest", parentNode.mode, parentNode.sandbox, coverage)
    }
    const unitNode: PlannedVitestNode = {
      ...sharedParent,
      label: unitLabel,
      target: "Vitest",
      attrs: unitMetadata.attrs,
      declaration: unitDeclaration,
      dependencies: parentNode.dependencies,
      declaredInputs: unitDeclaredInputs,
      declaredOutputs: unitMetadata.outputs,
      cacheLookup: "not-wired",
      wouldRun: true,
      keyMaterial: unitKeyMaterial,
      keyPreview: Planner.keyOf(unitKeyMaterial),
      keyTemplate: undefined,
      outDirs: [],
      outFiles: unitOutFiles,
      members: [],
      ...vitestSelection
    }
    context.nodes.set(unitLabel, unitNode)
    unitNodes.push(unitNode)
  }

  if (!coverage) {
    const suiteDeclaration = registerSynthetic(
      VitestUnitSuite(attrs.hosts === undefined ? {} : { hosts: attrs.hosts }),
      {
        kind: "suite",
        parentTarget: parentNode.declaration,
        parentLabel: parentNode.label
      }
    )
    const suiteMetadata = Target.metadata(suiteDeclaration)
    const suiteDepRows = unitNodes.map((unit) => ({ label: unit.label, key: unit.keyPreview }))
    const suiteKeyMaterial: Planner.KeyMaterial = {
      body: {
        flow: suiteDeclaration._tag,
        target: "Suite",
        schemas: suiteMetadata.schemaIdentity,
        mode: parentNode.mode,
        cwd: parentNode.cwd,
        outputs: null,
        executionFormat: Planner.EXECUTION_FORMAT,
        packageFormat: context.packageFormat,
        vitestUnit: {
          kind: "suite",
          parent: parentNode.label,
          units: unitLabels
        }
      },
      inputs: {
        ambient: parentInputs["ambient"],
        attrs: Planner.attrsValue(suiteMetadata.attrs, new Map(), new Map()),
        declared: [],
        dependencies: suiteDepRows,
        toolchain: [],
        execution: null,
        overlays: [],
        submodules: null,
        writeSetState: null,
        repository: null
      },
      layers: [],
      capabilities: RulePolicy.capabilities("Suite", parentNode.mode, parentNode.sandbox, false)
    }
    const suiteSelection: Extract<RuleContract.Selection, { readonly family: "value" }> = {
      family: "value",
      rule: "Suite",
      lane: undefined
    }
    const { evidence: _evidence, uncachedBecause: _uncachedBecause, ...suiteBase } = sharedParent
    const suiteNode: PlannedVitestNode = {
      ...suiteBase,
      label: parentNode.label,
      target: "Suite",
      attrs: suiteMetadata.attrs,
      declaration: suiteDeclaration,
      dependencies: unitLabels,
      declaredInputs: [],
      declaredOutputs: undefined,
      cacheable: false,
      cacheLookup: "not-wired",
      wouldRun: true,
      keyMaterial: suiteKeyMaterial,
      keyPreview: Planner.keyOf(suiteKeyMaterial),
      keyTemplate: undefined,
      outDirs: [],
      outFiles: [],
      members: unitLabels,
      ...suiteSelection
    }
    context.nodes.set(parentNode.label, suiteNode)
    return suiteNode
  }

  const mergeDeclaration = registerSynthetic(
    VitestMerge({ ...sharedAttrs, blobPaths }),
    {
      kind: "merge",
      parentTarget: parentNode.declaration,
      parentLabel: parentNode.label
    }
  )
  const mergeMetadata = Target.metadata(mergeDeclaration)
  const mergeDeps = [...new Set([...unitLabels, ...parentNode.dependencies])]
  const mergeDepRows = [
    ...unitNodes.map((unit) => ({ label: unit.label, key: unit.keyPreview })),
    ...parentDepRows
  ]
  const mergeKeyMaterial: Planner.KeyMaterial = {
    body: {
      flow: mergeDeclaration._tag,
      target: "Vitest",
      schemas: mergeMetadata.schemaIdentity,
      mode: parentNode.mode,
      cwd: parentNode.cwd,
      outputs: null,
      executionFormat: Planner.EXECUTION_FORMAT,
      packageFormat: context.packageFormat,
      vitestUnit: {
        kind: "merge",
        parent: parentNode.label,
        units: unitLabels
      }
    },
    inputs: {
      ambient: parentInputs["ambient"],
      attrs: Planner.attrsValue(mergeMetadata.attrs, new Map(), configInputDigests),
      declared: parentNode.declaredInputs,
      dependencies: mergeDepRows,
      toolchain: parentInputs["toolchain"],
      execution: parentInputs["execution"],
      overlays: parentInputs["overlays"],
      submodules: null,
      writeSetState: null,
      repository: null
    },
    layers: [],
    capabilities: RulePolicy.capabilities("Vitest", parentNode.mode, parentNode.sandbox, false)
  }
  const mergeNode: PlannedVitestNode = {
    ...sharedParent,
    label: parentNode.label,
    target: "Vitest",
    attrs: mergeMetadata.attrs,
    declaration: mergeDeclaration,
    dependencies: mergeDeps,
    declaredInputs: parentNode.declaredInputs,
    declaredOutputs: undefined,
    cacheLookup: "not-wired",
    wouldRun: true,
    keyMaterial: mergeKeyMaterial,
    keyPreview: Planner.keyOf(mergeKeyMaterial),
    keyTemplate: undefined,
    outDirs: [],
    outFiles: [],
    members: [],
    ...vitestSelection
  }
  context.nodes.set(parentNode.label, mergeNode)
  return mergeNode
}

/**
 * Returns synthetic Vitest planning metadata if `target` is a synthetic unit,
 * merge, or suite declaration produced by {@link expandVitestNode}.
 *
 * @category internal
 * @since 1.0.0
 */
export const syntheticMeta = (target: Target.AnyTarget): SyntheticVitestMeta | undefined => syntheticMetaOf(target)
