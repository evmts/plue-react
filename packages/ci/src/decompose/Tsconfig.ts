/**
 * Reads `tsconfig.json` `extends` chains and verifies closed TypeScript
 * declaration boundaries from repository text without executing user code.
 *
 * Mirrors `@smthrs/build`'s `TsDeclarationBoundary` rules: follows relative
 * `extends` chains up to depth 12, rejects cycles and unreadable or external
 * configs, and fails closed whenever consumer options or upstream manifests
 * expose source files across package boundaries.
 *
 * @since 1.0.0
 */

import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { join, type Package, readObject } from "./Workspace.vibe"

/**
 * Diagnostic codes produced while reading `tsconfig.json` chains or verifying
 * closed declaration boundaries.
 *
 * @category models
 * @since 1.0.0
 */
export type TsconfigDiagnosticCode =
  | "tsc-unreadable-tsconfig"
  | "tsc-extends-too-deep"
  | "tsc-extends-cycle"
  | "tsc-unresolved-extends"
  | "tsc-invalid-tsconfig"
  | "tsc-custom-conditions"
  | "tsc-module-suffixes"
  | "tsc-boundary-source-escape"
  | "tsc-source-first-manifest"

/**
 * One diagnostic from `tsconfig` or declaration-boundary analysis.
 *
 * @category models
 * @since 1.0.0
 */
export interface TsconfigDiagnostic {
  readonly code: TsconfigDiagnosticCode
  readonly message: string
}

/**
 * One resolved layer in a `tsconfig.json` `extends` chain.
 *
 * @category models
 * @since 1.0.0
 */
export interface TsconfigLayer {
  readonly path: string
  readonly dir: string
  readonly compilerOptions: Readonly<Record<string, unknown>>
  readonly files: ReadonlyArray<string> | undefined
  readonly include: ReadonlyArray<string> | undefined
  readonly references: ReadonlyArray<string> | undefined
}

/**
 * Result of loading a `tsconfig.json` and its `extends` chain.
 *
 * @category models
 * @since 1.0.0
 */
export type TsconfigLoad =
  | { readonly ok: true; readonly layers: ReadonlyArray<TsconfigLayer> }
  | { readonly ok: false; readonly error: TsconfigDiagnostic }

/**
 * Whether upstream workspace dependencies satisfy a closed declaration
 * boundary for `declarationDeps` early cutoff.
 *
 * @category models
 * @since 1.0.0
 */
export type DeclarationBoundaryStatus =
  | { readonly eligible: true; readonly producerPackages: ReadonlyArray<string> }
  | { readonly eligible: false; readonly reasons: ReadonlyArray<TsconfigDiagnostic> }

/**
 * Pure file reader for repository-relative paths: returns file text, `null` if
 * the file exists but cannot be read, or `undefined` if absent.
 *
 * @category models
 * @since 1.0.0
 */
export type ReadRepoFile = (path: string) => string | null | undefined

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const diag = (code: TsconfigDiagnosticCode, message: string): TsconfigDiagnostic => ({ code, message })

const dirnameOf = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? "" : path.slice(0, slash)
}

/**
 * Resolves `target` relative to `baseDir` inside the repository, or returns
 * `undefined` when it is absolute, starts with `~`, or climbs above the root.
 *
 * @category paths
 * @since 1.0.0
 * @throws {never}
 */
export const resolveRepoPath = (baseDir: string, target: string): string | undefined => {
  if (target.startsWith("/") || target.startsWith("~")) return undefined
  return join(baseDir, target)
}

/**
 * Resolves a `-p`/`--project` path (or default `tsconfig.json`) inside `cwd`.
 *
 * @category paths
 * @since 1.0.0
 * @throws {never}
 */
