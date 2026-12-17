/**
 * Consumer and producer `tsconfig`/input boundary verifiers for TypeScript
 * closed declaration units.
 *
 * Ensures early cutoff activates only when BOTH sides honor a strict
 * declaration boundary:
 * - Producer and consumer `tsconfig` chains do not enable `incremental`,
 *   `composite`, or `tsBuildInfoFile`.
 * - Consumer targets expose no producer source or JS files through declared
 *   inputs, symlinks, non-declaration dependencies, or effective `tsconfig`
 *   (`extends`, `baseUrl`, `paths`, `rootDirs`, `typeRoots`, `files`,
 *   `include`, `references`, `customConditions`, `moduleSuffixes`,
 *   `vibe.sidecarDir`).
 *
 * Every uncertain or malformed case fails closed so source-first consumers
 * stay conservative.
 *
 * @since 1.0.0
 * @private
 */

import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import * as Fs from "node:fs"
import * as NodePath from "node:path"
import {
  containedRelative,
  hashInjective,
  inspectProducerManifest,
  isDeclarationFile,
  isSourceCodeTarget,
  isWithinDir,
  type ManifestInspection,
  normalizeWorkspaceRel,
  stripWildcardTail
} from "./TsDeclarationManifest.ts"

export {
  containedRelative,
  hashInjective,
  inspectProducerManifest,
  isDeclarationFile,
  isSourceCodeTarget,
  isWithinDir,
  type ManifestInspection,
  normalizeWorkspaceRel
}

/**
 * Scope of one closed declaration producer package.
 *
 * @category models
 * @since 1.0.0
 */
export interface ProducerScope {
  readonly label: string
  readonly packageDir: string
  readonly outDirs: ReadonlyArray<string>
  readonly manifestPath: string | undefined
}

/**
 * Verdict from verifying whether a producer or consumer honors a closed
 * declaration boundary.
 *
 * @category models
 * @since 1.0.0
 */
export type BoundaryVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

interface ParsedTsconfigLayer {
  readonly dirAbs: string
  readonly compilerOptions: Record<string, unknown>
  readonly vibe: Record<string, unknown> | undefined
  readonly files: ReadonlyArray<string> | undefined
  readonly include: ReadonlyArray<string> | undefined
  readonly references: ReadonlyArray<string> | undefined
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseTsconfigObject = (workspaceRoot: string, absPath: string): Record<string, unknown> | undefined => {
  let realRoot: string
  let realFile: string
  try {
    realRoot = Fs.realpathSync(workspaceRoot)
    realFile = Fs.realpathSync(absPath)
    if (!Fs.statSync(realFile).isFile()) return undefined
  } catch {
    return undefined
  }
  if (containedRelative(realRoot, realFile) === undefined) return undefined
  let text: string
  try {
    text = Fs.readFileSync(realFile, "utf8")
  } catch {
    return undefined
  }
  const errors: Array<ParseError> = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, allowEmptyContent: true })
  if (errors.length > 0 || !isPlainObject(parsed)) return undefined
  return parsed
}

