/**
 * Versioned dependency facts from TypeScript's compiler and Vite's module
 * graph, kept strictly separate from heuristic predictions.
 *
 * Every fact carried by {@link ModuleEvidence} is additive: it can add
 * workspace file edges, package edges, globs, compiler diagnostics, virtual
 * module invalidations, or verified closed specifier resolutions, and it never
 * prunes a static edge merely because a file or edge was absent from a trace.
 *
 * Heuristic rankings live under {@link SelectionPrediction} and can only order
 * already-required checks; they are structurally excluded from skipping checks.
 *
 * @since 1.0.0
 * @private
 */

import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as NodeFs from "node:fs"
import { createRequire, findPackageJSON, isBuiltin } from "node:module"
import * as NodePath from "node:path"
import { version as typescriptVersion } from "typescript-7"
import * as ts from "typescript-7/unstable/ast"
import { API, type APIOptions, DiagnosticCategory, SymbolFlags } from "typescript-7/unstable/sync"
import { jsExtensionSiblings } from "./js-extension-siblings.js"
import * as Path from "./Path.ts"
import { byCodeUnit, posix, sha256Hex } from "./Text.ts"

/**
 * Schema version embedded in every serialized {@link ModuleEvidence} record and
 * every cache key derived from it. Bump when the fact shape or semantics change.
 *
 * @since 1.0.0
 * @private
 */
export const schemaVersion = "smthrs-module-evidence/1"

/**
 * Version tag for TypeScript compiler-backed evidence collection.
 *
 * @since 1.0.0
 * @private
 */
export const typescriptAdapterVersion = "smthrs-ts-compiler-evidence/1"

/**
 * Version tag for the additive Vite module graph evidence adapter.
 *
 * @since 1.0.0
 * @private
 */
export const viteAdapterVersion = "smthrs-vite-module-graph-evidence/1"

/**
 * Provenance of one evidence collection pass.
 *
 * @since 1.0.0
 * @private
 */
export type EvidenceSource =
  | {
    readonly kind: "typescript-compiler"
    readonly adapterVersion: string
    readonly compilerVersion: string
    readonly configDigest: string
    readonly tsconfig?: string | undefined
  }
  | {
    readonly kind: "vite-module-graph"
    readonly adapterVersion: string
    readonly root: string
    readonly viteVersion?: string | undefined
    readonly configDigest?: string | undefined
  }

/**
 * What mechanism established a positive dependency edge.
 *
 * @since 1.0.0
 * @private
 */
export type EvidenceEdgeKind =
  | "compiler-module"
  | "compiler-augmentation"
  | "compiler-symbol"
  | "compiler-global"
  | "compiler-triple-slash"
  | "compiler-jsdoc"
  | "vite-transform"
  | "vite-alias"
  | "vite-plugin"
  | "vite-glob"

/**
 * One verified additive dependency edge from a workspace file.
 *
 * @since 1.0.0
 * @private
 */
export interface EvidenceEdge {
  readonly from: string
  readonly to: string
  readonly status: "resolved-file" | "package" | "builtin"
  readonly kind: EvidenceEdgeKind
  readonly specifier?: string | undefined
  readonly verifiedClosed: boolean
}

/**
 * One specifier resolution proved by a compiler or bundler.
 *
 * A syntax-unresolved specifier may only be discharged when `verifiedClosed` is
 * true, every target file is confined inside the workspace, and no unproven
 * virtual module invalidation applies to the same `(from, specifier)` pair.
 *
 * @since 1.0.0
 * @private
 */
export interface ResolvedSpecifierFact {
  readonly from: string
  readonly specifier: string
  readonly status: "resolved-file" | "package" | "builtin"
  readonly targets: ReadonlyArray<string>
  readonly packageName?: string | undefined
  readonly verifiedClosed: boolean
  readonly source: "typescript-compiler" | "vite-module-graph"
  readonly typeOnly?: boolean | undefined
}

/**
 * A virtual or synthetic module observed in a bundler transform graph.
 *
 * By default `verifiedClosed` is `false` so units reaching an arbitrary plugin
 * `load()` hook fail closed while still recording any workspace backing files
 * observed behind the virtual module.
 *
 * @since 1.0.0
 * @private
 */
export interface VirtualModuleFact {
  readonly from: string
  readonly id: string
  readonly specifier?: string | undefined
  readonly backingFiles: ReadonlyArray<string>
  readonly verifiedClosed: boolean
  readonly reason?: string | undefined
}

/**
 * A dynamic or escaping input whose closed dependency set could not be proved.
 *
 * @since 1.0.0
 * @private
 */
export interface UnprovenDynamicFact {
  readonly from: string
  readonly specifier: string
  readonly reason: string
  readonly source: "typescript-compiler" | "vite-module-graph"
}

/**
 * One compiler diagnostic observed during TypeScript project analysis.
 *
 * @since 1.0.0
 * @private
 */
export interface DiagnosticFact {
  readonly file: string | null
  readonly code: number
  readonly category: "error" | "warning" | "suggestion" | "message"
  readonly message: string
  readonly resolutionRelated: boolean
}

/**
 * One static `import.meta.glob` dependency set expanded against the workspace.
 *
 * @since 1.0.0
 * @private
 */
export interface GlobFact {
  readonly from: string
  readonly patterns: ReadonlyArray<string>
  readonly excludes: ReadonlyArray<string>
  readonly matchedFiles: ReadonlyArray<string>
}

/**
 * One normalized string-prefix Vite alias rule anchored inside the workspace.
 *
 * @since 1.0.0
 * @private
 */
export interface NormalizedViteAlias {
  readonly find: string
  readonly replacement: string
}

/**
 * Canonical, versioned, content-digested dependency facts.
 *
 * @since 1.0.0
 * @private
 */
export interface ModuleEvidence {
  readonly schemaVersion: typeof schemaVersion
  readonly sources: ReadonlyArray<EvidenceSource>
  readonly edges: ReadonlyArray<EvidenceEdge>
  readonly resolvedSpecifiers: ReadonlyArray<ResolvedSpecifierFact>
  readonly virtualModules: ReadonlyArray<VirtualModuleFact>
  readonly unprovenDynamic: ReadonlyArray<UnprovenDynamicFact>
  readonly diagnostics: ReadonlyArray<DiagnosticFact>
  readonly globs: ReadonlyArray<GlobFact>
  readonly viteAliases: ReadonlyArray<NormalizedViteAlias>
  readonly digest: string
}

/**
 * Advisory selection ranking metadata, structurally separate from sound facts.
 *
 * Predictions may prioritize the execution order of already-selected checks,
 * never suppress or skip a required check.
 *
 * @since 1.0.0
 * @private
 */
export interface SelectionPrediction {
  readonly kind: "prediction"
  readonly model: string
  readonly scores: ReadonlyArray<{
    readonly label: string
    readonly score: number
    readonly reason?: string | undefined
  }>
}

/**
 * Structural subset of a Vite / Vitest `ModuleNode` consumed by the adapter.
 *
 * @since 1.0.0
 * @private
 */
export interface ViteModuleNodeLike {
  readonly id?: string | null | undefined
  readonly file?: string | null | undefined
  readonly url?: string | undefined
  readonly importedModules?: Iterable<ViteModuleNodeLike> | undefined
  readonly ssrImportedModules?: Iterable<ViteModuleNodeLike> | undefined
  readonly transformResult?:
    | {
      readonly deps?: ReadonlyArray<string> | undefined
      readonly dynamicDeps?: ReadonlyArray<string> | undefined
    }
    | null
    | undefined
  readonly ssrTransformResult?:
    | {
      readonly deps?: ReadonlyArray<string> | undefined
      readonly dynamicDeps?: ReadonlyArray<string> | undefined
    }
    | null
    | undefined
}

/**
 * Structural subset of a Vite `ModuleGraph` or `EnvironmentModuleGraph`.
 *
 * @since 1.0.0
 * @private
 */
export interface ViteModuleGraphLike {
  readonly idToModuleMap: ReadonlyMap<string, ViteModuleNodeLike>
  readonly urlToModuleMap?: ReadonlyMap<string, ViteModuleNodeLike> | undefined
}

/**
 * Structural subset of a Vite alias entry from `config.resolve.alias`.
 *
 * @since 1.0.0
 * @private
 */
export interface ViteAliasLike {
  readonly find: string | RegExp
  readonly replacement: string
}

/**
 * Structural subset of a Vite / Vitest dev server exposing module graphs.
 *
 * @since 1.0.0
 * @private
 */
export interface ViteServerLike {
  readonly config?: {
    readonly root?: string | undefined
    readonly resolve?: {
      readonly alias?: ReadonlyArray<ViteAliasLike> | undefined
    } | undefined
  } | undefined
  readonly moduleGraph?: ViteModuleGraphLike | undefined
  readonly environments?:
    | Readonly<Record<string, { readonly moduleGraph?: ViteModuleGraphLike | undefined }>>
    | undefined
}