export const resolveProjectPath = (
  cwd: string,
  project: string | undefined,
  readFile: ReadRepoFile
): string | undefined => {
  if (project === undefined) return join(cwd, "tsconfig.json")
  const resolved = resolveRepoPath(cwd, project)
  if (resolved === undefined) return undefined
  if (resolved.endsWith(".json")) return resolved
  const nested = resolved === "" ? "tsconfig.json" : `${resolved}/tsconfig.json`
  return readFile(nested) !== undefined ? nested : resolved
}

const parseStringArray = (value: unknown): ReadonlyArray<string> | undefined | "invalid" => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) return "invalid"
  return value
}

const resolveExtends = (fromDir: string, spec: string, readFile: ReadRepoFile): string | undefined => {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  const base = resolveRepoPath(fromDir, spec)
  if (base === undefined) return undefined
  const candidates = base.endsWith(".json") ? [base] : [base, `${base}.json`]
  return candidates.find((candidate) => readFile(candidate) !== undefined)
}

const loadLayers = (
  tsconfigPath: string,
  readFile: ReadRepoFile,
  seen: ReadonlySet<string>,
  depth: number
): TsconfigLoad => {
  if (depth > 12) return { ok: false, error: diag("tsc-extends-too-deep", "tsconfig extends chain exceeded depth 12") }
  if (seen.has(tsconfigPath)) {
    return { ok: false, error: diag("tsc-extends-cycle", `tsconfig extends cycle at "${tsconfigPath}"`) }
  }
  const nextSeen = new Set(seen)
  nextSeen.add(tsconfigPath)
  const raw = readFile(tsconfigPath)
  if (typeof raw !== "string") {
    return { ok: false, error: diag("tsc-unreadable-tsconfig", `tsconfig "${tsconfigPath}" is missing or unreadable`) }
  }
  const errors: Array<ParseError> = []
  const parsed: unknown = parseJsonc(raw, errors, { allowTrailingComma: true, allowEmptyContent: true })
  if (errors.length > 0 || !isRecord(parsed)) {
    return { ok: false, error: diag("tsc-unreadable-tsconfig", `tsconfig "${tsconfigPath}" is not valid JSONC`) }
  }
  const dir = dirnameOf(tsconfigPath)
  const layers: Array<TsconfigLayer> = []
  const ext = parsed["extends"]
  if (ext !== undefined) {
    const specs = typeof ext === "string"
      ? [ext]
      : Array.isArray(ext) && ext.every((item): item is string => typeof item === "string")
      ? ext
      : undefined
    if (specs === undefined) {
      return { ok: false, error: diag("tsc-invalid-tsconfig", `"extends" in "${tsconfigPath}" must be string(s)`) }
    }
    for (const spec of specs) {
      const parent = resolveExtends(dir, spec, readFile)
      if (parent === undefined) {
        return {
          ok: false,
          error: diag("tsc-unresolved-extends", `cannot resolve tsconfig extends "${spec}" from "${tsconfigPath}"`)
        }
      }
      const loaded = loadLayers(parent, readFile, nextSeen, depth + 1)
      if (!loaded.ok) return loaded
      layers.push(...loaded.layers)
    }
  }
  const rawOpts = parsed["compilerOptions"]
  if (rawOpts !== undefined && !isRecord(rawOpts)) {
    return { ok: false, error: diag("tsc-invalid-tsconfig", `"compilerOptions" in "${tsconfigPath}" must be object`) }
  }
  const files = parseStringArray(parsed["files"])
  const include = parseStringArray(parsed["include"])
  if (files === "invalid" || include === "invalid") {
    return { ok: false, error: diag("tsc-invalid-tsconfig", `"files"/"include" in "${tsconfigPath}" must be strings`) }
  }
  let references: ReadonlyArray<string> | undefined
  if (parsed["references"] !== undefined) {
    if (!Array.isArray(parsed["references"])) {
      return { ok: false, error: diag("tsc-invalid-tsconfig", `"references" in "${tsconfigPath}" must be an array`) }
    }
    const refs: Array<string> = []
    for (const entry of parsed["references"]) {
      if (!isRecord(entry) || typeof entry["path"] !== "string") {
        return {
          ok: false,
          error: diag("tsc-invalid-tsconfig", `entry in "references" of "${tsconfigPath}" is missing string "path"`)
        }
      }
      refs.push(entry["path"])
    }
    references = refs
  }
  layers.push({ path: tsconfigPath, dir, compilerOptions: rawOpts ?? {}, files, include, references })
  return { ok: true, layers }
}