const resolveExtendsAbs = (workspaceRoot: string, fromDirAbs: string, spec: string): string | undefined => {
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const raw = NodePath.resolve(fromDirAbs, spec)
    for (const candidate of raw.endsWith(".json") ? [raw] : [raw, `${raw}.json`]) {
      if (containedRelative(workspaceRoot, candidate) !== undefined && Fs.existsSync(candidate)) return candidate
    }
    return undefined
  }
  let current = fromDirAbs
  for (let steps = 0; steps < 32; steps += 1) {
    const nmBase = NodePath.resolve(current, "node_modules", spec)
    for (const candidate of nmBase.endsWith(".json") ? [nmBase] : [nmBase, `${nmBase}.json`]) {
      if (containedRelative(workspaceRoot, candidate) !== undefined && Fs.existsSync(candidate)) return candidate
    }
    if (containedRelative(workspaceRoot, current) === "") break
    const parent = NodePath.dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

const loadTsconfigLayers = (
  workspaceRoot: string,
  tsconfigAbs: string,
  prefix: "producer" | "consumer",
  seen: Set<string>,
  depth: number
): { readonly ok: true; readonly layers: Array<ParsedTsconfigLayer> } | {
  readonly ok: false
  readonly reason: string
} => {
  if (depth > 12) return { ok: false, reason: `${prefix}-tsconfig-extends-too-deep` }
  if (seen.has(tsconfigAbs)) return { ok: false, reason: `${prefix}-tsconfig-extends-cycle` }
  seen.add(tsconfigAbs)
  const parsed = parseTsconfigObject(workspaceRoot, tsconfigAbs)
  if (parsed === undefined) return { ok: false, reason: `${prefix}-tsconfig-unreadable` }
  const dirAbs = NodePath.dirname(tsconfigAbs)
  const layers: Array<ParsedTsconfigLayer> = []
  const ext = parsed["extends"]
  if (ext !== undefined) {
    const specs: ReadonlyArray<string> | undefined = typeof ext === "string"
      ? [ext]
      : Array.isArray(ext) && ext.every((item): item is string => typeof item === "string")
      ? ext
      : undefined
    if (specs === undefined) return { ok: false, reason: `${prefix}-tsconfig-invalid-extends` }
    for (const spec of specs) {
      const parentAbs = resolveExtendsAbs(workspaceRoot, dirAbs, spec)
      if (parentAbs === undefined) return { ok: false, reason: `${prefix}-tsconfig-unresolved-extends:${spec}` }
      const parentLayers = loadTsconfigLayers(workspaceRoot, parentAbs, prefix, seen, depth + 1)
      if (!parentLayers.ok) return parentLayers
      layers.push(...parentLayers.layers)
    }
  }
  const rawOpts = parsed["compilerOptions"]
  if (rawOpts !== undefined && !isPlainObject(rawOpts)) {
    return { ok: false, reason: `${prefix}-tsconfig-invalid-compilerOptions` }
  }
  const compilerOptions = rawOpts ?? {}
  const rawVibe = parsed["vibe"]
  if (rawVibe !== undefined && !isPlainObject(rawVibe)) {
    return { ok: false, reason: `${prefix}-tsconfig-invalid-vibe` }
  }
  const parseStringArray = (value: unknown): ReadonlyArray<string> | undefined | "invalid" => {
    if (value === undefined) return undefined
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) return "invalid"
    return value
  }
  const files = parseStringArray(parsed["files"])
  if (files === "invalid") return { ok: false, reason: `${prefix}-tsconfig-invalid-files` }
  const include = parseStringArray(parsed["include"])
  if (include === "invalid") return { ok: false, reason: `${prefix}-tsconfig-invalid-include` }
  let references: ReadonlyArray<string> | undefined
  if (parsed["references"] !== undefined) {
    if (!Array.isArray(parsed["references"])) return { ok: false, reason: `${prefix}-tsconfig-invalid-references` }
    const refList: Array<string> = []
    for (const entry of parsed["references"]) {
      if (!isPlainObject(entry) || typeof entry["path"] !== "string") {
        return { ok: false, reason: `${prefix}-tsconfig-invalid-references` }
      }
      refList.push(entry["path"])
    }
    references = refList
  }
  layers.push({ dirAbs, compilerOptions, vibe: rawVibe, files, include, references })
  return { ok: true, layers }
}

const expandConfigDir = (pattern: string, configDirAbs: string): string =>
  pattern.replaceAll("${configDir}", configDirAbs)

const pathTouchesProducerSource = (
  workspaceRoot: string,
  baseDirAbs: string,
  configDirAbs: string,
  pattern: string,
  scopes: ReadonlyArray<ProducerScope>,
  isDirectoryOrGlob: boolean
): string | undefined => {
  const expanded = expandConfigDir(pattern, configDirAbs)
  const staticPart = isDirectoryOrGlob ? stripWildcardTail(expanded) : expanded
  const rel = containedRelative(workspaceRoot, NodePath.resolve(baseDirAbs, staticPart))
  if (rel === undefined) return undefined
  for (const scope of scopes) {
    const insideOut = scope.outDirs.some((outDir) => isWithinDir(rel, outDir))
    if (insideOut) {
      if (isSourceCodeTarget(pattern)) return `${pattern}->${rel}`
      continue
    }
    if (isWithinDir(rel, scope.packageDir)) {
      if (rel !== scope.manifestPath) return `${pattern}->${rel}`
    } else if (isDirectoryOrGlob && isWithinDir(scope.packageDir, rel)) {
      return `${pattern}->${rel}`
    }
  }
  return undefined
}