/**
 * Explicit closed backing proof for one virtual module id.
 *
 * @since 1.0.0
 * @private
 */
export interface VerifiedVirtualModule {
  readonly backingFiles: ReadonlyArray<string>
  readonly verifiedClosed: boolean
  readonly specifier?: string | undefined
  readonly reason?: string | undefined
}

/**
 * Options for extracting additive evidence from a Vite server or module graph.
 *
 * @since 1.0.0
 * @private
 */
export interface ViteEvidenceOptions {
  readonly workspaceRoot: string
  readonly viteRoot?: string | undefined
  readonly viteVersion?: string | undefined
  readonly configDigest?: string | undefined
  readonly aliases?: ReadonlyArray<ViteAliasLike> | undefined
  readonly resolvedImports?:
    | ReadonlyArray<{
      readonly from: string
      readonly specifier: string
      readonly resolvedId: string
    }>
    | undefined
  readonly verifiedVirtualModules?: ReadonlyMap<string, VerifiedVirtualModule> | undefined
  readonly watchFiles?:
    | ReadonlyArray<{
      readonly from: string
      readonly file: string
    }>
    | undefined
}

/**
 * Options for collecting TypeScript compiler-backed dependency facts.
 *
 * @since 1.0.0
 * @private
 */
export interface TypeScriptEvidenceOptions {
  readonly workspaceRoot: string
  readonly entries: ReadonlyArray<string>
  readonly tsconfig?: string | undefined
  readonly configDigest: string
  readonly focusFiles?: ReadonlyArray<string> | undefined
  readonly observe?: ((file: string, kind: "probe" | "read" | "list") => void) | undefined
  readonly openApi?: ((options: APIOptions) => API) | undefined
}

const EvidenceSourceSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("typescript-compiler"),
    adapterVersion: Schema.String,
    compilerVersion: Schema.String,
    configDigest: Schema.String,
    tsconfig: Schema.optional(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal("vite-module-graph"),
    adapterVersion: Schema.String,
    root: Schema.String,
    viteVersion: Schema.optional(Schema.String),
    configDigest: Schema.optional(Schema.String)
  })
])

const EvidenceEdgeKindSchema = Schema.Literals([
  "compiler-module",
  "compiler-augmentation",
  "compiler-symbol",
  "compiler-global",
  "compiler-triple-slash",
  "compiler-jsdoc",
  "vite-transform",
  "vite-alias",
  "vite-plugin",
  "vite-glob"
])

const EvidenceEdgeSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  status: Schema.Literals(["resolved-file", "package", "builtin"]),
  kind: EvidenceEdgeKindSchema,
  specifier: Schema.optional(Schema.String),
  verifiedClosed: Schema.Boolean
})

const ResolvedSpecifierFactSchema = Schema.Struct({
  from: Schema.String,
  specifier: Schema.String,
  status: Schema.Literals(["resolved-file", "package", "builtin"]),
  targets: Schema.Array(Schema.String),
  packageName: Schema.optional(Schema.String),
  verifiedClosed: Schema.Boolean,
  source: Schema.Literals(["typescript-compiler", "vite-module-graph"]),
  typeOnly: Schema.optional(Schema.Boolean)
})

const VirtualModuleFactSchema = Schema.Struct({
  from: Schema.String,
  id: Schema.String,
  specifier: Schema.optional(Schema.String),
  backingFiles: Schema.Array(Schema.String),
  verifiedClosed: Schema.Boolean,
  reason: Schema.optional(Schema.String)
})

const UnprovenDynamicFactSchema = Schema.Struct({
  from: Schema.String,
  specifier: Schema.String,
  reason: Schema.String,
  source: Schema.Literals(["typescript-compiler", "vite-module-graph"])
})

const DiagnosticFactSchema = Schema.Struct({
  file: Schema.NullOr(Schema.String),
  code: Schema.Number,
  category: Schema.Literals(["error", "warning", "suggestion", "message"]),
  message: Schema.String,
  resolutionRelated: Schema.Boolean
})

const GlobFactSchema = Schema.Struct({
  from: Schema.String,
  patterns: Schema.Array(Schema.String),
  excludes: Schema.Array(Schema.String),
  matchedFiles: Schema.Array(Schema.String)
})

const NormalizedViteAliasSchema = Schema.Struct({
  find: Schema.String,
  replacement: Schema.String
})

/**
 * Effect schema validating serialized {@link ModuleEvidence} records.
 *
 * @since 1.0.0
 * @private
 */
export const ModuleEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(schemaVersion),
  sources: Schema.Array(EvidenceSourceSchema),
  edges: Schema.Array(EvidenceEdgeSchema),
  resolvedSpecifiers: Schema.Array(ResolvedSpecifierFactSchema),
  virtualModules: Schema.Array(VirtualModuleFactSchema),
  unprovenDynamic: Schema.Array(UnprovenDynamicFactSchema),
  diagnostics: Schema.Array(DiagnosticFactSchema),
  globs: Schema.Array(GlobFactSchema),
  viteAliases: Schema.Array(NormalizedViteAliasSchema),
  digest: Schema.String
})

const decodeSchema = Schema.decodeUnknownOption(ModuleEvidenceSchema)

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry
    const record = entry as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort(byCodeUnit)) {
      if (record[key] !== undefined) sorted[key] = record[key]
    }
    return sorted
  })

const computeEvidenceDigest = (
  payload: Omit<ModuleEvidence, "digest">
): string => sha256Hex(canonicalJson(payload))

const dedupeSorted = <T>(items: ReadonlyArray<T>, keyOf: (item: T) => string): Array<T> => {
  const byKey = new Map<string, T>()
  for (const item of items) {
    const key = keyOf(item)
    if (!byKey.has(key)) byKey.set(key, item)
  }
  return [...byKey.keys()].sort(byCodeUnit).map((key) => byKey.get(key)!)
}

const sortStrings = (items: ReadonlyArray<string>): Array<string> => [...new Set(items)].sort(byCodeUnit)

/**
 * Builds a canonical, deduplicated, content-digested {@link ModuleEvidence}.
 *
 * @since 1.0.0
 * @private
 */
export const buildModuleEvidence = (
  input: Omit<ModuleEvidence, "schemaVersion" | "digest">
): ModuleEvidence => {
  const sources = dedupeSorted(input.sources, (source) => canonicalJson(source))
  const edges = dedupeSorted(
    input.edges,
    (edge) =>
      `${edge.from}\u0000${edge.to}\u0000${edge.status}\u0000${edge.kind}\u0000${edge.specifier ?? ""}\u0000${
        edge.verifiedClosed ? "1" : "0"
      }`
  )
  const resolvedSpecifiers = dedupeSorted(
    input.resolvedSpecifiers.map((fact) => ({ ...fact, targets: sortStrings(fact.targets) })),
    (fact) =>
      `${fact.from}\u0000${fact.specifier}\u0000${fact.source}\u0000${fact.status}\u0000${
        fact.packageName ?? ""
      }\u0000${fact.targets.join("\u0001")}\u0000${fact.verifiedClosed ? "1" : "0"}\u0000${fact.typeOnly ? "1" : "0"}`
  )
  const virtualModules = dedupeSorted(
    input.virtualModules.map((vm) => ({ ...vm, backingFiles: sortStrings(vm.backingFiles) })),
    (vm) =>
      `${vm.from}\u0000${vm.id}\u0000${vm.specifier ?? ""}\u0000${vm.verifiedClosed ? "1" : "0"}\u0000${
        vm.backingFiles.join("\u0001")
      }\u0000${vm.reason ?? ""}`
  )
  const unprovenDynamic = dedupeSorted(
    input.unprovenDynamic,
    (item) => `${item.from}\u0000${item.specifier}\u0000${item.source}\u0000${item.reason}`
  )
  const diagnostics = dedupeSorted(
    input.diagnostics,
    (diag) =>
      `${diag.file ?? ""}\u0000${String(diag.code).padStart(6, "0")}\u0000${diag.category}\u0000${
        diag.resolutionRelated ? "1" : "0"
      }\u0000${diag.message}`
  )
  const globs = dedupeSorted(
    input.globs.map((glob) => ({
      from: glob.from,
      patterns: sortStrings(glob.patterns),
      excludes: sortStrings(glob.excludes),
      matchedFiles: sortStrings(glob.matchedFiles)
    })),
    (glob) => `${glob.from}\u0000${glob.patterns.join("\u0001")}\u0000${glob.excludes.join("\u0001")}`
  )
  const viteAliases = dedupeSorted(
    input.viteAliases,
    (alias) => `${alias.find}\u0000${alias.replacement}`
  )
  const payload: Omit<ModuleEvidence, "digest"> = {
    schemaVersion,
    sources,
    edges,
    resolvedSpecifiers,
    virtualModules,
    unprovenDynamic,
    diagnostics,
    globs,
    viteAliases
  }
  return { ...payload, digest: computeEvidenceDigest(payload) }
}

/**
 * Empty canonical evidence bundle.
 *
 * @since 1.0.0
 * @private
 */