/**
 * Loads `tsconfigPath` and its in-repo `extends` ancestors in base-first order.
 *
 * @category reading
 * @since 1.0.0
 * @throws {never}
 */
export const loadTsconfigChain = (tsconfigPath: string, readFile: ReadRepoFile): TsconfigLoad =>
  loadLayers(tsconfigPath, readFile, new Set(), 0)

/**
 * Extracts repository-relative `extends` file paths referenced by a JSONC
 * `tsconfig` file that exist in `files`, for preloading `extends` chains.
 *
 * @category reading
 * @since 1.0.0
 * @throws {never}
 */
export const extendsTargetsOf = (
  tsconfigPath: string,
  content: string,
  files: ReadonlySet<string>
): ReadonlyArray<string> => {
  const errors: Array<ParseError> = []
  const parsed: unknown = parseJsonc(content, errors, { allowTrailingComma: true, allowEmptyContent: true })
  if (errors.length > 0 || !isRecord(parsed)) return []
  const ext = parsed["extends"]
  const specs = typeof ext === "string"
    ? [ext]
    : Array.isArray(ext)
    ? ext.filter((item): item is string => typeof item === "string")
    : []
  const dir = dirnameOf(tsconfigPath)
  const targets: Array<string> = []
  for (const spec of specs) {
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue
    const base = resolveRepoPath(dir, spec)
    if (base === undefined) continue
    const candidate = base.endsWith(".json") || files.has(base) ? base : `${base}.json`
    if (files.has(candidate)) targets.push(candidate)
  }
  return targets
}

const sourceCodeExtension = /\.(?:[cm]?ts|tsx|vibex?)$/i
const declarationExtension = /\.d\.[cm]?ts$/i

const isSourceTarget = (value: string): boolean => sourceCodeExtension.test(value) && !declarationExtension.test(value)

const collectManifestTargets = (value: unknown, out: Array<string>, depth: number): void => {
  if (depth > 8) return
  if (typeof value === "string") {
    out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectManifestTargets(item, out, depth + 1)
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectManifestTargets(item, out, depth + 1)
  }
}

const isSourceFirstPackage = (pkg: Package, readFile: ReadRepoFile): string | undefined => {
  const manifestPath = `${pkg.directory}/package.json`
  const text = readFile(manifestPath)
  const parsed = typeof text === "string" ? readObject(text) : undefined
  if (parsed === undefined) return `${pkg.name} manifest "${manifestPath}" is unreadable`
  const targets: Array<string> = []
  for (const field of ["main", "module", "types", "typings", "exports"]) {
    if (field in parsed) collectManifestTargets(parsed[field], targets, 0)
  }
  const source = targets.find(isSourceTarget)
  return source === undefined ? undefined : `${pkg.name} exposes source entry "${source}"`
}

const stripWildcard = (pattern: string): string => {
  const wildcard = pattern.search(/[*?[\]{}]/)
  if (wildcard < 0) return pattern
  const prefix = pattern.slice(0, wildcard)
  const slash = prefix.lastIndexOf("/")
  return slash < 0 ? "." : prefix.slice(0, slash)
}