const hasIncrementalBuildInfo = (layers: ReadonlyArray<ParsedTsconfigLayer>): string | undefined => {
  let incremental: unknown
  let composite: unknown
  let tsBuildInfoFile: unknown
  for (const layer of layers) {
    if ("incremental" in layer.compilerOptions) incremental = layer.compilerOptions["incremental"]
    if ("composite" in layer.compilerOptions) composite = layer.compilerOptions["composite"]
    if ("tsBuildInfoFile" in layer.compilerOptions) tsBuildInfoFile = layer.compilerOptions["tsBuildInfoFile"]
  }
  if (incremental === true) return "incremental"
  if (composite === true) return "composite"
  if (typeof tsBuildInfoFile === "string" && tsBuildInfoFile.length > 0) return "tsBuildInfoFile"
  return undefined
}

const hasDeclarationEmit = (layers: ReadonlyArray<ParsedTsconfigLayer>): boolean => {
  let declaration: unknown
  let emitDeclarationOnly: unknown
  for (const layer of layers) {
    if ("declaration" in layer.compilerOptions) declaration = layer.compilerOptions["declaration"]
    if ("emitDeclarationOnly" in layer.compilerOptions) {
      emitDeclarationOnly = layer.compilerOptions["emitDeclarationOnly"]
    }
  }
  return declaration === true || emitDeclarationOnly === true
}

/**
 * Verifies a producer's `tsconfig` chain does not enable incremental or
 * composite build info outside the closed declaration boundary, and optionally
 * verifies declaration emission is enabled (`declaration` or
 * `emitDeclarationOnly`).
 *
 * @category declarations
 * @since 1.0.0
 */
export const inspectProducerTsconfig = (
  workspaceRoot: string,
  producerTsconfigRel: string | undefined,
  options?: { readonly requireDeclaration?: boolean | undefined } | undefined
): BoundaryVerdict => {
  if (producerTsconfigRel === undefined) return { ok: true }
  const tsconfigAbs = NodePath.join(workspaceRoot, normalizeWorkspaceRel(producerTsconfigRel))
  const loaded = loadTsconfigLayers(workspaceRoot, tsconfigAbs, "producer", new Set(), 0)
  if (!loaded.ok) return loaded
  const buildInfo = hasIncrementalBuildInfo(loaded.layers)
  if (buildInfo !== undefined) return { ok: false, reason: `producer-tsconfig-${buildInfo}` }
  if (options?.requireDeclaration === true && !hasDeclarationEmit(loaded.layers)) {
    return { ok: false, reason: "producer-tsconfig-no-declaration-emit" }
  }
  return { ok: true }
}

/**
 * Verifies that a consumer target strictly honors the closed declaration
 * boundary of a producer unit.
 *
 * @category declarations
 * @since 1.0.0
 */