export const emptyEvidence = (): ModuleEvidence =>
  buildModuleEvidence({
    sources: [],
    edges: [],
    resolvedSpecifiers: [],
    virtualModules: [],
    unprovenDynamic: [],
    diagnostics: [],
    globs: [],
    viteAliases: []
  })

/**
 * Decodes and integrity-checks a serialized {@link ModuleEvidence} document.
 *
 * Returns `undefined` when the schema version differs, any field is malformed,
 * or the stored digest disagrees with the canonical payload digest.
 *
 * @since 1.0.0
 * @private
 */
export const decodeModuleEvidence = (value: unknown): ModuleEvidence | undefined => {
  const decoded = decodeSchema(value)
  if (Option.isNone(decoded)) return undefined
  const evidence = decoded.value
  const expected = computeEvidenceDigest({
    schemaVersion: evidence.schemaVersion,
    sources: evidence.sources,
    edges: evidence.edges,
    resolvedSpecifiers: evidence.resolvedSpecifiers,
    virtualModules: evidence.virtualModules,
    unprovenDynamic: evidence.unprovenDynamic,
    diagnostics: evidence.diagnostics,
    globs: evidence.globs,
    viteAliases: evidence.viteAliases
  })
  return expected === evidence.digest ? evidence : undefined
}

/**
 * Strictly additive union of multiple {@link ModuleEvidence} bundles.
 *
 * Facts from different adapters (for example TypeScript compiler analysis and
 * a Vite module graph) combine without pruning any edge or invalidation. When
 * two facts describe the same virtual module `(from, id)`, `verifiedClosed`
 * remains true only when every fact agrees it is verified closed.
 *
 * @since 1.0.0
 * @private
 */
export const mergeEvidence = (evidences: ReadonlyArray<ModuleEvidence>): ModuleEvidence => {
  if (evidences.length === 0) return emptyEvidence()
  if (evidences.length === 1) return evidences[0]!
  const sources: Array<EvidenceSource> = []
  const edges: Array<EvidenceEdge> = []
  const resolvedSpecifiers: Array<ResolvedSpecifierFact> = []
  const virtualByKey = new Map<string, {
    from: string
    id: string
    specifier?: string | undefined
    backingFiles: Set<string>
    verifiedClosed: boolean
    reason?: string | undefined
  }>()
  const unprovenDynamic: Array<UnprovenDynamicFact> = []
  const diagnostics: Array<DiagnosticFact> = []
  const globs: Array<GlobFact> = []
  const viteAliases: Array<NormalizedViteAlias> = []

  for (const item of evidences) {
    sources.push(...item.sources)
    edges.push(...item.edges)
    resolvedSpecifiers.push(...item.resolvedSpecifiers)
    unprovenDynamic.push(...item.unprovenDynamic)
    diagnostics.push(...item.diagnostics)
    globs.push(...item.globs)
    viteAliases.push(...item.viteAliases)
    for (const vm of item.virtualModules) {
      const key = `${vm.from}\u0000${vm.id}`
      const existing = virtualByKey.get(key)
      if (existing === undefined) {
        virtualByKey.set(key, {
          from: vm.from,
          id: vm.id,
          specifier: vm.specifier,
          backingFiles: new Set(vm.backingFiles),
          verifiedClosed: vm.verifiedClosed,
          reason: vm.reason
        })
      } else {
        for (const backing of vm.backingFiles) existing.backingFiles.add(backing)
        existing.verifiedClosed = existing.verifiedClosed && vm.verifiedClosed
        existing.specifier ??= vm.specifier
        if (!vm.verifiedClosed && vm.reason !== undefined) existing.reason = vm.reason
      }
    }
  }

  return buildModuleEvidence({
    sources,
    edges,
    resolvedSpecifiers,
    virtualModules: [...virtualByKey.values()].map((vm) => ({
      from: vm.from,
      id: vm.id,
      ...(vm.specifier === undefined ? {} : { specifier: vm.specifier }),
      backingFiles: [...vm.backingFiles],
      verifiedClosed: vm.verifiedClosed,
      ...(vm.reason === undefined ? {} : { reason: vm.reason })
    })),
    unprovenDynamic,
    diagnostics,
    globs,
    viteAliases
  })
}

/**
 * Reorders already-required checks using an advisory {@link SelectionPrediction}.
 *
 * Returns an exact permutation of `required`: every required check stays
 * present, preserving original relative order on equal or missing scores.
 *
 * @since 1.0.0
 * @private
 */
export const prioritizeByPrediction = <T extends { readonly label: string }>(
  required: ReadonlyArray<T>,
  prediction: SelectionPrediction | undefined
): ReadonlyArray<T> => {
  if (prediction === undefined || required.length <= 1) return required
  const scoreOf = new Map<string, number>()
  for (const entry of prediction.scores) {
    if (Number.isFinite(entry.score) && !scoreOf.has(entry.label)) scoreOf.set(entry.label, entry.score)
  }
  return required
    .map((item, position) => ({ item, position, score: scoreOf.get(item.label) ?? Number.NEGATIVE_INFINITY }))
    .sort((left, right) => right.score - left.score || left.position - right.position)
    .map((entry) => entry.item)
}

let cachedTsLibInfo: { readonly dir: string; readonly libs: ReadonlySet<string> } | undefined

const resolveTypeScriptLibInfo = (): { readonly dir: string; readonly libs: ReadonlySet<string> } => {
  if (cachedTsLibInfo !== undefined) return cachedTsLibInfo
  const libs = new Set<string>([
    "es5",
    "es6",
    "es7",
    "es2015",
    "es2016",
    "es2017",
    "es2018",
    "es2019",
    "es2020",
    "es2021",
    "es2022",
    "es2023",
    "es2024",
    "esnext",
    "dom",
    "dom.iterable",
    "dom.asynciterable",
    "webworker",
    "webworker.importscripts",
    "webworker.iterable",
    "webworker.asynciterable",
    "scripthost",
    "decorators",
    "decorators.legacy"
  ])
  let dir = ""
  try {
    const req = createRequire(import.meta.url)
    // The native libraries belong to the pinned compiler's optional dependency.
    // Anchor lookup at its manifest so nested and hoisted installs agree.
    const compiler = req.resolve("typescript-7/package.json")
    const platformPkg = findPackageJSON(`@typescript/typescript-${process.platform}-${process.arch}`, compiler)
    if (!platformPkg) throw new Error("TypeScript platform package not installed")
    dir = NodeFs.realpathSync(NodePath.join(NodePath.dirname(platformPkg), "lib"))
    for (const name of NodeFs.readdirSync(dir)) {
      const match = /^lib\.(.+)\.d\.ts$/i.exec(name)
      if (match !== null) libs.add(match[1]!.toLowerCase())
    }
  } catch {
    // Fallback lib set above stays valid when platform package layout differs.
  }
  cachedTsLibInfo = { dir, libs }
  return cachedTsLibInfo
}

/**
 * Standard TypeScript lib identifiers available in the installed compiler.
 *
 * @since 1.0.0
 * @private
 */
export const knownTypeScriptLibs = (): ReadonlySet<string> => resolveTypeScriptLibInfo().libs

/**
 * Whether a workspace-relative path is a TypeScript declaration file.
 *
 * @since 1.0.0
 * @private
 */
export const isDeclarationFilePath = (path: string): boolean => /\.(?:d\.ts|d\.mts|d\.cts)$/i.test(path)

const stripQueryAndHash = (value: string): string => {
  const hash = value.indexOf("#")
  const withoutHash = hash === -1 ? value : value.slice(0, hash)
  const query = withoutHash.indexOf("?")
  return query === -1 ? withoutHash : withoutHash.slice(0, query)
}

const packageNameFromNodeModulesPath = (filePath: string): string | undefined => {
  const normalized = posix(filePath)
  const segments = normalized.split("/")
  const idx = segments.lastIndexOf("node_modules")
  if (idx === -1) return undefined
  const first = segments[idx + 1]
  if (first === undefined || first === "" || first === ".pnpm") return undefined
  if (first.startsWith("@")) {
    const second = segments[idx + 2]
    return second === undefined || second === "" ? undefined : `${first}/${second}`
  }
  return first
}

const isVirtualViteId = (rawId: string): boolean =>
  rawId.startsWith("\0") ||
  rawId.startsWith("virtual:") ||
  rawId.startsWith("/@id/") ||
  rawId.startsWith("/@vite/") ||
  rawId.startsWith("/@react-refresh")

const normalizeVirtualLookupKeys = (rawId: string): ReadonlyArray<string> => {
  const keys = new Set<string>([rawId])
  if (rawId.startsWith("\0")) keys.add(rawId.slice(1))
  if (rawId.startsWith("/@id/__x00__")) {
    const inner = rawId.slice("/@id/__x00__".length)
    keys.add(inner)
    keys.add(`\0${inner}`)
  } else if (rawId.startsWith("/@id/")) {
    keys.add(rawId.slice("/@id/".length))
  }
  return [...keys]
}