const touchesUpstream = (
  baseDir: string,
  rawPattern: string,
  upstream: ReadonlyArray<Package>,
  isGlob: boolean,
  configDir: string
): string | undefined => {
  const expanded = rawPattern.replaceAll("${configDir}", ".")
  const part = isGlob ? stripWildcard(expanded) : expanded
  const resolved = resolveRepoPath(rawPattern.startsWith("${configDir}") ? configDir : baseDir, part)
  if (resolved === undefined) return `${rawPattern} -> outside-repo`
  for (const pkg of upstream) {
    const insidePkg = resolved === pkg.directory || resolved.startsWith(`${pkg.directory}/`)
    const coversPkg = isGlob && (resolved === "" || pkg.directory.startsWith(`${resolved}/`))
    if (insidePkg || coversPkg) return `${rawPattern} -> ${pkg.directory}`
  }
  return undefined
}

const recordEscape = (
  reasons: Array<TsconfigDiagnostic>,
  layerPath: string,
  field: string,
  hit: string | undefined
): void => {
  if (hit !== undefined) {
    reasons.push(diag("tsc-boundary-source-escape", `${field} in "${layerPath}" reaches upstream (${hit})`))
  }
}

/**
 * Verifies whether a consumer `tsconfig` chain and its upstream workspace
 * packages satisfy a closed declaration boundary suitable for
 * `declarationDeps` early cutoff.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const checkDeclarationBoundary = (
  layers: ReadonlyArray<TsconfigLayer>,
  upstream: ReadonlyArray<Package>,
  readFile: ReadRepoFile
): DeclarationBoundaryStatus => {
  const configDir = layers.at(-1)?.dir ?? ""
  const reasons: Array<TsconfigDiagnostic> = []
  for (const layer of layers) {
    const conditions = layer.compilerOptions["customConditions"]
    if (Array.isArray(conditions) && conditions.length > 0) {
      reasons.push(diag("tsc-custom-conditions", `customConditions in "${layer.path}" can resolve source entrypoints`))
    }
    const suffixes = layer.compilerOptions["moduleSuffixes"]
    if (Array.isArray(suffixes) && suffixes.length > 0) {
      reasons.push(diag("tsc-module-suffixes", `moduleSuffixes in "${layer.path}" changes module resolution`))
    }
    if (upstream.length === 0) continue
    const baseUrl = layer.compilerOptions["baseUrl"]
    const pathBase = typeof baseUrl === "string"
      ? resolveRepoPath(
        baseUrl.startsWith("${configDir}") ? configDir : layer.dir,
        baseUrl.replaceAll("${configDir}", ".")
      ) ?? layer.dir
      : layer.dir
    if (typeof baseUrl === "string") {
      recordEscape(reasons, layer.path, "baseUrl", touchesUpstream(layer.dir, baseUrl, upstream, true, configDir))
    }
    const paths = layer.compilerOptions["paths"]
    if (isRecord(paths)) {
      for (const mapping of Object.values(paths)) {
        if (!Array.isArray(mapping)) continue
        for (const target of mapping) {
          if (typeof target !== "string") continue
          recordEscape(reasons, layer.path, "paths", touchesUpstream(pathBase, target, upstream, true, configDir))
        }
      }
    }
    for (const field of ["rootDirs", "typeRoots"] as const) {
      const entries = layer.compilerOptions[field]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (typeof entry !== "string") continue
        recordEscape(reasons, layer.path, field, touchesUpstream(layer.dir, entry, upstream, true, configDir))
      }
    }
    for (const file of layer.files ?? []) {
      recordEscape(reasons, layer.path, "files", touchesUpstream(layer.dir, file, upstream, false, configDir))
    }
    for (const pattern of layer.include ?? []) {
      recordEscape(reasons, layer.path, "include", touchesUpstream(layer.dir, pattern, upstream, true, configDir))
    }
  }
  for (const pkg of upstream) {
    const sourceFirst = isSourceFirstPackage(pkg, readFile)
    if (sourceFirst !== undefined) reasons.push(diag("tsc-source-first-manifest", sourceFirst))
  }
  if (reasons.length > 0) return { eligible: false, reasons }
  return { eligible: true, producerPackages: upstream.map((pkg) => pkg.name) }
}