export const verifyConsumerDeclarationBoundary = (options: {
  readonly workspaceRoot: string
  readonly consumerTsconfigRel: string | undefined
  readonly consumerExposedPaths: ReadonlyArray<string>
  readonly consumerExposedDirs?: ReadonlyArray<string> | undefined
  readonly consumerExposedLinks?: ReadonlyArray<{ readonly path: string; readonly target: string }> | undefined
  readonly runtimeDepLabels: ReadonlySet<string>
  readonly unit: {
    readonly closed: boolean
    readonly reason: string | undefined
    readonly transitiveProducerLabels: ReadonlyArray<string>
    readonly producerScopes: ReadonlyArray<ProducerScope>
  }
}): BoundaryVerdict => {
  const { unit } = options
  if (!unit.closed) return { ok: false, reason: unit.reason ?? "producer-unit-not-closed" }
  for (const producerLabel of unit.transitiveProducerLabels) {
    if (options.runtimeDepLabels.has(producerLabel)) {
      return { ok: false, reason: `producer-also-runtime-dependency:${producerLabel}` }
    }
  }
  for (const rawPath of options.consumerExposedPaths) {
    const exposed = normalizeWorkspaceRel(rawPath)
    for (const scope of unit.producerScopes) {
      if (!isWithinDir(exposed, scope.packageDir)) continue
      const allowed = exposed === scope.manifestPath ||
        (scope.outDirs.some((outDir) => isWithinDir(exposed, outDir)) && isDeclarationFile(exposed))
      if (!allowed) return { ok: false, reason: `consumer-exposes-producer-source:${exposed}` }
    }
  }
  for (const rawDir of options.consumerExposedDirs ?? []) {
    const exposedDir = normalizeWorkspaceRel(rawDir)
    for (const scope of unit.producerScopes) {
      if (isWithinDir(exposedDir, scope.packageDir) || isWithinDir(scope.packageDir, exposedDir)) {
        return { ok: false, reason: `consumer-exposes-producer-dir:${exposedDir}` }
      }
    }
  }
  for (const link of options.consumerExposedLinks ?? []) {
    const linkPath = normalizeWorkspaceRel(link.path)
    const linkDirAbs = NodePath.dirname(NodePath.join(options.workspaceRoot, linkPath))
    const resolved = containedRelative(options.workspaceRoot, NodePath.resolve(linkDirAbs, link.target))
    for (const scope of unit.producerScopes) {
      if (isWithinDir(linkPath, scope.packageDir)) {
        return { ok: false, reason: `consumer-exposes-producer-link:${linkPath}` }
      }
      if (
        resolved !== undefined &&
        (isWithinDir(resolved, scope.packageDir) || isWithinDir(scope.packageDir, resolved))
      ) {
        return { ok: false, reason: `consumer-exposes-producer-link-target:${linkPath}->${resolved}` }
      }
    }
  }
  if (options.consumerTsconfigRel === undefined) return { ok: false, reason: "consumer-missing-tsconfig" }
  const tsconfigAbs = NodePath.join(options.workspaceRoot, normalizeWorkspaceRel(options.consumerTsconfigRel))
  const loaded = loadTsconfigLayers(options.workspaceRoot, tsconfigAbs, "consumer", new Set(), 0)
  if (!loaded.ok) return loaded
  const buildInfo = hasIncrementalBuildInfo(loaded.layers)
  if (buildInfo !== undefined) return { ok: false, reason: `consumer-tsconfig-${buildInfo}` }

  const childDirAbs = NodePath.dirname(tsconfigAbs)
  let customConditions: ReadonlyArray<unknown> = []
  let moduleSuffixes: ReadonlyArray<string> | undefined
  let effectiveBaseUrlAbs: string | undefined
  let effectivePaths:
    | { readonly baseAbs: string; readonly configDirAbs: string; readonly map: Record<string, unknown> }
    | undefined
  let effectiveRootDirs: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined
  let effectiveTypeRoots: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined
  let effectiveSidecarDir: { readonly dirAbs: string; readonly path: string } | undefined
  let effectiveFiles: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined
  let effectiveInclude: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined
  let effectiveReferences: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined

  for (const layer of loaded.layers) {
    const opts = layer.compilerOptions
    if ("customConditions" in opts && opts["customConditions"] !== undefined) {
      if (!Array.isArray(opts["customConditions"])) {
        return { ok: false, reason: "consumer-tsconfig-invalid-customConditions" }
      }
      customConditions = opts["customConditions"]
    }
    if ("moduleSuffixes" in opts && opts["moduleSuffixes"] !== undefined) {
      const raw = opts["moduleSuffixes"]
      if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === "string")) {
        return { ok: false, reason: "consumer-tsconfig-invalid-moduleSuffixes" }
      }
      moduleSuffixes = raw
    }
    if ("baseUrl" in opts && opts["baseUrl"] !== undefined) {
      if (typeof opts["baseUrl"] !== "string") return { ok: false, reason: "consumer-tsconfig-invalid-baseUrl" }
      effectiveBaseUrlAbs = NodePath.resolve(layer.dirAbs, expandConfigDir(opts["baseUrl"], childDirAbs))
    }
    if ("paths" in opts && opts["paths"] !== undefined) {
      if (!isPlainObject(opts["paths"])) return { ok: false, reason: "consumer-tsconfig-invalid-paths" }
      effectivePaths = { baseAbs: effectiveBaseUrlAbs ?? layer.dirAbs, configDirAbs: childDirAbs, map: opts["paths"] }
    }
    if ("rootDirs" in opts && opts["rootDirs"] !== undefined) {
      const raw = opts["rootDirs"]
      if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === "string")) {
        return { ok: false, reason: "consumer-tsconfig-invalid-rootDirs" }
      }
      effectiveRootDirs = { dirAbs: layer.dirAbs, list: raw }
    }
    if ("typeRoots" in opts && opts["typeRoots"] !== undefined) {
      const raw = opts["typeRoots"]
      if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === "string")) {
        return { ok: false, reason: "consumer-tsconfig-invalid-typeRoots" }
      }
      effectiveTypeRoots = { dirAbs: layer.dirAbs, list: raw }
    }
    if (layer.vibe !== undefined && "sidecarDir" in layer.vibe && layer.vibe["sidecarDir"] !== undefined) {
      if (typeof layer.vibe["sidecarDir"] !== "string") {
        return { ok: false, reason: "consumer-tsconfig-invalid-sidecarDir" }
      }
      effectiveSidecarDir = { dirAbs: layer.dirAbs, path: layer.vibe["sidecarDir"] }
    }
    if (layer.files !== undefined) effectiveFiles = { dirAbs: layer.dirAbs, list: layer.files }
    if (layer.include !== undefined) effectiveInclude = { dirAbs: layer.dirAbs, list: layer.include }
    if (layer.references !== undefined) effectiveReferences = { dirAbs: layer.dirAbs, list: layer.references }
  }

  if (customConditions.length > 0) return { ok: false, reason: "consumer-tsconfig-custom-conditions" }
  if (moduleSuffixes !== undefined && moduleSuffixes.some((suffix) => suffix !== "")) {
    return { ok: false, reason: "consumer-tsconfig-module-suffixes" }
  }
  if (effectiveBaseUrlAbs !== undefined) {
    const baseLeak = pathTouchesProducerSource(
      options.workspaceRoot,
      effectiveBaseUrlAbs,
      childDirAbs,
      ".",
      unit.producerScopes,
      true
    )
    if (baseLeak !== undefined) return { ok: false, reason: `consumer-tsconfig-baseUrl-escape:${baseLeak}` }
  }
  if (effectivePaths !== undefined) {
    const baseAbs = effectiveBaseUrlAbs ?? effectivePaths.baseAbs
    for (const targets of Object.values(effectivePaths.map)) {
      if (!Array.isArray(targets) || !targets.every((item): item is string => typeof item === "string")) {
        return { ok: false, reason: "consumer-tsconfig-invalid-paths" }
      }
      for (const target of targets) {
        const leak = pathTouchesProducerSource(
          options.workspaceRoot,
          baseAbs,
          effectivePaths.configDirAbs,
          target,
          unit.producerScopes,
          target.includes("*")
        )
        if (leak !== undefined) return { ok: false, reason: `consumer-tsconfig-paths-escape:${leak}` }
      }
    }
  }
  const checkList = (
    list: { readonly dirAbs: string; readonly list: ReadonlyArray<string> } | undefined,
    kind: string,
    isDirectoryOrGlob: boolean
  ): BoundaryVerdict | undefined => {
    if (list === undefined) return undefined
    for (const entry of list.list) {
      const leak = pathTouchesProducerSource(
        options.workspaceRoot,
        list.dirAbs,
        childDirAbs,
        entry,
        unit.producerScopes,
        isDirectoryOrGlob
      )
      if (leak !== undefined) return { ok: false, reason: `consumer-tsconfig-${kind}-escape:${leak}` }
    }
    return undefined
  }
  const rootDirsFail = checkList(effectiveRootDirs, "rootDirs", true)
  if (rootDirsFail !== undefined) return rootDirsFail
  const typeRootsFail = checkList(effectiveTypeRoots, "typeRoots", true)
  if (typeRootsFail !== undefined) return typeRootsFail
  if (effectiveSidecarDir !== undefined) {
    const sidecarLeak = pathTouchesProducerSource(
      options.workspaceRoot,
      effectiveSidecarDir.dirAbs,
      childDirAbs,
      effectiveSidecarDir.path,
      unit.producerScopes,
      true
    )
    if (sidecarLeak !== undefined) return { ok: false, reason: `consumer-tsconfig-sidecarDir-escape:${sidecarLeak}` }
  }
  const filesFail = checkList(effectiveFiles, "files", false)
  if (filesFail !== undefined) return filesFail
  if (effectiveFiles === undefined && effectiveInclude === undefined) {
    const defaultLeak = pathTouchesProducerSource(
      options.workspaceRoot,
      childDirAbs,
      childDirAbs,
      "**/*",
      unit.producerScopes,
      true
    )
    if (defaultLeak !== undefined) {
      return { ok: false, reason: `consumer-tsconfig-default-include-escape:${defaultLeak}` }
    }
  }
  const includeFail = checkList(effectiveInclude, "include", true)
  if (includeFail !== undefined) return includeFail
  const refsFail = checkList(effectiveReferences, "references", true)
  if (refsFail !== undefined) return refsFail
  return { ok: true }
}