const resolveConfinedWorkspaceFileSync = (canonicalRoot: string, rawPath: string): string | undefined => {
  try {
    const real = NodeFs.realpathSync(rawPath)
    if (!NodeFs.statSync(real).isFile()) return undefined
    const rel = Path.containedRelative(canonicalRoot, real)
    if (rel === undefined || rel === "") return undefined
    const normalized = posix(rel)
    return normalized.split("/").includes("node_modules") ? undefined : normalized
  } catch {
    return undefined
  }
}

type ClassifiedViteTarget =
  | { readonly kind: "workspace"; readonly path: string }
  | { readonly kind: "package"; readonly packageName: string }
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "virtual"; readonly id: string }
  | { readonly kind: "outside"; readonly id: string; readonly reason: string }

const classifyVitePath = (
  canonicalRoot: string,
  viteRoot: string,
  rawId: string,
  rawFile?: string | null | undefined
): ClassifiedViteTarget => {
  if (isVirtualViteId(rawId) || (rawFile != null && isVirtualViteId(rawFile))) {
    return { kind: "virtual", id: rawId }
  }
  const candidate = rawFile != null && rawFile !== "" ? rawFile : rawId
  const stripped = stripQueryAndHash(candidate)
  if (stripped === "") return { kind: "virtual", id: rawId }
  if (isBuiltin(stripped)) return { kind: "builtin", name: stripped }

  const fsPath = stripped.startsWith("/@fs/")
    ? stripped.slice("/@fs".length)
    : NodePath.isAbsolute(stripped)
    ? (NodeFs.existsSync(stripped) ? stripped : NodePath.join(viteRoot, stripped.slice(1)))
    : NodePath.resolve(viteRoot, stripped)

  const pkgName = packageNameFromNodeModulesPath(fsPath)
  if (pkgName !== undefined) return { kind: "package", packageName: pkgName }

  const workspaceRel = resolveConfinedWorkspaceFileSync(canonicalRoot, fsPath)
  if (workspaceRel !== undefined) return { kind: "workspace", path: workspaceRel }

  try {
    const real = NodeFs.realpathSync(fsPath)
    const realPkg = packageNameFromNodeModulesPath(real)
    if (realPkg !== undefined) return { kind: "package", packageName: realPkg }
    return { kind: "outside", id: rawId, reason: "vite module resolves outside workspace" }
  } catch {
    return { kind: "virtual", id: rawId }
  }
}

const isViteServerLike = (input: ViteServerLike | ViteModuleGraphLike): input is ViteServerLike =>
  !("idToModuleMap" in input)

const collectViteGraphs = (input: ViteServerLike | ViteModuleGraphLike): ReadonlyArray<ViteModuleGraphLike> => {
  if (!isViteServerLike(input)) return [input]
  const graphs: Array<ViteModuleGraphLike> = []
  const seen = new Set<ViteModuleGraphLike>()
  const add = (graph: ViteModuleGraphLike | undefined): void => {
    if (graph !== undefined && !seen.has(graph)) {
      seen.add(graph)
      graphs.push(graph)
    }
  }
  add(input.moduleGraph)
  if (input.environments !== undefined) {
    for (const env of Object.values(input.environments)) add(env.moduleGraph)
  }
  return graphs
}

const normalizeViteAliases = (
  canonicalRoot: string,
  viteRoot: string,
  aliases: ReadonlyArray<ViteAliasLike>
): Array<NormalizedViteAlias> => {
  const normalized: Array<NormalizedViteAlias> = []
  for (const alias of aliases) {
    if (typeof alias.find !== "string" || alias.find === "") continue
    if (alias.replacement.startsWith("/@fs/")) continue
    const absReplacement = NodePath.isAbsolute(alias.replacement)
      ? alias.replacement
      : NodePath.resolve(viteRoot, alias.replacement)
    let targetPath = absReplacement
    try {
      targetPath = NodeFs.realpathSync(absReplacement)
    } catch {
      // Directory/file prefix may be a stem rather than an existing leaf path.
    }
    const rel = Path.containedRelative(canonicalRoot, targetPath)
    if (rel === undefined) continue
    normalized.push({ find: alias.find, replacement: posix(rel) })
  }
  return normalized
}

/**
 * Applies normalized Vite string-prefix aliases to a specifier, returning
 * workspace-relative candidate stems in alias order.
 *
 * @since 1.0.0
 * @private
 */
export const viteAliasCandidates = (
  aliases: ReadonlyArray<NormalizedViteAlias>,
  specifier: string
): ReadonlyArray<string> => {
  const candidates: Array<string> = []
  for (const alias of aliases) {
    if (specifier === alias.find) {
      candidates.push(alias.replacement)
      continue
    }
    const prefix = alias.find.endsWith("/") ? alias.find : `${alias.find}/`
    if (specifier.startsWith(prefix)) {
      const rest = specifier.slice(prefix.length)
      const joined = posix(NodePath.posix.normalize(alias.replacement === "" ? rest : `${alias.replacement}/${rest}`))
      if (joined !== ".." && !joined.startsWith("../")) candidates.push(joined)
    }
  }
  return candidates
}

/**
 * Whether a workspace-relative target path matches a candidate stem (exact,
 * extension variant, `.js`->`.ts` sibling, or directory index).
 *
 * @since 1.0.0
 * @private
 */
export const targetMatchesCandidateStem = (candidate: string, targetPath: string): boolean => {
  if (targetPath === candidate) return true
  const dot = candidate.lastIndexOf(".")
  const slash = candidate.lastIndexOf("/")
  const ext = dot > slash ? candidate.slice(dot) : null
  if (ext !== null && ext in jsExtensionSiblings) {
    const stem = candidate.slice(0, candidate.length - ext.length)
    for (const sibling of jsExtensionSiblings[ext]!) {
      if (targetPath === `${stem}${sibling}`) return true
    }
  }
  const exts = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json", ".vibe"]
  for (const suffix of exts) {
    if (targetPath === `${candidate}${suffix}`) return true
  }
  const dir = candidate.endsWith("/") ? candidate.slice(0, -1) : candidate
  for (const index of ["index.ts", "index.tsx", "index.d.ts", "index.js", "index.jsx"]) {
    const indexPath = dir === "" ? index : `${dir}/${index}`
    if (targetPath === indexPath) return true
  }
  return false
}

/**
 * Extracts additive dependency facts from a Vite / Vitest dev server or
 * `ModuleGraph`.
 *
 * Consumes resolved `importedModules`, `ssrImportedModules`, transform
 * `deps`/`dynamicDeps`, `watchFiles`, `resolvedImports`, and `resolve.alias`.
 * Virtual modules and outside-workspace or unresolvable dynamic inputs fail
 * closed unless backed by an explicit closed proof in `verifiedVirtualModules`.
 * Absence of a file from the Vite graph never prunes static or compiler edges.
 *
 * @since 1.0.0
 * @private
 */
export const fromViteModuleGraph = (
  graphOrServer: ViteServerLike | ViteModuleGraphLike,
  options: ViteEvidenceOptions
): ModuleEvidence => {
  const canonicalRoot = NodeFs.realpathSync(NodePath.resolve(options.workspaceRoot))
  const serverRoot = isViteServerLike(graphOrServer) ? graphOrServer.config?.root : undefined
  const viteRootRaw = options.viteRoot ?? serverRoot ?? canonicalRoot
  let viteRoot = NodePath.resolve(viteRootRaw)
  try {
    viteRoot = NodeFs.realpathSync(viteRoot)
  } catch {
    // Keep resolved path when synthetic graph specifies a non-existent root.
  }
  const viteRootRel = Path.containedRelative(canonicalRoot, viteRoot)
  const graphs = collectViteGraphs(graphOrServer)
  const allAliases: Array<ViteAliasLike> = [
    ...(options.aliases ?? []),
    ...(isViteServerLike(graphOrServer) ? (graphOrServer.config?.resolve?.alias ?? []) : [])
  ]
  const normalizedAliases = normalizeViteAliases(canonicalRoot, viteRoot, allAliases)

  const nodesById = new Map<string, ViteModuleNodeLike>()
  const nodesByUrl = new Map<string, ViteModuleNodeLike>()
  for (const graph of graphs) {
    for (const [id, node] of graph.idToModuleMap) {
      if (!nodesById.has(id)) nodesById.set(id, node)
      if (node.url !== undefined && !nodesByUrl.has(node.url)) nodesByUrl.set(node.url, node)
    }
    if (graph.urlToModuleMap !== undefined) {
      for (const [url, node] of graph.urlToModuleMap) {
        if (!nodesByUrl.has(url)) nodesByUrl.set(url, node)
      }
    }
  }

  const lookupVerifiedVirtual = (rawId: string): VerifiedVirtualModule | undefined => {
    if (options.verifiedVirtualModules === undefined) return undefined
    for (const key of normalizeVirtualLookupKeys(rawId)) {
      const hit = options.verifiedVirtualModules.get(key)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  const edges: Array<EvidenceEdge> = []
  const resolvedSpecifiers: Array<ResolvedSpecifierFact> = []
  const virtualModules: Array<VirtualModuleFact> = []
  const unprovenDynamic: Array<UnprovenDynamicFact> = []

  const collectVirtualClosure = (
    startNode: ViteModuleNodeLike
  ): {
    readonly backingFiles: Array<string>
    readonly packages: Array<string>
    readonly outside: Array<{ readonly id: string; readonly reason: string }>
  } => {
    const backingFiles = new Set<string>()
    const packages = new Set<string>()
    const outside: Array<{ readonly id: string; readonly reason: string }> = []
    const visited = new Set<string>()
    const queue: Array<ViteModuleNodeLike> = [startNode]
    while (queue.length > 0) {
      const current = queue.pop()!
      const currentKey = current.id ?? current.file ?? current.url ?? ""
      if (visited.has(currentKey)) continue
      visited.add(currentKey)
      const direct: Array<ViteModuleNodeLike> = [
        ...(current.importedModules ?? []),
        ...(current.ssrImportedModules ?? [])
      ]
      for (const child of direct) {
        const childId = child.id ?? child.file ?? child.url ?? ""
        const classified = classifyVitePath(canonicalRoot, viteRoot, childId, child.file)
        if (classified.kind === "workspace") backingFiles.add(classified.path)
        else if (classified.kind === "package") packages.add(classified.packageName)
        else if (classified.kind === "virtual") queue.push(nodesById.get(childId) ?? child)
        else if (classified.kind === "outside") outside.push({ id: classified.id, reason: classified.reason })
      }
    }
    return {
      backingFiles: [...backingFiles].sort(byCodeUnit),
      packages: [...packages].sort(byCodeUnit),
      outside
    }
  }

  const recordVirtualEdge = (
    fromRel: string,
    virtualId: string,
    virtualNode: ViteModuleNodeLike | undefined,
    explicitSpecifier?: string | undefined
  ): void => {
    const closure = virtualNode === undefined
      ? { backingFiles: [], packages: [], outside: [] }
      : collectVirtualClosure(virtualNode)
    const verified = lookupVerifiedVirtual(virtualId)
    const backingFiles = new Set<string>(closure.backingFiles)
    let escapingDeclared = false
    if (verified !== undefined) {
      for (const declaredBacking of verified.backingFiles) {
        const abs = NodePath.isAbsolute(declaredBacking)
          ? declaredBacking
          : NodePath.join(canonicalRoot, declaredBacking)
        const confined = resolveConfinedWorkspaceFileSync(canonicalRoot, abs)
        if (confined === undefined) escapingDeclared = true
        else backingFiles.add(confined)
      }
    }
    const isClosed = verified !== undefined && verified.verifiedClosed && !escapingDeclared &&
      closure.outside.length === 0
    const sortedBacking = [...backingFiles].sort(byCodeUnit)
    for (const backing of sortedBacking) {
      edges.push({
        from: fromRel,
        to: backing,
        status: "resolved-file",
        kind: "vite-plugin",
        specifier: explicitSpecifier ?? verified?.specifier ?? virtualId,
        verifiedClosed: isClosed
      })
    }
    for (const pkgName of closure.packages) {
      edges.push({
        from: fromRel,
        to: pkgName,
        status: "package",
        kind: "vite-plugin",
        specifier: explicitSpecifier ?? verified?.specifier ?? virtualId,
        verifiedClosed: isClosed
      })
    }
    for (const out of closure.outside) {
      unprovenDynamic.push({
        from: fromRel,
        specifier: out.id,
        reason: out.reason,
        source: "vite-module-graph"
      })
    }
    const specifier = explicitSpecifier ?? verified?.specifier
    virtualModules.push({
      from: fromRel,
      id: virtualId,
      ...(specifier === undefined ? {} : { specifier }),
      backingFiles: sortedBacking,
      verifiedClosed: isClosed,
      ...(isClosed
        ? {}
        : {
          reason: escapingDeclared
            ? "declared virtual module backing file is missing or escapes workspace"
            : closure.outside.length > 0
            ? "virtual module reaches files outside workspace"
            : verified?.reason ?? "virtual module has unproven plugin load inputs"
        })
    })
    if (isClosed && specifier !== undefined && sortedBacking.length > 0) {
      resolvedSpecifiers.push({
        from: fromRel,
        specifier,
        status: "resolved-file",
        targets: sortedBacking,
        verifiedClosed: true,
        source: "vite-module-graph"
      })
    }
  }

  for (const [id, node] of nodesById) {
    const sourceClassified = classifyVitePath(canonicalRoot, viteRoot, id, node.file)
    if (sourceClassified.kind !== "workspace") continue
    const fromRel = sourceClassified.path

    const directChildren: Array<ViteModuleNodeLike> = [
      ...(node.importedModules ?? []),
      ...(node.ssrImportedModules ?? [])
    ]
    const seenChildIds = new Set<string>()
    for (const child of directChildren) {
      const childId = child.id ?? child.file ?? child.url ?? ""
      if (childId === "" || seenChildIds.has(childId)) continue
      seenChildIds.add(childId)
      const resolvedChild = nodesById.get(childId) ?? child
      const target = classifyVitePath(canonicalRoot, viteRoot, childId, resolvedChild.file)
      switch (target.kind) {
        case "workspace": {
          if (target.path !== fromRel) {
            edges.push({
              from: fromRel,
              to: target.path,
              status: "resolved-file",
              kind: "vite-transform",
              verifiedClosed: true
            })
          }
          break
        }
        case "package": {
          edges.push({
            from: fromRel,
            to: target.packageName,
            status: "package",
            kind: "vite-transform",
            verifiedClosed: true
          })
          break
        }
        case "builtin": {
          edges.push({
            from: fromRel,
            to: target.name,
            status: "builtin",
            kind: "vite-transform",
            verifiedClosed: true
          })
          break
        }
        case "virtual": {
          recordVirtualEdge(fromRel, target.id, resolvedChild)
          break
        }
        case "outside": {
          unprovenDynamic.push({
            from: fromRel,
            specifier: target.id,
            reason: target.reason,
            source: "vite-module-graph"
          })
          break
        }
      }
    }

    const inspectDeps = (deps: ReadonlyArray<string> | undefined, isDynamic: boolean): void => {
      if (deps === undefined) return
      for (const dep of deps) {
        const linked = nodesByUrl.get(dep) ?? nodesById.get(dep)
        const depId = linked?.id ?? dep
        if (seenChildIds.has(depId)) continue
        const target = classifyVitePath(canonicalRoot, viteRoot, depId, linked?.file)
        if (target.kind === "workspace") {
          if (target.path !== fromRel) {
            edges.push({
              from: fromRel,
              to: target.path,
              status: "resolved-file",
              kind: isDynamic ? "vite-glob" : "vite-transform",
              verifiedClosed: true
            })
          }
        } else if (target.kind === "package") {
          edges.push({
            from: fromRel,
            to: target.packageName,
            status: "package",
            kind: "vite-transform",
            verifiedClosed: true
          })
        } else if (target.kind === "builtin") {
          edges.push({
            from: fromRel,
            to: target.name,
            status: "builtin",
            kind: "vite-transform",
            verifiedClosed: true
          })
        } else if (target.kind === "virtual") {
          recordVirtualEdge(fromRel, target.id, linked)
        } else {
          unprovenDynamic.push({
            from: fromRel,
            specifier: dep,
            reason: isDynamic ? "unproven dynamic transform dependency" : target.reason,
            source: "vite-module-graph"
          })
        }
      }
    }

    inspectDeps(node.transformResult?.deps, false)
    inspectDeps(node.transformResult?.dynamicDeps, true)
    inspectDeps(node.ssrTransformResult?.deps, false)
    inspectDeps(node.ssrTransformResult?.dynamicDeps, true)
  }

  for (const item of options.watchFiles ?? []) {
    const fromAbs = NodePath.isAbsolute(item.from) ? item.from : NodePath.join(canonicalRoot, item.from)
    const fromRel = resolveConfinedWorkspaceFileSync(canonicalRoot, fromAbs)
    if (fromRel === undefined) continue
    const fileAbs = NodePath.isAbsolute(item.file) ? item.file : NodePath.join(canonicalRoot, item.file)
    const fileRel = resolveConfinedWorkspaceFileSync(canonicalRoot, fileAbs)
    if (fileRel !== undefined) {
      edges.push({
        from: fromRel,
        to: fileRel,
        status: "resolved-file",
        kind: "vite-plugin",
        specifier: item.file,
        verifiedClosed: true
      })
    } else {
      unprovenDynamic.push({
        from: fromRel,
        specifier: item.file,
        reason: "plugin watch file is missing or escapes workspace",
        source: "vite-module-graph"
      })
    }
  }

  for (const entry of options.resolvedImports ?? []) {
    const fromAbs = NodePath.isAbsolute(entry.from) ? entry.from : NodePath.join(canonicalRoot, entry.from)
    const fromRel = resolveConfinedWorkspaceFileSync(canonicalRoot, fromAbs)
    if (fromRel === undefined) continue
    const linked = nodesById.get(entry.resolvedId) ?? nodesByUrl.get(entry.resolvedId)
    const target = classifyVitePath(canonicalRoot, viteRoot, entry.resolvedId, linked?.file)
    if (target.kind === "workspace") {
      edges.push({
        from: fromRel,
        to: target.path,
        status: "resolved-file",
        kind: "vite-alias",
        specifier: entry.specifier,
        verifiedClosed: true
      })
      resolvedSpecifiers.push({
        from: fromRel,
        specifier: entry.specifier,
        status: "resolved-file",
        targets: [target.path],
        verifiedClosed: true,
        source: "vite-module-graph"
      })
    } else if (target.kind === "package") {
      edges.push({
        from: fromRel,
        to: target.packageName,
        status: "package",
        kind: "vite-alias",
        specifier: entry.specifier,
        verifiedClosed: true
      })
      resolvedSpecifiers.push({
        from: fromRel,
        specifier: entry.specifier,
        status: "package",
        targets: [],
        packageName: target.packageName,
        verifiedClosed: true,
        source: "vite-module-graph"
      })
    } else if (target.kind === "builtin") {
      edges.push({
        from: fromRel,
        to: target.name,
        status: "builtin",
        kind: "vite-alias",
        specifier: entry.specifier,
        verifiedClosed: true
      })
      resolvedSpecifiers.push({
        from: fromRel,
        specifier: entry.specifier,
        status: "builtin",
        targets: [],
        verifiedClosed: true,
        source: "vite-module-graph"
      })
    } else if (target.kind === "virtual") {
      recordVirtualEdge(fromRel, target.id, linked, entry.specifier)
    } else {
      unprovenDynamic.push({
        from: fromRel,
        specifier: entry.specifier,
        reason: target.reason,
        source: "vite-module-graph"
      })
    }
  }

  return buildModuleEvidence({
    sources: [{
      kind: "vite-module-graph",
      adapterVersion: viteAdapterVersion,
      root: viteRootRel === undefined ? "." : posix(viteRootRel),
      ...(options.viteVersion === undefined ? {} : { viteVersion: options.viteVersion }),
      ...(options.configDigest === undefined ? {} : { configDigest: options.configDigest })
    }],
    edges,
    resolvedSpecifiers,
    virtualModules,
    unprovenDynamic,
    diagnostics: [],
    globs: [],
    viteAliases: normalizedAliases
  })
}

/** TypeScript diagnostic codes that indicate incomplete graph/name/module resolution. */
const resolutionDiagnosticCodes = new Set<number>([
  2304, // Cannot find name
  2305, // Module has no exported member
  2307, // Cannot find module
  2503, // Cannot find namespace
  2614, // Module has no default export
  2688, // Cannot find type definition file
  2724, // Module has no exported member (did you mean)
  2726, // Cannot find lib definition
  2792, // Cannot find module (moduleResolution)
  2834, // Relative import paths need explicit file extensions
  2835, // Relative import paths need explicit file extensions (did you mean)
  6053 // File not found
])

const diagnosticCategoryName = (category: DiagnosticCategory): DiagnosticFact["category"] => {
  switch (category) {
    case DiagnosticCategory.Error:
      return "error"
    case DiagnosticCategory.Warning:
      return "warning"
    case DiagnosticCategory.Suggestion:
      return "suggestion"
    default:
      return "message"
  }
}

const isResolutionDiagnostic = (code: number, fromSyntaxOrConfig: boolean): boolean =>
  fromSyntaxOrConfig || (code >= 1000 && code < 2000) || resolutionDiagnosticCodes.has(code)

const literalStringOf = (node: ts.Node): string | undefined =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined

const hasTopLevelModuleSyntax = (source: ts.SourceFile): boolean => {
  for (const stmt of source.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isExportAssignment(stmt) ||
      ts.isImportEqualsDeclaration(stmt)
    ) {
      return true
    }
    if (
      "modifiers" in stmt &&
      Array.isArray((stmt as { readonly modifiers?: ReadonlyArray<ts.Node> }).modifiers) &&
      (stmt as { readonly modifiers: ReadonlyArray<ts.Node> }).modifiers.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
      )
    ) {
      return true
    }
  }
  return false
}

const isPathAllowedForCompiler = (
  canonicalRoot: string,
  tsLibDir: string,
  candidatePath: string
): boolean => {
  const normalized = posix(NodePath.resolve(candidatePath))
  if (tsLibDir !== "" && Path.containedRelative(tsLibDir, normalized) !== undefined) return true
  if (Path.containedRelative(canonicalRoot, normalized) === undefined) return false
  try {
    const real = NodeFs.realpathSync(normalized)
    return Path.containedRelative(canonicalRoot, real) !== undefined ||
      (tsLibDir !== "" && Path.containedRelative(tsLibDir, real) !== undefined)
  } catch {
    return false
  }
}

/**
 * Collects compiler-backed dependency facts using the installed TypeScript 7
 * native compiler (`typescript/unstable/sync`).
 *
 * Captures module augmentations (`declare module "..."`), global/ambient symbol
 * declarations (`declare global`, `env.d.ts`, `typeRoots`), import types,
 * JSDoc `@import`/`@type {import(...)}`, triple-slash directives, re-exports,
 * aliases, and compiler diagnostics without writing any file to disk.
 *
 * @since 1.0.0
 * @private
 */
export const collectTypeScriptEvidence = async (
  options: TypeScriptEvidenceOptions
): Promise<ModuleEvidence> => {
  const canonicalRoot = await SafeFs.canonicalRoot(NodePath.resolve(options.workspaceRoot))
  const tsLibDir = resolveTypeScriptLibInfo().dir
  const realTsconfigAbs = options.tsconfig === undefined
    ? undefined
    : NodePath.join(canonicalRoot, options.tsconfig)
  const hasRealTsconfig = realTsconfigAbs !== undefined && NodeFs.existsSync(realTsconfigAbs)
  const configDir = hasRealTsconfig ? NodePath.dirname(realTsconfigAbs) : canonicalRoot
  const virtualConfigPath = NodePath.join(configDir, ".__smithers_compiler_analysis__.json")
  const normalizedVirtualConfig = posix(virtualConfigPath)

  const entryAbsPaths = options.entries
    .map((entry) => NodePath.join(canonicalRoot, entry))
    .filter((abs) => resolveConfinedWorkspaceFileSync(canonicalRoot, abs) !== undefined)

  let virtualConfigText: string | undefined
  const openApi = options.openApi ?? ((apiOptions: APIOptions) => new API(apiOptions))

  const observe = (name: string, kind: "probe" | "read" | "list") => {
    if (Path.containedRelative(canonicalRoot, NodePath.resolve(name)) !== undefined) options.observe?.(name, kind)
  }
  if (realTsconfigAbs !== undefined) observe(realTsconfigAbs, "read")
  for (const entry of entryAbsPaths) observe(entry, "read")
  const api = openApi({
    cwd: configDir,
    fs: {
      fileExists: (fileName) => {
        if (posix(fileName) === normalizedVirtualConfig) return virtualConfigText !== undefined
        observe(fileName, "probe")
        return isPathAllowedForCompiler(canonicalRoot, tsLibDir, fileName) ? undefined : false
      },
      readFile: (fileName) => {
        if (posix(fileName) === normalizedVirtualConfig) return virtualConfigText ?? null
        observe(fileName, "read")
        return isPathAllowedForCompiler(canonicalRoot, tsLibDir, fileName) ? undefined : null
      },
      directoryExists: (directoryName) => {
        observe(directoryName, "probe")
        return isPathAllowedForCompiler(canonicalRoot, tsLibDir, directoryName) ? undefined : false
      },
      realpath: (name) => {
        observe(name, "probe")
        return undefined
      },
      getAccessibleEntries: (directoryName) => {
        observe(directoryName, "list")
        return isPathAllowedForCompiler(canonicalRoot, tsLibDir, directoryName)
          ? undefined
          : { files: [], directories: [] }
      }
    }
  })

  try {
    let baseFileNames: ReadonlyArray<string> = []
    if (hasRealTsconfig) {
      try {
        const parsed = api.parseConfigFile(realTsconfigAbs)
        baseFileNames = parsed.fileNames
      } catch {
        // Real tsconfig parse diagnostics will surface via updateSnapshot below.
      }
    }
    const allRootFiles = [...new Set([...baseFileNames, ...entryAbsPaths])].sort(byCodeUnit)
    virtualConfigText = hasRealTsconfig
      ? JSON.stringify({
        extends: `./${NodePath.basename(realTsconfigAbs)}`,
        compilerOptions: { noEmit: true, incremental: false, composite: false },
        files: allRootFiles,
        include: []
      })
      : JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowJs: true,
          noEmit: true,
          types: []
        },
        files: allRootFiles
      })

    const snapshot = api.updateSnapshot({ openProjects: [virtualConfigPath] })
    const project = snapshot.getProject(virtualConfigPath)
    if (project === undefined) {
      return buildModuleEvidence({
        sources: [{
          kind: "typescript-compiler",
          adapterVersion: typescriptAdapterVersion,
          compilerVersion: typescriptVersion,
          configDigest: options.configDigest,
          ...(options.tsconfig === undefined ? {} : { tsconfig: options.tsconfig })
        }],
        edges: [],
        resolvedSpecifiers: [],
        virtualModules: [],
        unprovenDynamic: [],
        diagnostics: [{
          file: null,
          code: 5058,
          category: "error",
          message: `TypeScript could not open project for ${options.tsconfig ?? "workspace entries"}`,
          resolutionRelated: true
        }],
        globs: [],
        viteAliases: []
      })
    }

    const { checker, program } = project

    type ProgramFileInfo =
      | { readonly kind: "workspace"; readonly rel: string; readonly abs: string }
      | { readonly kind: "package"; readonly packageName: string; readonly abs: string }
      | { readonly kind: "default-lib" }

    const fileInfoByPath = new Map<string, ProgramFileInfo>()
    const workspaceRelToAbs = new Map<string, string>()

    for (const fileName of program.getSourceFileNames()) {
      const normalized = posix(fileName)
      const lower = normalized.toLowerCase()
      const meta = program.getSourceFileMetadata(fileName)
      if (
        meta?.isDefaultLibrary === true || (tsLibDir !== "" && Path.containedRelative(tsLibDir, fileName) !== undefined)
      ) {
        fileInfoByPath.set(normalized, { kind: "default-lib" })
        fileInfoByPath.set(lower, { kind: "default-lib" })
        continue
      }
      const pkgName = packageNameFromNodeModulesPath(fileName)
      if (pkgName !== undefined) {
        const info: ProgramFileInfo = { kind: "package", packageName: pkgName, abs: fileName }
        fileInfoByPath.set(normalized, info)
        fileInfoByPath.set(lower, info)
        continue
      }
      const rel = resolveConfinedWorkspaceFileSync(canonicalRoot, fileName)
      if (rel !== undefined) {
        const info: ProgramFileInfo = { kind: "workspace", rel, abs: fileName }
        fileInfoByPath.set(normalized, info)
        fileInfoByPath.set(lower, info)
        workspaceRelToAbs.set(rel, fileName)
      }
    }

    const lookupPath = (rawPath: string): ProgramFileInfo | undefined => {
      const normalized = posix(rawPath)
      return fileInfoByPath.get(normalized) ?? fileInfoByPath.get(normalized.toLowerCase())
    }

    const edges: Array<EvidenceEdge> = []
    const resolvedSpecifiers: Array<ResolvedSpecifierFact> = []
    const diagnostics: Array<DiagnosticFact> = []

    const pushDiag = (
      diag: {
        readonly fileName?: string | undefined
        readonly code: number
        readonly category: DiagnosticCategory
        readonly text: string
      },
      fallbackFile: string | null,
      fromSyntaxOrConfig: boolean
    ): void => {
      if (diag.category !== DiagnosticCategory.Error) return
      const mapped = diag.fileName === undefined ? undefined : lookupPath(diag.fileName)
      const file = mapped?.kind === "workspace" ? mapped.rel : fallbackFile
      diagnostics.push({
        file,
        code: diag.code,
        category: diagnosticCategoryName(diag.category),
        message: diag.text,
        resolutionRelated: isResolutionDiagnostic(diag.code, fromSyntaxOrConfig)
      })
    }

    for (const diag of program.getConfigFileParsingDiagnostics()) pushDiag(diag, null, true)
    for (const diag of program.getProgramDiagnostics()) pushDiag(diag, null, true)
    for (const diag of program.getGlobalDiagnostics()) pushDiag(diag, null, false)

    const initialFiles = new Set<string>([...options.entries, ...(options.focusFiles ?? [])])
    const queue: Array<string> = [...initialFiles].sort(byCodeUnit)
    const visited = new Set<string>()
    const enqueue = (rel: string): void => {
      if (!visited.has(rel)) queue.push(rel)
    }

    const collectTargetsFromDeclarations = (
      declarations: ReadonlyArray<{ readonly path: string }>
    ): { readonly workspace: Array<string>; readonly packages: Array<string> } => {
      const workspace = new Set<string>()
      const packages = new Set<string>()
      for (const decl of declarations) {
        const info = lookupPath(decl.path)
        if (info?.kind === "workspace") workspace.add(info.rel)
        else if (info?.kind === "package") packages.add(info.packageName)
      }
      return {
        workspace: [...workspace].sort(byCodeUnit),
        packages: [...packages].sort(byCodeUnit)
      }
    }

    while (queue.length > 0) {
      const fromRel = queue.shift()!
      if (visited.has(fromRel)) continue
      visited.add(fromRel)

      const absFile = workspaceRelToAbs.get(fromRel)
      if (absFile === undefined) continue
      const sf = program.getSourceFile(absFile)
      if (sf === undefined) continue

      const syntacticDiags = program.getSyntacticDiagnostics(sf.fileName)
      const bindDiags = program.getBindDiagnostics(sf.fileName)
      const semanticDiags = program.getSemanticDiagnostics(sf.fileName)
      for (const diag of syntacticDiags) pushDiag(diag, fromRel, true)
      for (const diag of bindDiags) pushDiag(diag, fromRel, true)
      for (const diag of semanticDiags) pushDiag(diag, fromRel, false)

      // 1. Module symbol self-augmentations (e.g. `declare module "./target.js"` in another file).
      const selfModuleSym = checker.getSymbolAtLocation(sf)
      if (selfModuleSym !== undefined) {
        const selfTargets = collectTargetsFromDeclarations(selfModuleSym.declarations)
        for (const targetRel of selfTargets.workspace) {
          if (targetRel === fromRel) continue
          edges.push({
            from: fromRel,
            to: targetRel,
            status: "resolved-file",
            kind: "compiler-augmentation",
            verifiedClosed: true
          })
          enqueue(targetRel)
        }
      }

      // 2. Triple-slash directives resolved into the program.
      const fromDir = NodePath.posix.dirname(fromRel)
      for (const ref of sf.referencedFiles) {
        const joined = posix(NodePath.posix.normalize(fromDir === "." ? ref.fileName : `${fromDir}/${ref.fileName}`))
        const directMatch = workspaceRelToAbs.has(joined)
          ? joined
          : [".ts", ".tsx", ".d.ts", ".mts", ".cts"].map((ext) => `${joined}${ext}`).find((c) =>
            workspaceRelToAbs.has(c)
          )
        if (directMatch !== undefined && directMatch !== fromRel) {
          edges.push({
            from: fromRel,
            to: directMatch,
            status: "resolved-file",
            kind: "compiler-triple-slash",
            specifier: ref.fileName,
            verifiedClosed: true
          })
          resolvedSpecifiers.push({
            from: fromRel,
            specifier: ref.fileName,
            status: "resolved-file",
            targets: [directMatch],
            verifiedClosed: true,
            source: "typescript-compiler",
            typeOnly: true
          })
          enqueue(directMatch)
        }
      }

      const missingTypes = new Set<string>()
      const missingLibs = new Set<string>()
      for (const diag of semanticDiags) {
        if (diag.code === 2688) {
          const m = /'([^']+)'/.exec(diag.text)
          if (m !== null) missingTypes.add(m[1]!)
        } else if (diag.code === 2726) {
          const m = /'([^']+)'/.exec(diag.text)
          if (m !== null) missingLibs.add(m[1]!)
        }
      }

      for (const ref of sf.typeReferenceDirectives) {
        if (missingTypes.has(ref.fileName)) continue
        const wsCandidates: Array<string> = []
        const suffixPackage = `/${ref.fileName}/`
        const suffixDts = `/${ref.fileName}.d.ts`
        for (const rel of workspaceRelToAbs.keys()) {
          if (
            rel.endsWith(`${suffixPackage}index.d.ts`) ||
            rel.endsWith(suffixDts) ||
            rel === `${ref.fileName}/index.d.ts` ||
            rel === `${ref.fileName}.d.ts`
          ) {
            wsCandidates.push(rel)
          }
        }
        if (wsCandidates.length > 0) {
          for (const targetRel of wsCandidates) {
            if (targetRel !== fromRel) {
              edges.push({
                from: fromRel,
                to: targetRel,
                status: "resolved-file",
                kind: "compiler-triple-slash",
                specifier: ref.fileName,
                verifiedClosed: true
              })
              enqueue(targetRel)
            }
          }
          resolvedSpecifiers.push({
            from: fromRel,
            specifier: ref.fileName,
            status: "resolved-file",
            targets: wsCandidates,
            verifiedClosed: true,
            source: "typescript-compiler",
            typeOnly: true
          })
        } else {
          const typesPkg = `@types/${ref.fileName}`
          const matchedPkg = [...fileInfoByPath.values()].find(
            (info): info is Extract<ProgramFileInfo, { readonly kind: "package" }> =>
              info.kind === "package" && (info.packageName === typesPkg || info.packageName === ref.fileName)
          )
          if (matchedPkg !== undefined) {
            edges.push({
              from: fromRel,
              to: matchedPkg.packageName,
              status: "package",
              kind: "compiler-triple-slash",
              specifier: ref.fileName,
              verifiedClosed: true
            })
            resolvedSpecifiers.push({
              from: fromRel,
              specifier: ref.fileName,
              status: "package",
              targets: [],
              packageName: matchedPkg.packageName,
              verifiedClosed: true,
              source: "typescript-compiler",
              typeOnly: true
            })
          }
        }
      }

      for (const ref of sf.libReferenceDirectives) {
        if (!missingLibs.has(ref.fileName)) {
          resolvedSpecifiers.push({
            from: fromRel,
            specifier: ref.fileName,
            status: "builtin",
            targets: [],
            verifiedClosed: true,
            source: "typescript-compiler",
            typeOnly: true
          })
        }
      }

      // 3. Single-pass AST collection of module specifiers and symbol reference nodes.
      interface SpecifierProbe {
        readonly node: ts.Node
        readonly specifier: string
        readonly isTypeOnly: boolean
        readonly kind: EvidenceEdgeKind
      }
      const specifierProbes: Array<SpecifierProbe> = []
      const symbolProbeNodes: Array<ts.Node> = []
      const visitedAst = new Set<ts.Node>()
      const fileIsExternalModule = hasTopLevelModuleSyntax(sf)

      const walkAst = (node: ts.Node): void => {
        if (visitedAst.has(node)) return
        visitedAst.add(node)

        if (ts.isImportDeclaration(node)) {
          const text = literalStringOf(node.moduleSpecifier)
          if (text !== undefined) {
            const clause = node.importClause
            const isTypeOnly = (node.kind as ts.SyntaxKind) === ts.SyntaxKind.JSImportDeclaration ||
              clause !== undefined && (
                  clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
                  (clause.name === undefined &&
                    clause.namedBindings !== undefined &&
                    ts.isNamedImports(clause.namedBindings) &&
                    clause.namedBindings.elements.length > 0 &&
                    clause.namedBindings.elements.every((el) => el.isTypeOnly))
                )
            specifierProbes.push({ node: node.moduleSpecifier, specifier: text, isTypeOnly, kind: "compiler-module" })
          }
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
          const text = literalStringOf(node.moduleSpecifier)
          if (text !== undefined) {
            specifierProbes.push({
              node: node.moduleSpecifier,
              specifier: text,
              isTypeOnly: node.isTypeOnly,
              kind: "compiler-module"
            })
          }
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          const text = literalStringOf(node.moduleReference.expression)
          if (text !== undefined) {
            specifierProbes.push({
              node: node.moduleReference.expression,
              specifier: text,
              isTypeOnly: node.isTypeOnly,
              kind: "compiler-module"
            })
          }
        } else if (ts.isImportTypeNode(node)) {
          if (ts.isLiteralTypeNode(node.argument)) {
            const text = literalStringOf(node.argument.literal)
            if (text !== undefined) {
              specifierProbes.push({
                node: node.argument.literal,
                specifier: text,
                isTypeOnly: true,
                kind: "compiler-jsdoc"
              })
            }
          }
        } else if (ts.isJSDocImportTag(node)) {
          const text = literalStringOf(node.moduleSpecifier)
          if (text !== undefined) {
            specifierProbes.push({
              node: node.moduleSpecifier,
              specifier: text,
              isTypeOnly: true,
              kind: "compiler-jsdoc"
            })
          }
        } else if (
          ts.isModuleDeclaration(node) &&
          fileIsExternalModule &&
          ts.isStringLiteral(node.name) &&
          !node.name.text.includes("*")
        ) {
          specifierProbes.push({
            node: node.name,
            specifier: node.name.text,
            isTypeOnly: true,
            kind: "compiler-augmentation"
          })
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] !== undefined
        ) {
          const text = literalStringOf(node.arguments[0])
          if (text !== undefined) {
            specifierProbes.push({
              node: node.arguments[0],
              specifier: text,
              isTypeOnly: false,
              kind: "compiler-module"
            })
          }
        } else if (ts.isIdentifier(node)) {
          symbolProbeNodes.push(node)
        }

        node.forEachChild(walkAst)
        // Also inspect JSDoc tags attached to statements/declarations in `.ts` files.
        if (ts.isStatement(node) || ts.isVariableDeclaration(node) || ts.isPropertySignatureDeclaration(node)) {
          for (const tag of ts.getJSDocTags(node)) walkAst(tag)
        }
      }
      walkAst(sf)

      if (specifierProbes.length > 0) {
        const resolvedSymbols = checker.getSymbolAtLocation(specifierProbes.map((probe) => probe.node))
        for (let i = 0; i < specifierProbes.length; i += 1) {
          const probe = specifierProbes[i]!
          const sym = resolvedSymbols[i]
          if (sym === undefined) continue
          const targets = collectTargetsFromDeclarations(sym.declarations)
          for (const targetRel of targets.workspace) {
            if (targetRel !== fromRel) {
              const kind: EvidenceEdgeKind = isDeclarationFilePath(targetRel) && probe.kind === "compiler-module"
                ? "compiler-augmentation"
                : probe.kind
              edges.push({
                from: fromRel,
                to: targetRel,
                status: "resolved-file",
                kind,
                specifier: probe.specifier,
                verifiedClosed: true
              })
              enqueue(targetRel)
            }
          }
          for (const pkgName of targets.packages) {
            edges.push({
              from: fromRel,
              to: pkgName,
              status: "package",
              kind: probe.kind,
              specifier: probe.specifier,
              verifiedClosed: true
            })
          }

          if (probe.isTypeOnly) {
            if (targets.workspace.length > 0) {
              resolvedSpecifiers.push({
                from: fromRel,
                specifier: probe.specifier,
                status: "resolved-file",
                targets: targets.workspace,
                verifiedClosed: true,
                source: "typescript-compiler",
                typeOnly: true
              })
            } else if (targets.packages.length > 0) {
              resolvedSpecifiers.push({
                from: fromRel,
                specifier: probe.specifier,
                status: "package",
                targets: [],
                packageName: targets.packages[0]!,
                verifiedClosed: true,
                source: "typescript-compiler",
                typeOnly: true
              })
            }
          } else {
            // Runtime value imports must resolve to a non-declaration workspace file
            // or an installed package to be considered closed at runtime; an ambient
            // `.d.ts` declaration for `virtual:*` adds a positive type edge without
            // falsely claiming runtime resolution.
            const runtimeFiles = targets.workspace.filter((file) => !isDeclarationFilePath(file))
            if (runtimeFiles.length > 0) {
              resolvedSpecifiers.push({
                from: fromRel,
                specifier: probe.specifier,
                status: "resolved-file",
                targets: targets.workspace,
                verifiedClosed: true,
                source: "typescript-compiler",
                typeOnly: false
              })
            } else if (targets.packages.length > 0) {
              resolvedSpecifiers.push({
                from: fromRel,
                specifier: probe.specifier,
                status: "package",
                targets: [],
                packageName: targets.packages[0]!,
                verifiedClosed: true,
                source: "typescript-compiler",
                typeOnly: false
              })
            }
          }
        }
      }

      if (symbolProbeNodes.length > 0) {
        const resolvedSymbols = checker.getSymbolAtLocation(symbolProbeNodes)
        const seenSymbolIds = new Set<number>()
        for (const sym of resolvedSymbols) {
          if (sym === undefined || seenSymbolIds.has(sym.id)) continue
          seenSymbolIds.add(sym.id)
          const decls: Array<{ readonly path: string }> = [...sym.declarations]
          if ((sym.flags & SymbolFlags.Alias) !== 0) {
            const aliased = checker.getAliasedSymbol(sym)
            if (!checker.isUnknownSymbol(aliased)) decls.push(...aliased.declarations)
          }
          const targets = collectTargetsFromDeclarations(decls)
          for (const targetRel of targets.workspace) {
            if (targetRel === fromRel) continue
            edges.push({
              from: fromRel,
              to: targetRel,
              status: "resolved-file",
              kind: isDeclarationFilePath(targetRel) ? "compiler-global" : "compiler-symbol",
              verifiedClosed: true
            })
            enqueue(targetRel)
          }
        }
      }
    }

    return buildModuleEvidence({
      sources: [{
        kind: "typescript-compiler",
        adapterVersion: typescriptAdapterVersion,
        compilerVersion: typescriptVersion,
        configDigest: options.configDigest,
        ...(options.tsconfig === undefined ? {} : { tsconfig: options.tsconfig })
      }],
      edges,
      resolvedSpecifiers,
      virtualModules: [],
      unprovenDynamic: [],
      diagnostics,
      globs: [],
      viteAliases: []
    })
  } finally {
    api.close()
  }
}
