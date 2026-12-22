/**
 * Syntax-only import resolution and transitive closure over workspace files.
 *
 * The resolver parses TypeScript and JavaScript modules with the installed
 * `typescript` API — no type checking, no emit — extracts their import,
 * export-from, require, and dynamic-import specifiers, and resolves each one
 * against the workspace: relative paths with extension probing (`.js` maps to
 * its TypeScript sibling), `tsconfig.json` `baseUrl`/`paths`, and node_modules
 * specifiers validated through `package.json` `exports`/`main` to a
 * package-level node, never into the package. Local package `#imports` targets
 * join the file closure together with their controlling manifest. Every row outcome is explicit:
 * `resolved-file`, `package`, `builtin`, `unresolved`, or `dynamic`.
 *
 * A closure is a breadth-first walk over rows from a set of entry files. Its
 * result is the sorted `(path, digest)` reachable file set, the sorted
 * imported package set, and the unresolved and dynamic rows carried
 * explicitly so consumers can fail closed on them.
 *
 * Per-file parse rows are cached in the existing {@link Cache.CacheStore},
 * keyed on file digest, resolver-config digest, and the resolver
 * implementation fingerprint. A cached row elides parsing only: specifier
 * resolution re-runs against the current tree on every closure, because
 * resolution depends on neighbouring files a content digest cannot see
 * (creating `b.ts` changes what `./b` means without touching the importer).
 * Directory listings are read once per closure, so revalidation stays cheap;
 * exact-name membership in the listing decides existence, so a
 * case-insensitive filesystem cannot resolve a specifier Linux would refuse.
 *
 * The two layers at the bottom implement the resolver actions declared in
 * `@smthrs/targets/Compose`: {@link ImportClosureLive} executes
 * `S.ImportClosure` and {@link CheckFilesDifferenceLive} executes
 * `S.Test({expect: S.Files.difference(..), toBe: "empty"})`.
 *
 * @since 0.1.0
 */

import type { Action, FlowRuntime } from "@smthrs/flow"
import * as Compose from "@smthrs/targets/Compose"
import { failureMessage } from "@smthrs/targets/GeneratedFile"
import * as Input from "@smthrs/targets/Input"
import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { parse as parseJsonc, type ParseError, printParseErrorCode } from "jsonc-parser"
import { Minimatch } from "minimatch"
import type { Dirent } from "node:fs"
import * as NodeFs from "node:fs/promises"
import { isBuiltin } from "node:module"
import * as NodePath from "node:path"
import { version as typescriptVersion } from "typescript-7"
import * as ts from "typescript-7/unstable/ast"
import type { CachedResult, CacheStore } from "./Cache.ts"
import * as CompilerInputs from "./internal/CompilerInputs.ts"
import { jsExtensionSiblings } from "./internal/js-extension-siblings.js"
import * as ModuleEvidence from "./internal/ModuleEvidence.ts"
import { parseModule, parseModules, syntaxExtension } from "./internal/ParseModule.ts"
import * as Path from "./internal/Path.ts"
import { byCodeUnit, posix, sha256Hex as sha256 } from "./internal/Text.ts"
import { isWorkspaceFileName } from "./internal/WorkspaceFiles.ts"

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
 * Identity of this resolver implementation, combined with the compiler version into
 * every resolver-config digest. Bump the trailing number whenever extraction,
 * probing order, or row shape changes behaviour, so stale rows can never
 * answer for a different algorithm.
 *
 * @category constants
 * @since 0.1.0
 */
export const implementationFingerprint = "smthrs-resolver/7"

/**
 * Schema version of stored syntax-extraction rows. Included in every
 * resolver-config digest so schema updates invalidate cached rows.
 *
 * @category constants
 * @since 1.0.0
 */
export const rowSchemaVersion = 2

/**
 * Cache target name for memoized TypeScript compiler evidence records.
 *
 * @category constants
 * @since 1.0.0
 */
export const compilerEvidenceCacheTarget = "TypeScriptCompilerEvidence"

/**
 * Maximum files one closure may reach before it refuses loudly.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumClosureFiles = 200_000

/**
 * Maximum bytes of one module admitted to the parser.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumModuleBytes = 8 * 1024 * 1024

/** Bound kept of a dynamic import's expression text in a row. */
const dynamicTextLimit = 200

/**
 * Extensions whose files are parsed for specifiers. A VibeLang `.vibe` module
 * imports with TypeScript's syntax and parses as TypeScript.
 */
const scannableExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe"])

/** Extension probe order for extensionless specifiers, the compiler's order. */
const probeExtensions = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json"] as const

/** Index files probed inside a directory specifier, in order. */
const indexNames = ["index.ts", "index.tsx", "index.d.ts", "index.js", "index.jsx"] as const

/**
 * The outcome of resolving one specifier.
 *
 * @category models
 * @since 0.1.0
 */
export type EdgeStatus = "resolved-file" | "package" | "builtin" | "unresolved" | "dynamic"

/**
 * One resolved specifier row: the specifier as written, its status, the
 * workspace-relative file it resolved to when `resolved-file`, and the
 * package-level name when `package`.
 *
 * @category models
 * @since 0.1.0
 */
export interface RowEdge {
  readonly specifier: string
  readonly status: EdgeStatus
  readonly resolved?: string | undefined
  readonly packageName?: string | undefined
}

/**
 * Syntax classification of one extracted dependency site.
 *
 * @category models
 * @since 1.0.0
 */
export type ExtractedImportMode =
  | "require"
  | "reference"
  | "import-type"
  | "augmentation"
  | "triple-slash-path"
  | "triple-slash-types"
  | "triple-slash-lib"
  | "glob"
  | "resolve"

/**
 * One extracted import site: the specifier text for a static site, the
 * bounded expression text for a dynamic one.
 *
 * @category models
 * @since 0.1.0
 */
export interface ExtractedImport {
  readonly specifier: string
  readonly dynamic: boolean
  /**
   * Require sites select CommonJS imports-map conditions. A reference site is
   * `new URL(path, import.meta.url)`: the module names a file beside itself
   * without importing it. A closure follows reference sites only when asked.
   * Additional modes identify import types, module augmentations, triple-slash
   * directives, `import.meta.glob`, and `import.meta.resolve`.
   */
  readonly mode?: ExtractedImportMode | undefined
  /** Explicit resolution-mode override from import attributes or triple-slash directives. */
  readonly resolutionMode?: "import" | "require" | undefined
  /** Static relative glob patterns (including `!` exclusions) for `import.meta.glob`. */
  readonly globPatterns?: ReadonlyArray<string> | undefined
}

/**
 * A resolver row for one file: content digest plus every resolved specifier.
 *
 * @category models
 * @since 0.1.0
 */
export interface FileRow {
  readonly path: string
  readonly digest: string
  readonly edges: ReadonlyArray<RowEdge>
}

/** JSON with sorted object keys, so digests never depend on insertion order. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry
    const record = entry as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = record[key]
    }
    return sorted
  })

/**
 * A resolver-configuration error: the tsconfig chain could not be read or
 * used, or an anchored entry lies outside the workspace.
 *
 * @category errors
 * @since 0.1.0
 */
export class ResolverConfigError extends Data.TaggedError("smithers-build/ResolverConfigError")<{
  /** Which part of the configuration refused. */
  readonly reason: "outside_workspace" | "extends_too_deep" | "unreadable" | "invalid" | "unsupported"
  readonly message: string
}> {
  constructor(reason: ResolverConfigError["reason"], message: string) {
    super({ reason, message })
  }
}

/**
 * The loaded resolver configuration one closure resolves under.
 *
 * `baseUrl` and `paths` are workspace-relative; `sources` records the
 * tsconfig chain that produced them; `configDigest` keys rows together with
 * each file's content digest and covers the implementation fingerprint, the
 * TypeScript version, probing order, and the chain's exact bytes. Row keys
 * further include the nearest package manifest's path and exact byte digest.
 *
 * @category models
 * @since 0.1.0
 */
export interface ResolverConfig {
  readonly workspaceRoot: string
  readonly configDigest: string
  readonly tsconfigPath?: string | undefined
  readonly baseUrl: string | undefined
  readonly paths: ReadonlyArray<{ readonly pattern: string; readonly targets: ReadonlyArray<string> }>
  readonly sources: ReadonlyArray<{ readonly path: string; readonly digest: string }>
  readonly typeRoots?: ReadonlyArray<string> | undefined
  readonly rootDirs?: ReadonlyArray<string> | undefined
  readonly moduleSuffixes?: ReadonlyArray<string> | undefined
  readonly customConditions?: ReadonlyArray<string> | undefined
}

interface TsconfigLayer {
  readonly directory: string
  readonly compilerOptions: Record<string, unknown>
}

const workspaceRelative = (workspaceRoot: string, absolute: string, what: string): string => {
  const relative = Path.containedRelative(workspaceRoot, absolute)
  if (relative === undefined) {
    throw new ResolverConfigError("outside_workspace", `${what} resolves outside the workspace: ${absolute}`)
  }
  return posix(relative)
}

/** Reads bounded text and hashes its exact bytes against the same admitted file identity. */
const readWorkspaceText = async (
  path: string,
  options: { readonly root: string; readonly limit: number; readonly what: string; readonly io?: SafeFs.Io | undefined }
): Promise<{ readonly text: string; readonly digest: string }> => {
  const entry = await SafeFs.resolveFile(path, options)
  if (entry === undefined) throw new Error(`${options.what} does not exist: ${path}`)
  const text = await SafeFs.readText(entry.path, options)
  if (text === undefined) throw new Error(`${options.what} disappeared: ${path}`)
  // readText decodes UTF-8 and removes its BOM. Hash the original bytes, and
  // revalidate the original entry so changes between the two reads fail closed.
  const digest = await SafeFs.digestEntry(entry, { ...options, maximumBytes: options.limit })
  return { text, digest }
}

const readTsconfigChain = async (
  workspaceRoot: string,
  relativePath: string,
  layers: Array<TsconfigLayer>,
  sources: Array<{ path: string; digest: string }>,
  depth: number,
  io: SafeFs.Io = SafeFs.defaultIo
): Promise<void> => {
  if (depth > 8) {
    throw new ResolverConfigError("extends_too_deep", `tsconfig extends chain exceeds 8 files at ${relativePath}`)
  }
  const absolute = NodePath.join(workspaceRoot, relativePath)
  let text: string
  let digest: string
  try {
    const content = await readWorkspaceText(absolute, {
      root: await SafeFs.canonicalRoot(workspaceRoot, io),
      io,
      limit: SafeFs.defaultTextBytes,
      what: "tsconfig"
    })
    text = content.text
    digest = content.digest
  } catch (cause) {
    throw new ResolverConfigError("unreadable", `tsconfig could not be read: ${relativePath}: ${failureMessage(cause)}`)
  }
  sources.push({ path: posix(NodePath.normalize(relativePath)), digest })
  const errors: Array<ParseError> = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, allowEmptyContent: true })
  if (errors.length > 0) {
    throw new ResolverConfigError(
      "invalid",
      `tsconfig is not valid JSONC: ${relativePath}: ${printParseErrorCode(errors[0]!.error)}`
    )
  }
  if (parsed !== undefined && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
    throw new ResolverConfigError("invalid", `tsconfig must be a JSONC object: ${relativePath}`)
  }
  const config = (parsed ?? {}) as Record<string, unknown>
  const extendsValue = config["extends"]
  if (extendsValue !== undefined) {
    if (typeof extendsValue !== "string" || !(extendsValue.startsWith("./") || extendsValue.startsWith("../"))) {
      throw new ResolverConfigError(
        "unsupported",
        `tsconfig extends form is not supported by the resolver yet (only a single relative path): ${relativePath}`
      )
    }
    const parentAbsolute = NodePath.resolve(NodePath.dirname(absolute), extendsValue)
    const withExtension = NodePath.extname(parentAbsolute) === "" ? `${parentAbsolute}.json` : parentAbsolute
    await readTsconfigChain(
      workspaceRoot,
      workspaceRelative(workspaceRoot, withExtension, "tsconfig extends target"),
      layers,
      sources,
      depth + 1,
      io
    )
  }
  const compilerOptions = config["compilerOptions"]
  layers.push({
    directory: NodePath.dirname(absolute),
    compilerOptions: typeof compilerOptions === "object" && compilerOptions !== null
      ? compilerOptions as Record<string, unknown>
      : {}
  })
}

/**
 * Loads the resolver configuration for one workspace.
 *
 * `tsconfig` names the workspace-relative tsconfig to honour; when omitted,
 * a root `tsconfig.json` is used when present and no tsconfig otherwise.
 * The file is read as JSONC; a single relative
 * `extends` chain is followed, later files overriding `baseUrl` and
 * replacing `paths` whole; every other `extends` form refuses loudly.
 *
 * @category configuration
 * @since 0.1.0
 */
export const loadResolverConfig = async (options: {
  readonly io?: SafeFs.Io | undefined
  readonly workspaceRoot: string
  readonly tsconfig?: string | undefined
}): Promise<ResolverConfig> => {
  const workspaceRoot = NodePath.resolve(options.workspaceRoot)
  let tsconfigPath = options.tsconfig
  if (tsconfigPath === undefined) {
    try {
      await NodeFs.access(NodePath.join(workspaceRoot, "tsconfig.json"))
      tsconfigPath = "tsconfig.json"
    } catch {
      tsconfigPath = undefined
    }
  }
  const layers: Array<TsconfigLayer> = []
  const sources: Array<{ path: string; digest: string }> = []
  if (tsconfigPath !== undefined) {
    await readTsconfigChain(workspaceRoot, tsconfigPath, layers, sources, 0, options.io)
  }
  const expandConfigDir = (raw: string, layerDir: string): string => raw.replaceAll("${configDir}", layerDir)

  let baseUrl: string | undefined
  let pathsMap: { readonly directory: string; readonly map: Record<string, unknown> } | undefined
  let typeRoots: Array<string> | undefined
  let rootDirs: Array<string> | undefined
  let moduleSuffixes: Array<string> | undefined
  let customConditions: Array<string> | undefined
  for (const layer of layers) {
    const declaredBaseUrl = layer.compilerOptions["baseUrl"]
    if (typeof declaredBaseUrl === "string") {
      baseUrl = workspaceRelative(
        workspaceRoot,
        NodePath.resolve(layer.directory, expandConfigDir(declaredBaseUrl, layer.directory)),
        "tsconfig baseUrl"
      )
    }
    const declaredPaths = layer.compilerOptions["paths"]
    if (typeof declaredPaths === "object" && declaredPaths !== null && !Array.isArray(declaredPaths)) {
      pathsMap = { directory: layer.directory, map: declaredPaths as Record<string, unknown> }
    }
    const declaredTypeRoots = layer.compilerOptions["typeRoots"]
    if (declaredTypeRoots !== undefined) {
      if (!Array.isArray(declaredTypeRoots) || declaredTypeRoots.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError("invalid", "tsconfig typeRoots must be an array of strings")
      }
      typeRoots = (declaredTypeRoots as Array<string>).map((entry) =>
        workspaceRelative(
          workspaceRoot,
          NodePath.resolve(layer.directory, expandConfigDir(entry, layer.directory)),
          "tsconfig typeRoots"
        )
      )
    }
    const declaredRootDirs = layer.compilerOptions["rootDirs"]
    if (declaredRootDirs !== undefined) {
      if (!Array.isArray(declaredRootDirs) || declaredRootDirs.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError("invalid", "tsconfig rootDirs must be an array of strings")
      }
      rootDirs = (declaredRootDirs as Array<string>).map((entry) =>
        workspaceRelative(
          workspaceRoot,
          NodePath.resolve(layer.directory, expandConfigDir(entry, layer.directory)),
          "tsconfig rootDirs"
        )
      )
    }
    const declaredSuffixes = layer.compilerOptions["moduleSuffixes"]
    if (declaredSuffixes !== undefined) {
      if (!Array.isArray(declaredSuffixes) || declaredSuffixes.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError("invalid", "tsconfig moduleSuffixes must be an array of strings")
      }
      moduleSuffixes = [...(declaredSuffixes as Array<string>)]
    }
    const declaredConditions = layer.compilerOptions["customConditions"]
    if (declaredConditions !== undefined) {
      if (!Array.isArray(declaredConditions) || declaredConditions.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError("invalid", "tsconfig customConditions must be an array of strings")
      }
      customConditions = [...(declaredConditions as Array<string>)]
    }
  }
  const paths: Array<{ pattern: string; targets: ReadonlyArray<string> }> = []
  if (pathsMap !== undefined) {
    const pathsBase = baseUrl === undefined
      ? workspaceRelative(workspaceRoot, pathsMap.directory, "tsconfig paths directory")
      : baseUrl
    for (const pattern of Object.keys(pathsMap.map).sort()) {
      const targets = pathsMap.map[pattern]
      if (!Array.isArray(targets) || targets.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError(
          "invalid",
          `tsconfig paths entry ${JSON.stringify(pattern)} must map to an array of strings`
        )
      }
      if ((pattern.match(/\*/g) ?? []).length > 1) {
        throw new ResolverConfigError(
          "invalid",
          `tsconfig paths pattern ${JSON.stringify(pattern)} has more than one *`
        )
      }
      paths.push({
        pattern,
        targets: (targets as Array<string>).map((target) => {
          if ((target.match(/\*/g) ?? []).length > 1) {
            throw new ResolverConfigError(
              "invalid",
              `tsconfig paths target ${JSON.stringify(target)} has more than one *`
            )
          }
          const expanded = expandConfigDir(target, pathsMap.directory)
          const joined = NodePath.isAbsolute(expanded)
            ? workspaceRelative(workspaceRoot, expanded, `tsconfig paths target ${JSON.stringify(target)}`)
            : posix(NodePath.normalize(NodePath.join(pathsBase, expanded)))
          if (joined === ".." || joined.startsWith("../")) {
            throw new ResolverConfigError(
              "outside_workspace",
              `tsconfig paths target ${JSON.stringify(target)} escapes the workspace`
            )
          }
          return joined === "." ? "" : joined
        })
      })
    }
  }
  const configDigest = sha256(canonicalJson({
    fingerprint: implementationFingerprint,
    rowSchemaVersion,
    tsVersion: typescriptVersion,
    sources,
    baseUrl: baseUrl ?? null,
    paths,
    typeRoots: typeRoots ?? null,
    rootDirs: rootDirs ?? null,
    moduleSuffixes: moduleSuffixes ?? null,
    customConditions: customConditions ?? null,
    probeExtensions,
    indexNames
  }))
  return {
    workspaceRoot,
    configDigest,
    ...(tsconfigPath === undefined ? {} : { tsconfigPath: posix(NodePath.normalize(tsconfigPath)) }),
    baseUrl,
    paths,
    sources,
    ...(typeRoots === undefined ? {} : { typeRoots }),
    ...(rootDirs === undefined ? {} : { rootDirs }),
    ...(moduleSuffixes === undefined ? {} : { moduleSuffixes }),
    ...(customConditions === undefined ? {} : { customConditions })
  }
}

const boundedText = (node: ts.Node, source: ts.SourceFile): string => {
  const text = node.getText(source).replace(/\s+/g, " ")
  return text.length > dynamicTextLimit ? `${text.slice(0, dynamicTextLimit - 3)}...` : text
}

/** Whether an expression is `import.meta`. */
const isImportMeta = (node: ts.Expression): boolean =>
  ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === "meta"

/** Whether an expression is exactly `import.meta.url`. */
const isImportMetaUrl = (node: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(node) && node.name.text === "url" && isImportMeta(node.expression)

/** Extracts an explicit `resolution-mode` value from import attributes when set to `"require"`. */
const resolutionModeFromAttributes = (attributes: ts.ImportAttributes | undefined): "require" | undefined => {
  if (attributes === undefined) return undefined
  for (const attr of attributes.attributes) {
    const key = ts.isStringLiteral(attr.name) ? attr.name.text : attr.name.text
    if (key !== "resolution-mode") continue
    const value = ts.isStringLiteral(attr.value) || ts.isNoSubstitutionTemplateLiteral(attr.value)
      ? attr.value.text
      : undefined
    if (value === "require") return "require"
  }
  return undefined
}

/** Whether a source file contains top-level module syntax (making `declare module "..."` an augmentation). */
const isExternalModuleSource = (source: ts.SourceFile): boolean => {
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

/** Whether a glob pattern (with optional leading `!`) is strictly relative (`./` or `../`). */
const isRelativeGlobPattern = (pattern: string): boolean => {
  const body = pattern.startsWith("!") ? pattern.slice(1) : pattern
  return body.startsWith("./") || body.startsWith("../")
}

/** Validates static `import.meta.glob` arguments; returns `undefined` when dynamic or unsupported. */
const extractStaticGlobPatterns = (
  args: ReadonlyArray<ts.Expression>,
  literalText: (expression: ts.Expression) => string | undefined
): ReadonlyArray<string> | undefined => {
  const first = args[0]
  if (first === undefined) return undefined
  const patterns: Array<string> = []
  const single = literalText(first)
  if (single !== undefined) {
    patterns.push(single)
  } else if (ts.isArrayLiteralExpression(first)) {
    for (const element of first.elements) {
      const value = literalText(element)
      if (value === undefined) return undefined
      patterns.push(value)
    }
  } else {
    return undefined
  }
  if (patterns.length === 0) return undefined
  let hasPositive = false
  for (const pattern of patterns) {
    if (!isRelativeGlobPattern(pattern)) return undefined
    if (!pattern.startsWith("!")) hasPositive = true
  }
  if (!hasPositive) return undefined
  const options = args[1]
  if (options !== undefined) {
    if (!ts.isObjectLiteralExpression(options)) return undefined
    for (const prop of options.properties) {
      if (!ts.isPropertyAssignment(prop)) return undefined
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined
      if (key === undefined || key === "base") return undefined
      if (
        key !== "eager" &&
        key !== "import" &&
        key !== "query" &&
        key !== "exhaustive" &&
        key !== "as"
      ) {
        return undefined
      }
    }
  }
  return patterns
}

/** Whether a call expression invokes `createRequire(...)` or `<ns>.createRequire(...)`. */
const isCreateRequireCall = (node: ts.Expression): boolean => {
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  if (ts.isIdentifier(callee) && callee.text === "createRequire") return true
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire"
}

/**
 * Extracts every import site from one module, without resolving anything.
 *
 * Covered syntax: `import ... from`, `export ... from`, `export * from`,
 * `import x = require(...)`, `require(...)`, `require.resolve(...)`,
 * `createRequire(...)`, `import(...)`, `import("...").T` and `typeof import("...")`
 * import types, JSDoc `@import` and `@type {import("...")}`, module augmentations
 * (`declare module "..."`), triple-slash directives (`path`, `types`, `lib`),
 * `import.meta.glob(...)`, `import.meta.resolve(...)`, and
 * `new URL(path, import.meta.url)`.
 *
 * A call whose argument is a string literal or an untemplated template literal
 * is a static site; any other argument is a dynamic site carrying the bounded
 * expression text. Type-only imports are included: for reachability a type-only
 * edge still makes a file live.
 *
 * The parse is syntax only. A file the parser cannot make sense of still
 * yields the sites the parser recovered, exactly as the compiler's own
 * error-tolerant parse does.
 *
 * @category extraction
 * @since 0.1.0
 */
export const extractSpecifiers = (path: string, text: string): ReadonlyArray<ExtractedImport> =>
  importsOf(parseModule(path, text))

const importsOf = (source: ts.SourceFile): ReadonlyArray<ExtractedImport> => {
  const found: Array<ExtractedImport> = []
  const literalText = (expression: ts.Node): string | undefined =>
    ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) ? expression.text : undefined

  for (const ref of source.referencedFiles) {
    if (ref.fileName !== "") found.push({ specifier: ref.fileName, dynamic: false, mode: "triple-slash-path" })
  }
  for (const ref of source.typeReferenceDirectives) {
    if (ref.fileName !== "") {
      found.push({
        specifier: ref.fileName,
        dynamic: false,
        mode: "triple-slash-types",
        ...(ref.resolutionMode === 1 ? { resolutionMode: "require" } : {})
      })
    }
  }
  for (const ref of source.libReferenceDirectives) {
    if (ref.fileName !== "") found.push({ specifier: ref.fileName, dynamic: false, mode: "triple-slash-lib" })
  }

  const externalModule = isExternalModuleSource(source)
  const localRequireNames = new Set<string>()
  const visited = new Set<ts.Node>()
  const importTypeSites = new Set<string>()

  const visit = (node: ts.Node): void => {
    if (visited.has(node)) return
    visited.add(node)

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isCreateRequireCall(node.initializer)
    ) {
      localRequireNames.add(node.name.text)
    }

    // TS 7 presents @import as a synthetic import declaration in JS files.
    const jsImport = node.kind === ts.SyntaxKind.JSImportDeclaration
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier === undefined ? undefined : literalText(node.moduleSpecifier)
      if (specifier !== undefined) {
        if (jsImport) {
          found.push({ specifier, dynamic: false, mode: "import-type" })
          return
        }
        const resMode = resolutionModeFromAttributes(node.attributes)
        found.push(
          resMode === undefined ? { specifier, dynamic: false } : { specifier, dynamic: false, resolutionMode: resMode }
        )
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression)
      if (specifier !== undefined) found.push({ specifier, dynamic: false, mode: "require" })
    } else if (ts.isImportTypeNode(node)) {
      // Inline JSDoc types also appear as synthetic annotations with a
      // different object identity. Keep one edge per original source span.
      const span = node.pos + ":" + node.end
      if (importTypeSites.has(span)) return
      importTypeSites.add(span)
      const resMode = resolutionModeFromAttributes(node.attributes)
      const specifier = ts.isLiteralTypeNode(node.argument) ? literalText(node.argument.literal) : undefined
      if (specifier !== undefined) {
        found.push(
          resMode === undefined
            ? { specifier, dynamic: false, mode: "import-type" }
            : { specifier, dynamic: false, mode: "import-type", resolutionMode: resMode }
        )
      } else {
        found.push({ specifier: boundedText(node.argument, source), dynamic: true, mode: "import-type" })
      }
    } else if (ts.isJSDocImportTag(node)) {
      const specifier = literalText(node.moduleSpecifier)
      if (specifier !== undefined) {
        const resMode = resolutionModeFromAttributes(node.attributes)
        found.push(
          resMode === undefined
            ? { specifier, dynamic: false, mode: "import-type" }
            : { specifier, dynamic: false, mode: "import-type", resolutionMode: resMode }
        )
      }
    } else if (
      ts.isModuleDeclaration(node) &&
      externalModule &&
      ts.isStringLiteral(node.name) &&
      !node.name.text.includes("*")
    ) {
      found.push({ specifier: node.name.text, dynamic: false, mode: "augmentation" })
    } else if (
      ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" &&
      node.arguments?.length === 2 && isImportMetaUrl(node.arguments[1]!)
    ) {
      const argument = node.arguments[0]!
      const specifier = literalText(argument)
      found.push(
        specifier === undefined
          ? { specifier: boundedText(argument, source), dynamic: true, mode: "reference" }
          : { specifier, dynamic: false, mode: "reference" }
      )
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const isImportCall = callee.kind === ts.SyntaxKind.ImportKeyword
      const isRequire =
        (ts.isIdentifier(callee) && (callee.text === "require" || localRequireNames.has(callee.text))) ||
        isCreateRequireCall(callee)
      const isRequireResolve = ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        (callee.expression.text === "require" || localRequireNames.has(callee.expression.text)) &&
        callee.name.text === "resolve"
      const isImportMetaGlob = ts.isPropertyAccessExpression(callee) &&
        isImportMeta(callee.expression) &&
        (callee.name.text === "glob" || callee.name.text === "globEager")
      const isImportMetaResolve = ts.isPropertyAccessExpression(callee) &&
        isImportMeta(callee.expression) &&
        callee.name.text === "resolve"

      if (isImportMetaGlob) {
        const patterns = extractStaticGlobPatterns(node.arguments, literalText)
        if (patterns !== undefined) {
          found.push({
            specifier: patterns.length === 1 ? patterns[0]! : JSON.stringify(patterns),
            dynamic: false,
            mode: "glob",
            globPatterns: patterns
          })
        } else {
          found.push({ specifier: boundedText(node, source), dynamic: true, mode: "glob" })
        }
      } else if (isImportMetaResolve) {
        const argument = node.arguments[0]
        const specifier = argument === undefined ? undefined : literalText(argument)
        if (specifier !== undefined) {
          found.push({ specifier, dynamic: false, mode: "resolve" })
        } else {
          found.push({
            specifier: argument === undefined ? boundedText(node, source) : boundedText(argument, source),
            dynamic: true,
            mode: "resolve"
          })
        }
      } else if (isImportCall || isRequire || isRequireResolve) {
        const argument = node.arguments[0]
        const specifier = argument === undefined ? undefined : literalText(argument)
        if (specifier !== undefined) {
          found.push(isImportCall ? { specifier, dynamic: false } : { specifier, dynamic: false, mode: "require" })
        } else {
          found.push({
            specifier: argument === undefined ? boundedText(node, source) : boundedText(argument, source),
            dynamic: true
          })
        }
      }
    }

    node.forEachChild(visit)
    if (ts.isStatement(node) || ts.isVariableDeclaration(node) || ts.isPropertySignatureDeclaration(node)) {
      for (const tag of ts.getJSDocTags(node)) visit(tag)
    }
  }
  visit(source)
  return found
}

/**
 * What one workspace path is: a regular file, a directory, or anything else.
 *
 * @category models
 * @since 0.1.0
 */
export type EntryKind = "file" | "dir" | "other"

/**
 * A read-only existence view of one workspace tree, the only filesystem
 * surface specifier resolution consumes.
 *
 * @category models
 * @since 0.1.0
 */
export interface TreeView {
  /** Absolute workspace root the relative paths anchor at. */
  readonly root: string
  /** The kind of one workspace-relative posix path, or null when absent. */
  kind(relativePath: string): Promise<EntryKind | null>
  /** Optional directory listing for glob expansion over read-once listings. */
  list?(relativeDirectory: string): Promise<ReadonlyMap<string, EntryKind> | null>
}

/**
 * One closure's read-once view of the workspace tree.
 *
 * Every existence question is answered from a directory listing read at most
 * once per run, by exact-name membership. Symbolic link entries classify by
 * what they resolve to; a broken link is `other`.
 */
class TreeReader implements TreeView {
  private readonly directories = new Map<string, ReadonlyMap<string, EntryKind> | null>()
  private readonly manifests = new Map<string, Promise<ImportsManifest | null>>()
  readonly root: string
  constructor(root: string) {
    this.root = root
  }

  importsManifest(fromDirectory: string): Promise<ImportsManifest | null> {
    let manifest = this.manifests.get(fromDirectory)
    if (manifest === undefined) {
      manifest = readImportsManifest(this, fromDirectory)
      this.manifests.set(fromDirectory, manifest)
    }
    return manifest
  }

  private async listing(relativeDirectory: string): Promise<ReadonlyMap<string, EntryKind> | null> {
    const cached = this.directories.get(relativeDirectory)
    if (cached !== undefined) return cached
    let entries: Array<Dirent>
    try {
      entries = await NodeFs.readdir(NodePath.join(this.root, relativeDirectory), { withFileTypes: true })
    } catch {
      this.directories.set(relativeDirectory, null)
      return null
    }
    const listing = new Map<string, EntryKind>()
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        try {
          const stat = await NodeFs.stat(NodePath.join(this.root, relativeDirectory, entry.name))
          listing.set(entry.name, stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "other")
        } catch {
          listing.set(entry.name, "other")
        }
        continue
      }
      listing.set(entry.name, entry.isFile() ? "file" : entry.isDirectory() ? "dir" : "other")
    }
    this.directories.set(relativeDirectory, listing)
    return listing
  }

  /** The directory entries of one workspace-relative directory, read at most once. */
  list(relativeDirectory: string): Promise<ReadonlyMap<string, EntryKind> | null> {
    return this.listing(relativeDirectory)
  }

  /** The kind of one workspace-relative path, or null when absent. */
  async kind(relativePath: string): Promise<EntryKind | null> {
    if (relativePath === "") return "dir"
    const slash = relativePath.lastIndexOf("/")
    const directory = slash === -1 ? "" : relativePath.slice(0, slash)
    const name = slash === -1 ? relativePath : relativePath.slice(slash + 1)
    const listing = await this.listing(directory)
    return listing?.get(name) ?? null
  }
}

/** Joins and normalizes to a workspace-relative posix path, or null on escape. */
const containedJoin = (...segments: ReadonlyArray<string>): string | null => {
  const joined = posix(NodePath.normalize(NodePath.join(...segments)))
  if (joined === ".." || joined.startsWith("../") || NodePath.isAbsolute(joined)) return null
  return joined === "." ? "" : joined
}

const extensionOf = (path: string): string | null => {
  const slash = path.lastIndexOf("/")
  const name = slash === -1 ? path : path.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  return dot <= 0 ? null : name.slice(dot)
}

/**
 * Probes one workspace-relative module path the way the compiler would.
 *
 * A JavaScript-suffixed path probes its TypeScript siblings, then itself. A
 * path with any other extension probes itself, then extension variants, then
 * a directory index. An extensionless path probes extension variants, then
 * the literal file, then a directory index. When `moduleSuffixes` is declared
 * in `tsconfig.json`, each suffix is probed in declaration order.
 */
const probeSingleModulePath = async (reader: TreeView, raw: string, suffix = ""): Promise<string | null> => {
  // A trailing separator names a directory, and the workspace root's own file
  // probes would lie outside it, so for both the compiler probes only an index.
  const directory = raw === "./" ? "" : raw.endsWith("/") ? raw.slice(0, -1) : raw
  if (directory === raw && raw !== "") {
    const extension = extensionOf(raw)
    if (extension !== null && extension in jsExtensionSiblings) {
      const stem = `${raw.slice(0, raw.length - extension.length)}${suffix}`
      for (const sibling of jsExtensionSiblings[extension]!) {
        const candidate = `${stem}${sibling}`
        if (await reader.kind(candidate) === "file") return candidate
      }
      const literal = `${stem}${extension}`
      return await reader.kind(literal) === "file" ? literal : null
    }
    if (suffix !== "") {
      const suffixed = `${raw}${suffix}`
      for (const probe of probeExtensions) {
        const candidate = `${suffixed}${probe}`
        if (await reader.kind(candidate) === "file") return candidate
      }
      if (await reader.kind(suffixed) === "file") return suffixed
      return null
    }
    if (extension !== null && await reader.kind(raw) === "file") return raw
    for (const probe of probeExtensions) {
      const candidate = `${raw}${probe}`
      if (await reader.kind(candidate) === "file") return candidate
    }
    if (extension === null && await reader.kind(raw) === "file") return raw
  }
  if (await reader.kind(directory) === "dir") {
    for (const index of indexNames) {
      const base = suffix === ""
        ? index
        : (() => {
          const dot = index.indexOf(".")
          return `${index.slice(0, dot)}${suffix}${index.slice(dot)}`
        })()
      const candidate = directory === "" ? base : `${directory}/${base}`
      if (await reader.kind(candidate) === "file") return candidate
    }
  }
  return null
}

const probeModulePath = async (
  reader: TreeView,
  raw: string,
  config?: ResolverConfig | undefined
): Promise<string | null> => {
  const suffixes = config?.moduleSuffixes
  if (suffixes !== undefined && suffixes.length > 0) {
    for (const suffix of suffixes) {
      const resolved = await probeSingleModulePath(reader, raw, suffix)
      if (resolved !== null) return resolved
    }
    return null
  }
  return probeSingleModulePath(reader, raw)
}

const parsePackageSpecifier = (specifier: string): { readonly name: string; readonly subpath: string } | null => {
  const segments = specifier.split("/")
  if (specifier.startsWith("@")) {
    if (segments.length < 2 || segments[0] === "@" || segments[1] === "") return null
    const name = `${segments[0]}/${segments[1]}`
    return { name, subpath: segments.length === 2 ? "." : `./${segments.slice(2).join("/")}` }
  }
  return { name: segments[0]!, subpath: segments.length === 1 ? "." : `./${segments.slice(1).join("/")}` }
}

const readManifest = async (root: string, relativePath: string): Promise<Record<string, unknown> | null> => {
  let text: string
  try {
    text = await NodeFs.readFile(NodePath.join(root, relativePath), "utf8")
  } catch {
    return null
  }
  if (text.length > 1024 * 1024) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** Whether a conditions object or target admits any resolvable leaf. */
const exportTargetUsable = (target: unknown, depth: number): boolean => {
  if (depth > 8) return false
  if (typeof target === "string") return true
  if (Array.isArray(target)) return target.some((entry) => exportTargetUsable(entry, depth + 1))
  if (typeof target === "object" && target !== null) {
    return Object.values(target as Record<string, unknown>).some((entry) => exportTargetUsable(entry, depth + 1))
  }
  return false
}

/**
 * Whether a `package.json` `exports` value admits one subpath.
 *
 * The check is deliberately package-level: it answers whether the subpath is
 * exported at all, under any condition, without resolving into the package.
 * A subpath map matches an exact key first, then the most specific single-`*`
 * pattern, exactly as Node orders patterns; a matched `null` target means the
 * subpath is explicitly blocked.
 */
const exportsAdmits = (exportsField: unknown, subpath: string): boolean => {
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return subpath === "."
  if (typeof exportsField !== "object" || exportsField === null) return false
  const record = exportsField as Record<string, unknown>
  const keys = Object.keys(record)
  if (!keys.some((key) => key.startsWith("."))) {
    return subpath === "." && exportTargetUsable(record, 0)
  }
  if (subpath in record) return exportTargetUsable(record[subpath], 0)
  let best: { readonly key: string; readonly target: unknown } | undefined
  for (const key of keys) {
    const star = key.indexOf("*")
    if (star === -1 || key.indexOf("*", star + 1) !== -1) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      (best === undefined || prefix.length > best.key.indexOf("*"))
    ) {
      best = { key, target: record[key] }
    }
  }
  return best !== undefined && exportTargetUsable(best.target, 0)
}

const ancestorsOf = (relativeDirectory: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  let current = relativeDirectory
  for (;;) {
    found.push(current)
    if (current === "") return found
    const slash = current.lastIndexOf("/")
    current = slash === -1 ? "" : current.slice(0, slash)
  }
}

interface ImportsManifest {
  readonly path: string
  readonly directory: string
  readonly digest: string
  readonly imports: unknown
}

/** The nearest package scope controls #imports, even without a usable map. */
const readImportsManifest = async (reader: TreeView, fromDirectory: string): Promise<ImportsManifest | null> => {
  for (const directory of ancestorsOf(fromDirectory)) {
    const path = directory === "" ? "package.json" : `${directory}/package.json`
    if (await reader.kind(path) !== "file") continue
    let content: { readonly text: string; readonly digest: string }
    try {
      content = await readWorkspaceText(NodePath.join(reader.root, path), {
        root: await SafeFs.canonicalRoot(reader.root),
        limit: SafeFs.defaultTextBytes,
        what: "package imports manifest"
      })
    } catch (cause) {
      throw new ClosureError("unreadable", `imports manifest could not be read: ${path}: ${failureMessage(cause)}`)
    }
    let imports: unknown
    try {
      const value: unknown = JSON.parse(content.text)
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        imports = (value as Record<string, unknown>)["imports"]
      }
    } catch {
      // A malformed nearest manifest still ends the package scope search.
    }
    return { path, directory, digest: content.digest, imports }
  }
  return null
}

/** Select conditions in declaration order; undefined permits a later condition. */
const importsTarget = (
  target: unknown,
  mode: "import" | "require",
  customConditions?: ReadonlySet<string> | undefined,
  depth = 0
): string | null | undefined => {
  if (depth > 8) return undefined
  if (target === null || typeof target === "string") return target
  if (Array.isArray(target)) {
    for (const entry of target) {
      const selected = importsTarget(entry, mode, customConditions, depth + 1)
      if (typeof selected === "string") return selected
    }
    return null
  }
  if (typeof target === "object") {
    for (const [condition, entry] of Object.entries(target)) {
      if (
        condition !== "default" &&
        condition !== "types" &&
        condition !== "node" &&
        condition !== mode &&
        !(customConditions?.has(condition) ?? false)
      ) {
        continue
      }
      const selected = importsTarget(entry, mode, customConditions, depth + 1)
      if (selected !== undefined) return selected
    }
  }
  return undefined
}

const matchImportsTarget = (
  imports: unknown,
  specifier: string,
  mode: "import" | "require",
  customConditions?: ReadonlySet<string> | undefined
): string | null => {
  if (typeof imports !== "object" || imports === null || Array.isArray(imports)) return null
  const record = imports as Record<string, unknown>
  if (Object.hasOwn(record, specifier)) return importsTarget(record[specifier], mode, customConditions) ?? null
  let best: { readonly key: string; readonly star: number; readonly matched: string } | undefined
  for (const key of Object.keys(record)) {
    if (!key.startsWith("#")) continue
    const star = key.indexOf("*")
    if (star === -1 || key.indexOf("*", star + 1) !== -1) continue
    const suffix = key.slice(star + 1)
    if (
      specifier.length > star + suffix.length && specifier.startsWith(key.slice(0, star)) &&
      specifier.endsWith(suffix) &&
      (best === undefined || star > best.star || (star === best.star && key.length > best.key.length))
    ) {
      best = { key, star, matched: specifier.slice(star, specifier.length - suffix.length) }
    }
  }
  if (best === undefined) return null
  const target = importsTarget(record[best.key], mode, customConditions)
  return typeof target === "string" ? target.split("*").join(best.matched) : null
}

const resolvePackageSpecifier = async (
  reader: TreeView,
  fromDirectory: string,
  specifier: string
): Promise<RowEdge> => {
  const parsed = parsePackageSpecifier(specifier)
  if (parsed === null) return { specifier, status: "unresolved" }
  for (const ancestor of ancestorsOf(fromDirectory)) {
    const packageRoot = containedJoin(ancestor, "node_modules", parsed.name)
    if (packageRoot === null || await reader.kind(packageRoot) !== "dir") continue
    const manifest = await readManifest(reader.root, `${packageRoot}/package.json`)
    if (manifest !== null && manifest["exports"] !== undefined) {
      return exportsAdmits(manifest["exports"], parsed.subpath)
        ? { specifier, status: "package", packageName: parsed.name }
        : { specifier, status: "unresolved" }
    }
    return { specifier, status: "package", packageName: parsed.name }
  }
  return { specifier, status: "unresolved" }
}

/** Matches one bare specifier against tsconfig paths, most specific first. */
const pathsCandidates = (config: ResolverConfig, specifier: string): ReadonlyArray<string> => {
  let exact: ReadonlyArray<string> | undefined
  let best:
    | { readonly prefixLength: number; readonly matched: string; readonly targets: ReadonlyArray<string> }
    | undefined
  for (const entry of config.paths) {
    const star = entry.pattern.indexOf("*")
    if (star === -1) {
      if (entry.pattern === specifier) exact = entry.targets
      continue
    }
    const prefix = entry.pattern.slice(0, star)
    const suffix = entry.pattern.slice(star + 1)
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      (best === undefined || prefix.length > best.prefixLength)
    ) {
      best = {
        prefixLength: prefix.length,
        matched: specifier.slice(prefix.length, specifier.length - suffix.length),
        targets: entry.targets
      }
    }
  }
  if (exact !== undefined) return exact
  if (best === undefined) return []
  const matched = best.matched
  return best.targets.map((target) => target.includes("*") ? target.replace("*", matched) : target)
}

const stripQuery = (specifier: string): string => {
  const query = specifier.indexOf("?")
  return query === -1 ? specifier : specifier.slice(0, query)
}

/**
 * Resolves one `new URL(path, import.meta.url)` site by URL rules: the path is
 * relative to the referencing file's directory, with or without a leading
 * `./`. A file is a followed edge. A path inside an installed package is that
 * package. A directory names everything under it, so it is dynamic. Anything
 * else, such as an absolute path, another scheme, or a path outside the
 * workspace, is unresolved.
 */
const resolveReference = async (
  reader: TreeView,
  fromDirectory: string,
  site: ExtractedImport
): Promise<RowEdge> => {
  if (site.dynamic) return { specifier: site.specifier, status: "dynamic" }
  const fragment = site.specifier.indexOf("#")
  const path = stripQuery(fragment === -1 ? site.specifier : site.specifier.slice(0, fragment))
  const unresolved: RowEdge = { specifier: site.specifier, status: "unresolved" }
  if (path.startsWith("/") || path.includes(":") || path.includes("\\")) return unresolved
  const joined = containedJoin(fromDirectory, path)
  if (joined === null) return unresolved
  // A trailing separator names a directory; the workspace root normalizes to "./".
  const trimmed = joined.endsWith("/") ? joined.slice(0, -1) : joined
  const raw = trimmed === "." ? "" : trimmed
  // A file inside an install is its package: the lockfile keys it, and a
  // closure never walks into one.
  const segments = raw.split("/")
  const name = segments.slice(segments.lastIndexOf("node_modules") + 1)
  if (name.length < segments.length && name.length > (name[0]?.startsWith("@") ? 1 : 0)) {
    return {
      specifier: site.specifier,
      status: "package",
      packageName: name[0]!.startsWith("@") ? `${name[0]}/${name[1]}` : name[0]!
    }
  }
  const kind = await reader.kind(raw)
  if (kind === "file") return { specifier: site.specifier, status: "resolved-file", resolved: raw }
  return kind === "dir" ? { specifier: site.specifier, status: "dynamic" } : unresolved
}

const tripleSlashExtensions = [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".vibe"] as const

const resolveTripleSlashPath = async (
  reader: TreeView,
  fromDirectory: string,
  site: ExtractedImport
): Promise<RowEdge> => {
  const unresolved: RowEdge = { specifier: site.specifier, status: "unresolved" }
  if (
    site.specifier === "" || site.specifier.startsWith("/") || site.specifier.includes(":") ||
    site.specifier.includes("\\")
  ) {
    return unresolved
  }
  const raw = containedJoin(fromDirectory, site.specifier)
  if (raw === null || raw === "") return unresolved
  if (await reader.kind(raw) === "file") return { specifier: site.specifier, status: "resolved-file", resolved: raw }
  for (const ext of tripleSlashExtensions) {
    const candidate = `${raw}${ext}`
    if (await reader.kind(candidate) === "file") {
      return { specifier: site.specifier, status: "resolved-file", resolved: candidate }
    }
  }
  return unresolved
}

const resolveTripleSlashTypes = async (
  config: ResolverConfig,
  reader: TreeView,
  fromDirectory: string,
  site: ExtractedImport
): Promise<RowEdge> => {
  const name = site.specifier
  const unresolved: RowEdge = { specifier: name, status: "unresolved" }
  if (name === "" || name.startsWith(".") || name.startsWith("/") || name.includes("\\") || name.includes(":")) {
    return unresolved
  }
  if (config.typeRoots !== undefined) {
    for (const rootDir of config.typeRoots) {
      const pkgDir = containedJoin(rootDir, name)
      if (pkgDir !== null) {
        const manifestPath = pkgDir === "" ? "package.json" : `${pkgDir}/package.json`
        if (await reader.kind(manifestPath) === "file") {
          const manifest = await readManifest(reader.root, manifestPath)
          const typesField = manifest === null
            ? undefined
            : typeof manifest["types"] === "string"
            ? manifest["types"]
            : typeof manifest["typings"] === "string"
            ? manifest["typings"]
            : undefined
          if (typesField !== undefined) {
            const typesTarget = containedJoin(pkgDir, typesField)
            if (typesTarget !== null && await reader.kind(typesTarget) === "file") {
              return { specifier: name, status: "resolved-file", resolved: typesTarget }
            }
          }
        }
        const indexDts = pkgDir === "" ? "index.d.ts" : `${pkgDir}/index.d.ts`
        if (await reader.kind(indexDts) === "file") {
          return { specifier: name, status: "resolved-file", resolved: indexDts }
        }
        const directDts = `${pkgDir}.d.ts`
        if (await reader.kind(directDts) === "file") {
          return { specifier: name, status: "resolved-file", resolved: directDts }
        }
      }
    }
  }
  for (const ancestor of ancestorsOf(fromDirectory)) {
    const typesRoot = containedJoin(ancestor, "node_modules", "@types", name)
    if (typesRoot !== null && await reader.kind(typesRoot) === "dir") {
      return { specifier: name, status: "package", packageName: `@types/${name}` }
    }
    const directRoot = containedJoin(ancestor, "node_modules", name)
    if (directRoot !== null && await reader.kind(directRoot) === "dir") {
      return { specifier: name, status: "package", packageName: name }
    }
  }
  return unresolved
}

const resolveTripleSlashLib = async (
  reader: TreeView,
  fromDirectory: string,
  site: ExtractedImport
): Promise<RowEdge> => {
  const normalized = site.specifier.toLowerCase()
  const overridePkg = `@typescript/lib-${normalized.replace(/\./g, "-")}`
  for (const ancestor of ancestorsOf(fromDirectory)) {
    const overrideRoot = containedJoin(ancestor, "node_modules", overridePkg)
    if (overrideRoot !== null && await reader.kind(overrideRoot) === "dir") {
      return { specifier: site.specifier, status: "package", packageName: overridePkg }
    }
  }
  if (ModuleEvidence.knownTypeScriptLibs().has(normalized)) {
    return { specifier: site.specifier, status: "builtin" }
  }
  return { specifier: site.specifier, status: "unresolved" }
}

const resolveRootDirsRelative = async (
  config: ResolverConfig,
  reader: TreeView,
  fromDirectory: string,
  specifier: string
): Promise<string | null> => {
  const rootDirs = config.rootDirs
  if (rootDirs === undefined || rootDirs.length < 2) return null
  for (const rootDir of rootDirs) {
    const inside = rootDir === "" || fromDirectory === rootDir || fromDirectory.startsWith(`${rootDir}/`)
    if (!inside) continue
    const sub = rootDir === ""
      ? fromDirectory
      : fromDirectory === rootDir
      ? ""
      : fromDirectory.slice(rootDir.length + 1)
    for (const candidateRoot of rootDirs) {
      if (candidateRoot === rootDir) continue
      const raw = containedJoin(candidateRoot, sub, specifier)
      if (raw === null) continue
      const resolved = await probeModulePath(reader, raw, config)
      if (resolved !== null) return resolved
    }
  }
  return null
}

/**
 * Resolves one extracted import from one file into an explicit row edge.
 *
 * @category resolution
 * @since 0.1.0
 */
export const resolveSpecifier = async (
  config: ResolverConfig,
  reader: TreeView,
  fromFile: string,
  site: ExtractedImport
): Promise<RowEdge> => {
  const slash = fromFile.lastIndexOf("/")
  const fromDirectory = slash === -1 ? "" : fromFile.slice(0, slash)
  if (site.mode === "reference") {
    return resolveReference(reader, fromDirectory, site)
  }
  if (site.dynamic || site.mode === "glob") return { specifier: site.specifier, status: "dynamic" }
  if (site.mode === "triple-slash-path") {
    return resolveTripleSlashPath(reader, fromDirectory, site)
  }
  if (site.mode === "triple-slash-types") {
    return resolveTripleSlashTypes(config, reader, fromDirectory, site)
  }
  if (site.mode === "triple-slash-lib") {
    return resolveTripleSlashLib(reader, fromDirectory, site)
  }
  const specifier = stripQuery(site.specifier)
  if (specifier === "") return { specifier: site.specifier, status: "unresolved" }
  // Only a complete specifier the running Node can load is a builtin; an
  // unknown `node:` name or a bare subpath under a builtin name falls through
  // to the ordinary rules and stays unresolved unless a package provides it.
  if (isBuiltin(specifier)) return { specifier: site.specifier, status: "builtin" }
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    const raw = containedJoin(fromDirectory, specifier)
    if (raw !== null) {
      const resolved = await probeModulePath(reader, raw, config)
      if (resolved !== null) return { specifier: site.specifier, status: "resolved-file", resolved }
    }
    const viaRootDir = await resolveRootDirsRelative(config, reader, fromDirectory, specifier)
    return viaRootDir === null
      ? { specifier: site.specifier, status: "unresolved" }
      : { specifier: site.specifier, status: "resolved-file", resolved: viaRootDir }
  }
  if (specifier.startsWith("/") || /^[A-Za-z]:/.test(specifier) || specifier.includes(":")) {
    return { specifier: site.specifier, status: "unresolved" }
  }
  if (specifier.startsWith("#")) {
    const unresolved: RowEdge = { specifier: site.specifier, status: "unresolved" }
    if (specifier === "#" || specifier.startsWith("#/")) return unresolved
    const manifest = reader instanceof TreeReader
      ? await reader.importsManifest(fromDirectory)
      : await readImportsManifest(reader, fromDirectory)
    if (manifest === null) return unresolved
    const conditionMode = site.mode === "require" || site.resolutionMode === "require" ? "require" : "import"
    const customConditions = config.customConditions === undefined ? undefined : new Set(config.customConditions)
    const target = matchImportsTarget(manifest.imports, specifier, conditionMode, customConditions)
    if (target === null) return unresolved
    if (target.startsWith("./")) {
      const local = containedJoin(target)
      if (local === null || local === "") return unresolved
      const raw = containedJoin(manifest.directory, local)
      if (raw === null) return unresolved
      const resolved = await probeModulePath(reader, raw, config)
      if (resolved === null) return unresolved
      await SafeFs.resolveFile(NodePath.join(reader.root, resolved), {
        root: await SafeFs.canonicalRoot(reader.root),
        what: "package imports target"
      })
      return { specifier: site.specifier, status: "resolved-file", resolved }
    }
    if (isBuiltin(target)) {
      return { specifier: site.specifier, status: "builtin" }
    }
    if (
      target === "" || target.startsWith(".") || target.startsWith("/") || target.startsWith("#") ||
      target.includes(":")
    ) {
      return unresolved
    }
    const edge = await resolvePackageSpecifier(reader, manifest.directory, target)
    return { ...edge, specifier: site.specifier }
  }
  for (const candidate of pathsCandidates(config, specifier)) {
    const resolved = await probeModulePath(reader, candidate, config)
    if (resolved !== null) return { specifier: site.specifier, status: "resolved-file", resolved }
  }
  if (config.baseUrl !== undefined) {
    const raw = containedJoin(config.baseUrl, specifier)
    if (raw !== null) {
      const resolved = await probeModulePath(reader, raw, config)
      if (resolved !== null) return { specifier: site.specifier, status: "resolved-file", resolved }
    }
  }
  return resolvePackageSpecifier(reader, fromDirectory, specifier)
}

/** Splits a workspace-relative glob pattern into its static base directory and full normalized pattern. */
const normalizeRelativeGlob = (
  fromDirectory: string,
  rawPattern: string
): { readonly baseDir: string; readonly pattern: string; readonly hasDotSegment: boolean } | null => {
  const segments = rawPattern.split("/")
  const staticPrefix: Array<string> = []
  let globStart = segments.length
  for (let i = 0; i < segments.length; i += 1) {
    if (/[*?[\]{}()]/.test(segments[i]!)) {
      globStart = i
      break
    }
    staticPrefix.push(segments[i]!)
  }
  const baseDir = containedJoin(fromDirectory, ...staticPrefix)
  if (baseDir === null) return null
  const tail = segments.slice(globStart)
  if (tail.some((segment) => segment === "..")) return null
  const pattern = tail.length === 0 ? baseDir : baseDir === "" ? tail.join("/") : `${baseDir}/${tail.join("/")}`
  const hasDotSegment = tail.some((segment) => segment.startsWith(".") && segment !== "." && segment !== "..")
  return { baseDir, pattern, hasDotSegment }
}

const expandGlobSite = async (
  reader: TreeReader,
  canonicalRoot: string,
  fromFile: string,
  site: ExtractedImport,
  io?: SafeFs.Io | undefined
): Promise<
  | { readonly status: "resolved"; readonly files: ReadonlyArray<string>; readonly fact: ModuleEvidence.GlobFact }
  | { readonly status: "unresolved" }
  | { readonly status: "dynamic" }
> => {
  if (site.dynamic || site.globPatterns === undefined || site.globPatterns.length === 0) {
    return { status: "dynamic" }
  }
  const slash = fromFile.lastIndexOf("/")
  const fromDirectory = slash === -1 ? "" : fromFile.slice(0, slash)
  const positive: Array<{ readonly baseDir: string; readonly pattern: string; readonly matcher: Minimatch }> = []
  const negative: Array<{ readonly pattern: string; readonly matcher: Minimatch }> = []

  for (const raw of site.globPatterns) {
    const isNeg = raw.startsWith("!")
    const body = isNeg ? raw.slice(1) : raw
    const normalized = normalizeRelativeGlob(fromDirectory, body)
    if (normalized === null) return { status: "dynamic" }
    const matcher = new Minimatch(normalized.pattern, { dot: normalized.hasDotSegment })
    if (isNeg) negative.push({ pattern: normalized.pattern, matcher })
    else positive.push({ baseDir: normalized.baseDir, pattern: normalized.pattern, matcher })
  }
  if (positive.length === 0) return { status: "dynamic" }

  const baseDirs = [...new Set(positive.map((entry) => entry.baseDir))].sort(byCodeUnit)
  let anyBaseExists = false
  const candidates = new Set<string>()
  const walkedDirs = new Set<string>()

  const walkDir = async (directory: string): Promise<void> => {
    if (walkedDirs.has(directory)) return
    walkedDirs.add(directory)
    const listing = await reader.list(directory)
    if (listing === null) return
    for (const [name, kind] of listing) {
      if (name === "node_modules" || name === ".git") continue
      const child = directory === "" ? name : `${directory}/${name}`
      if (kind === "file") {
        candidates.add(child)
      } else if (kind === "dir") {
        // Confine directory symlinks strictly inside workspace root.
        try {
          const real = await SafeFs.canonicalRoot(NodePath.join(reader.root, child), io)
          if (Path.containedRelative(canonicalRoot, real) === undefined) continue
        } catch {
          continue
        }
        await walkDir(child)
      }
    }
  }

  for (const baseDir of baseDirs) {
    const baseKind = await reader.kind(baseDir)
    if (baseKind === "dir") {
      anyBaseExists = true
      await walkDir(baseDir)
    } else if (baseKind === "file") {
      anyBaseExists = true
      candidates.add(baseDir)
    }
  }

  if (!anyBaseExists) return { status: "unresolved" }

  const matched: Array<string> = []
  for (const file of [...candidates].sort(byCodeUnit)) {
    if (file === fromFile) continue
    if (positive.some((entry) => entry.matcher.match(file)) && !negative.some((entry) => entry.matcher.match(file))) {
      matched.push(file)
    }
  }
  return {
    status: "resolved",
    files: matched,
    fact: {
      from: fromFile,
      patterns: positive.map((entry) => entry.pattern),
      excludes: negative.map((entry) => entry.pattern),
      matchedFiles: matched
    }
  }
}

/**
 * The stored shape of one cached resolver row: the file digest it answers
 * for and the extracted import sites. Resolution is never stored — it
 * depends on the surrounding tree, which the key cannot see — so a hit
 * elides the parse and re-resolves against the current tree.
 */
const StoredRow = Schema.Struct({
  digest: Schema.String,
  specifiers: Schema.Array(Schema.Struct({
    specifier: Schema.String,
    dynamic: Schema.Boolean,
    mode: Schema.optional(Schema.Literals([
      "require",
      "reference",
      "import-type",
      "augmentation",
      "triple-slash-path",
      "triple-slash-types",
      "triple-slash-lib",
      "glob",
      "resolve"
    ])),
    resolutionMode: Schema.optional(Schema.Literals(["import", "require"])),
    globPatterns: Schema.optional(Schema.Array(Schema.String))
  }))
})

const decodeStoredRow = Schema.decodeUnknownOption(StoredRow)

const StoredCompilerEvidence = Schema.Struct({
  schemaVersion: Schema.Literal(ModuleEvidence.schemaVersion),
  inputs: Schema.Array(CompilerInputs.Input),
  inputDigest: Schema.String,
  evidence: ModuleEvidence.ModuleEvidenceSchema
})

const decodeStoredCompilerEvidence = Schema.decodeUnknownOption(StoredCompilerEvidence)

/**
 * Computes the cache key for one TypeScript compiler-backed evidence pass.
 *
 * @category caching
 * @since 1.0.0
 */
export const compilerEvidenceCacheKey = (configDigest: string, entries: ReadonlyArray<string>): string =>
  sha256(canonicalJson({
    target: compilerEvidenceCacheTarget,
    schemaVersion: ModuleEvidence.schemaVersion,
    adapterVersion: ModuleEvidence.typescriptAdapterVersion,
    fingerprint: implementationFingerprint,
    tsVersion: typescriptVersion,
    configDigest,
    entries: [...new Set(entries)].sort(byCodeUnit)
  }))

/**
 * The cache target name resolver rows are stored under.
 *
 * @category constants
 * @since 0.1.0
 */
export const rowCacheTarget = "ImportClosureRow"

/**
 * The cache key of one resolver row: file digest, resolver-config digest
 * (which already covers the implementation fingerprint and TypeScript
 * version), and effective syntax extension, bound under a row-namespace prefix.
 *
 * @category caching
 * @since 0.1.0
 */
export const rowCacheKey = (fileDigest: string, configDigest: string, path = "input.ts"): string =>
  sha256(`smthrs-resolver-row\u0000${syntaxExtension(path)}\u0000${fileDigest}\u0000${configDigest}`)

/**
 * Work counters for one closure: `parsed` files went through extraction,
 * `cached` answered from stored rows or a matching row in the same batch.
 *
 * @category models
 * @since 0.1.0
 */
export interface ClosureStats {
  readonly parsed: number
  readonly cached: number
}

/**
 * One computed closure: the deterministic result and this run's counters.
 *
 * @category models
 * @since 0.1.0
 */
export interface ClosureOutcome {
  readonly result: Compose.ClosureResult
  readonly stats: ClosureStats
}

/**
 * A closure computation failed: an entry does not exist, a file vanished
 * between probe and read, a module exceeds the parse bound, or the closure
 * exceeded {@link maximumClosureFiles}.
 *
 * @category errors
 * @since 0.1.0
 */
export class ClosureError extends Data.TaggedError("smithers-build/ClosureError")<{
  /** Which bound or read refused. */
  readonly reason: "unreadable" | "too_many_files" | "invalid_entry" | "missing_entry"
  readonly message: string
}> {
  constructor(reason: ClosureError["reason"], message: string) {
    super({ reason, message })
  }
}

/**
 * Issues in file order, then specifier order. Each key joins its file and
 * specifier with NUL, which no path contains, so key order is that order.
 */
const sortedIssues = (issues: ReadonlyMap<string, Compose.ClosureIssue>): Array<Compose.ClosureIssue> =>
  [...issues.keys()].sort().map((key) => issues.get(key)!)

/**
 * Computes the transitive import closure of `entries` under one
 * configuration.
 *
 * Entries are workspace-relative files and must exist. Every reachable file
 * joins the result with its content digest; files whose extension is not a
 * module extension join as leaves without parsing. Unresolved and dynamic
 * rows are carried explicitly. The result is fully sorted, so two runs over
 * one tree are byte-identical regardless of traversal order or cache state.
 *
 * `references` also follows `new URL(path, import.meta.url)` sites; without
 * it they are ignored. `rows` receives one {@link FileRow} per reached file,
 * so a caller can derive the closure of each entry from one walk.
 *
 * @category closure
 * @since 0.1.0
 */
export const computeClosure = async (options: {
  readonly io?: SafeFs.Io | undefined
  readonly config: ResolverConfig
  readonly entries: ReadonlyArray<string>
  readonly cache?: CacheStore | undefined
  readonly maximumFiles?: number | undefined
  readonly references?: boolean | undefined
  /** Return false to mark a URL reference dynamic instead of parsing that file. */
  readonly followReference?: ((path: string) => boolean) | undefined
  readonly rows?: Map<string, FileRow> | undefined
  readonly compiler?: boolean | undefined
  readonly evidence?: ModuleEvidence.ModuleEvidence | undefined
  readonly collectedEvidence?: { current: ModuleEvidence.ModuleEvidence | undefined } | undefined
}): Promise<ClosureOutcome> => {
  const { cache, config } = options
  const maximumFiles = options.maximumFiles ?? maximumClosureFiles
  const root = await SafeFs.canonicalRoot(config.workspaceRoot)
  const reader = new TreeReader(config.workspaceRoot)
  const files = new Map<string, string>()
  const rowEdgesByFile = new Map<string, Array<RowEdge>>()
  const packages = new Set<string>()
  const unresolved = new Map<string, Compose.ClosureIssue>()
  const dynamic = new Map<string, Compose.ClosureIssue>()
  const unresolvedSiteKind = new Map<string, "type-only" | "runtime">()
  const globFacts: Array<ModuleEvidence.GlobFact> = []
  let parsed = 0
  let cached = 0
  const entrySet = new Set(options.entries)
  const queue: Array<string> = [...options.entries]
  const queued = new Set(queue)
  let cursor = 0
  // Batch one breadth-first frontier at a time. Retain at most one additional
  // bounded source beyond the byte budget. A cache hit never enters the compiler.
  const pending: Array<{
    path: string
    text: string
    key: string
    digest: string
    edges: Array<RowEdge>
    manifest: ImportsManifest | null
  }> = []
  let bytes = 0
  const enqueueFile = (target: string): void => {
    if (!queued.has(target)) {
      queued.add(target)
      queue.push(target)
    }
  }
  const pushEdgeUnique = (edges: Array<RowEdge>, edge: RowEdge): void => {
    const duplicate = edges.some(
      (existing) =>
        existing.status === edge.status &&
        existing.specifier === edge.specifier &&
        existing.resolved === edge.resolved &&
        existing.packageName === edge.packageName
    )
    if (!duplicate) edges.push(edge)
  }
  const flush = async () => {
    const misses = new Map<string, (typeof pending)[number]>()
    for (const item of pending) {
      if (misses.has(item.key)) cached += 1
      else misses.set(item.key, item)
    }
    // A parse key includes the source digest, syntax and resolver config.
    // Read each key once, but resolve its imports relative to every original path.
    // Drain outstanding reads before returning control to the store owner.
    const extracted = new Map<string, ReadonlyArray<ExtractedImport>>()
    if (cache !== undefined) {
      const unique = [...misses.values()]
      for (let offset = 0; offset < unique.length; offset += 8) {
        const batch = unique.slice(offset, offset + 8)
        const results = await Promise.allSettled(batch.map(async (item) => cache.get(item.key)))
        for (const [i, result] of results.entries()) {
          if (result.status === "rejected") throw result.reason
          const item = batch[i]!
          const stored = result.value
          if (stored !== null && stored.exitOk && stored.target === rowCacheTarget) {
            const decoded = decodeStoredRow(stored.output)
            if (Option.isSome(decoded) && decoded.value.digest === item.digest) {
              extracted.set(item.key, decoded.value.specifiers)
              misses.delete(item.key)
              cached += 1
            }
          }
        }
      }
    }
    const writes: Array<CachedResult> = []
    const sources = parseModules([...misses.values()])
    let index = 0
    for (const [key, item] of misses) {
      const specifiers = importsOf(sources[index++]!)
      extracted.set(key, specifiers)
      parsed += 1
      if (cache !== undefined) {
        const row: CachedResult = {
          key,
          target: rowCacheTarget,
          label: item.path,
          exitOk: true,
          output: { digest: item.digest, specifiers },
          storedAt: new Date().toISOString()
        }
        writes.push(row)
      }
    }
    if (cache !== undefined && writes.length > 0) {
      // Keys are unique in this bounded frontier. Finish all publications
      // before the caller closes the store, even when one of them fails.
      const outcomes = await Effect.runPromise(Effect.forEach(
        writes,
        (row) => Effect.result(Effect.tryPromise({ try: () => cache.put(row.key, row), catch: (error) => error })),
        { concurrency: 8 }
      ))
      for (const outcome of outcomes) if (Result.isFailure(outcome)) throw outcome.failure
    }
    for (const item of pending) {
      const { path, edges, manifest } = item
      const specifiers = extracted.get(item.key)!
      if (manifest !== null && specifiers.some((site) => !site.dynamic && site.specifier.startsWith("#"))) {
        if (!files.has(manifest.path) && files.size >= maximumFiles) {
          throw new ClosureError("too_many_files", `import closure exceeds ${maximumFiles} files`)
        }
        files.set(manifest.path, manifest.digest)
        edges.push({ specifier: "#", status: "resolved-file", resolved: manifest.path })
        if (!rowEdgesByFile.has(manifest.path)) {
          const manifestEdges: Array<RowEdge> = []
          rowEdgesByFile.set(manifest.path, manifestEdges)
          options.rows?.set(manifest.path, { path: manifest.path, digest: manifest.digest, edges: manifestEdges })
        }
      }
      for (const site of specifiers) {
        if (site.mode === "reference" && options.references !== true) continue
        if (site.mode === "glob" && !site.dynamic) {
          const expanded = await expandGlobSite(reader, root, path, site, options.io)
          if (expanded.status === "resolved") {
            globFacts.push(expanded.fact)
            for (const target of expanded.files) {
              pushEdgeUnique(edges, { specifier: site.specifier, status: "resolved-file", resolved: target })
              enqueueFile(target)
            }
          } else if (expanded.status === "unresolved") {
            const issueKey = `${path}\u0000${site.specifier}`
            pushEdgeUnique(edges, { specifier: site.specifier, status: "unresolved" })
            unresolved.set(issueKey, { file: path, specifier: site.specifier })
            unresolvedSiteKind.set(issueKey, "runtime")
          } else {
            pushEdgeUnique(edges, { specifier: site.specifier, status: "dynamic" })
            dynamic.set(`${path}\u0000${site.specifier}`, { file: path, specifier: site.specifier })
          }
          continue
        }
        const resolved = await resolveSpecifier(config, reader, path, site)
        const edge: RowEdge = site.mode === "reference" && resolved.status === "resolved-file" &&
            options.followReference?.(resolved.resolved!) === false
          ? { specifier: site.specifier, status: "dynamic" }
          : resolved
        edges.push(edge)
        switch (edge.status) {
          case "resolved-file": {
            enqueueFile(edge.resolved!)
            break
          }
          case "package": {
            packages.add(edge.packageName!)
            break
          }
          case "builtin": {
            break
          }
          case "unresolved": {
            const issueKey = `${path}\u0000${edge.specifier}`
            unresolved.set(issueKey, { file: path, specifier: edge.specifier })
            const isTypeOnlySite = site.mode === "import-type" ||
              site.mode === "augmentation" ||
              site.mode === "triple-slash-path" ||
              site.mode === "triple-slash-types" ||
              site.mode === "triple-slash-lib"
            // Runtime wins if a file has both a value and a type import of the same specifier.
            if (!unresolvedSiteKind.has(issueKey) || !isTypeOnlySite) {
              unresolvedSiteKind.set(issueKey, isTypeOnlySite ? "type-only" : "runtime")
            }
            break
          }
          case "dynamic": {
            dynamic.set(`${path}\u0000${edge.specifier}`, { file: path, specifier: edge.specifier })
            break
          }
        }
      }
    }
    pending.length = 0
    bytes = 0
  }
  const drainQueue = async () => {
    while (cursor < queue.length || pending.length > 0) {
      if (cursor === queue.length || pending.length >= 64 || bytes >= maximumModuleBytes) {
        await flush()
        continue
      }
      const path = queue[cursor++]!
      if (files.has(path)) continue
      if (files.size >= maximumFiles) {
        throw new ClosureError("too_many_files", `import closure exceeds ${maximumFiles} files`)
      }
      if (containedJoin(path) !== path || path === "") {
        throw new ClosureError(
          "invalid_entry",
          `closure entry is not a normalized workspace-relative path: ${JSON.stringify(path)}`
        )
      }
      const extension = extensionOf(path)
      const scannable = extension !== null && scannableExtensions.has(extension)
      let text: string | undefined
      let digest: string | undefined
      try {
        const absolute = NodePath.join(config.workspaceRoot, path)
        if (scannable) {
          const content = await readWorkspaceText(absolute, {
            root,
            io: options.io,
            limit: maximumModuleBytes,
            what: "module (parse bound)"
          })
          text = content.text
          digest = content.digest
        } else {
          digest = await SafeFs.digestFile(absolute, { root, io: options.io, what: "closure file" })
        }
        if (digest === undefined) throw new Error(`file does not exist: ${path}`)
      } catch (cause) {
        throw new ClosureError(
          entrySet.has(path) ? "missing_entry" : "unreadable",
          entrySet.has(path)
            ? `closure entry does not exist: ${path}: ${failureMessage(cause)}`
            : `closure file could not be read: ${path}: ${failureMessage(cause)}`
        )
      }
      files.set(path, digest)
      const edges: Array<RowEdge> = []
      rowEdgesByFile.set(path, edges)
      options.rows?.set(path, { path, digest, edges })
      if (text === undefined) continue
      const slash = path.lastIndexOf("/")
      const manifest = await reader.importsManifest(slash === -1 ? "" : path.slice(0, slash))
      const configDigest = manifest === null ? config.configDigest : sha256(canonicalJson({
        config: config.configDigest,
        importsManifest: { path: manifest.path, digest: manifest.digest }
      }))
      const key = rowCacheKey(digest, configDigest, path)
      pending.push({ path, text, digest, edges, manifest, key })
      bytes += Buffer.byteLength(text)
    }
  }

  await drainQueue()

  const evidenceParts: Array<ModuleEvidence.ModuleEvidence> = []
  if (options.compiler === true) {
    let compilerEvidence: ModuleEvidence.ModuleEvidence | undefined
    const compKey = compilerEvidenceCacheKey(config.configDigest, options.entries)
    const focus = [...files.keys()].sort(byCodeUnit)
    const recorder = cache === undefined ? undefined : CompilerInputs.record(root)
    if (cache !== undefined) {
      const stored = await cache.get(compKey)
      if (stored !== null && stored.exitOk && stored.target === compilerEvidenceCacheTarget) {
        const decoded = decodeStoredCompilerEvidence(stored.output)
        if (
          Option.isSome(decoded) &&
          decoded.value.inputDigest ===
            sha256(canonicalJson([compKey, focus, decoded.value.inputs, decoded.value.evidence.digest])) &&
          CompilerInputs.unchanged(root, decoded.value.inputs)
        ) {
          const verified = ModuleEvidence.decodeModuleEvidence(decoded.value.evidence)
          if (verified !== undefined) compilerEvidence = verified
        }
      }
    }
    if (compilerEvidence === undefined) {
      compilerEvidence = await ModuleEvidence.collectTypeScriptEvidence({
        workspaceRoot: config.workspaceRoot,
        entries: options.entries,
        tsconfig: config.tsconfigPath,
        configDigest: config.configDigest,
        observe: recorder?.observe,
        focusFiles: focus
      })
      const inputs = recorder?.snapshot() ?? []
      if (cache !== undefined && CompilerInputs.unchanged(root, inputs)) {
        await cache.put(compKey, {
          key: compKey,
          target: compilerEvidenceCacheTarget,
          label: config.tsconfigPath ?? options.entries[0] ?? "tsconfig.json",
          exitOk: true,
          output: {
            schemaVersion: ModuleEvidence.schemaVersion,
            inputs,
            inputDigest: sha256(canonicalJson([compKey, focus, inputs, compilerEvidence.digest])),
            evidence: compilerEvidence
          },
          storedAt: new Date().toISOString()
        }, { shared: false })
      }
    }
    evidenceParts.push(compilerEvidence)
  }
  if (options.evidence !== undefined) {
    evidenceParts.push(options.evidence)
  }

  const applyEvidencePass = async (merged: ModuleEvidence.ModuleEvidence): Promise<void> => {
    const unprovenVirtualByFromSpec = new Set<string>()
    const verifiedViteTargetsByFrom = new Map<string, Set<string>>()

    for (const vm of merged.virtualModules) {
      if (!vm.verifiedClosed && vm.specifier !== undefined) {
        unprovenVirtualByFromSpec.add(`${vm.from}\u0000${vm.specifier}`)
      }
    }

    for (;;) {
      const beforeQueueLength = queue.length
      for (const edge of merged.edges) {
        if (!files.has(edge.from)) continue
        const rowEdges = rowEdgesByFile.get(edge.from)!
        if (edge.status === "resolved-file") {
          const normalizedTo = containedJoin(edge.to)
          if (normalizedTo === null || normalizedTo === "") {
            const dynSpec = edge.specifier ?? edge.to
            pushEdgeUnique(rowEdges, { specifier: dynSpec, status: "dynamic" })
            dynamic.set(`${edge.from}\u0000${dynSpec}`, { file: edge.from, specifier: dynSpec })
            continue
          }
          if (await reader.kind(normalizedTo) !== "file") {
            const unresSpec = edge.specifier ?? normalizedTo
            pushEdgeUnique(rowEdges, { specifier: unresSpec, status: "unresolved" })
            unresolved.set(`${edge.from}\u0000${unresSpec}`, { file: edge.from, specifier: unresSpec })
            continue
          }
          pushEdgeUnique(rowEdges, {
            specifier: edge.specifier ?? normalizedTo,
            status: "resolved-file",
            resolved: normalizedTo
          })
          enqueueFile(normalizedTo)
          if (edge.verifiedClosed && edge.kind.startsWith("vite-")) {
            let targets = verifiedViteTargetsByFrom.get(edge.from)
            if (targets === undefined) {
              targets = new Set<string>()
              verifiedViteTargetsByFrom.set(edge.from, targets)
            }
            targets.add(normalizedTo)
          }
        } else if (edge.status === "package") {
          pushEdgeUnique(rowEdges, {
            specifier: edge.specifier ?? edge.to,
            status: "package",
            packageName: edge.to
          })
          packages.add(edge.to)
        } else {
          pushEdgeUnique(rowEdges, { specifier: edge.specifier ?? edge.to, status: "builtin" })
        }
      }

      for (const vm of merged.virtualModules) {
        if (!files.has(vm.from)) continue
        const rowEdges = rowEdgesByFile.get(vm.from)!
        for (const backing of vm.backingFiles) {
          const normalized = containedJoin(backing)
          if (normalized !== null && normalized !== "" && await reader.kind(normalized) === "file") {
            pushEdgeUnique(rowEdges, {
              specifier: vm.specifier ?? vm.id,
              status: "resolved-file",
              resolved: normalized
            })
            enqueueFile(normalized)
          }
        }
        if (!vm.verifiedClosed) {
          const dynSpec = vm.specifier ?? `virtual:${vm.id.replace(/^\0/, "")}`
          pushEdgeUnique(rowEdges, { specifier: dynSpec, status: "dynamic" })
          dynamic.set(`${vm.from}\u0000${dynSpec}`, { file: vm.from, specifier: dynSpec })
        }
      }

      for (const dyn of merged.unprovenDynamic) {
        if (!files.has(dyn.from)) continue
        const rowEdges = rowEdgesByFile.get(dyn.from)!
        pushEdgeUnique(rowEdges, { specifier: dyn.specifier, status: "dynamic" })
        dynamic.set(`${dyn.from}\u0000${dyn.specifier}`, { file: dyn.from, specifier: dyn.specifier })
      }

      for (const diag of merged.diagnostics) {
        if (diag.category !== "error" || !diag.resolutionRelated) continue
        const spec = `ts(${diag.code}): ${diag.message}`
        if (diag.file !== null) {
          if (!files.has(diag.file)) continue
          const rowEdges = rowEdgesByFile.get(diag.file)!
          pushEdgeUnique(rowEdges, { specifier: spec, status: "unresolved" })
          unresolved.set(`${diag.file}\u0000${spec}`, { file: diag.file, specifier: spec })
        } else {
          for (const entry of options.entries) {
            if (!files.has(entry)) continue
            const rowEdges = rowEdgesByFile.get(entry)!
            pushEdgeUnique(rowEdges, { specifier: spec, status: "unresolved" })
            unresolved.set(`${entry}\u0000${spec}`, { file: entry, specifier: spec })
          }
        }
      }

      if (queue.length === beforeQueueLength) break
      await drainQueue()
    }

    // Discharge syntax-unresolved specifiers ONLY when proven closed by verified
    // evidence with no unproven virtual invalidation on the same `(from, specifier)`.
    const dischargeUnresolved = (from: string, specifier: string, replacementEdges: ReadonlyArray<RowEdge>): void => {
      const key = `${from}\u0000${specifier}`
      if (!unresolved.has(key) || unprovenVirtualByFromSpec.has(key)) return
      unresolved.delete(key)
      const rowEdges = rowEdgesByFile.get(from)
      if (rowEdges === undefined) return
      for (let i = rowEdges.length - 1; i >= 0; i -= 1) {
        const existing = rowEdges[i]!
        if (existing.status === "unresolved" && existing.specifier === specifier) {
          rowEdges.splice(i, 1)
        }
      }
      for (const replacement of replacementEdges) pushEdgeUnique(rowEdges, replacement)
    }

    for (const fact of merged.resolvedSpecifiers) {
      if (!fact.verifiedClosed || !files.has(fact.from)) continue
      const key = `${fact.from}\u0000${fact.specifier}`
      if (!unresolved.has(key) || unprovenVirtualByFromSpec.has(key)) continue
      const siteKind = unresolvedSiteKind.get(key) ?? "runtime"
      if (siteKind === "runtime" && fact.source === "typescript-compiler" && fact.typeOnly === true) continue
      if (fact.status === "resolved-file") {
        if (fact.targets.length === 0 || !fact.targets.every((target) => files.has(target))) continue
        dischargeUnresolved(
          fact.from,
          fact.specifier,
          fact.targets.map((target) => ({ specifier: fact.specifier, status: "resolved-file", resolved: target }))
        )
      } else if (fact.status === "package" && fact.packageName !== undefined) {
        packages.add(fact.packageName)
        dischargeUnresolved(fact.from, fact.specifier, [{
          specifier: fact.specifier,
          status: "package",
          packageName: fact.packageName
        }])
      } else if (fact.status === "builtin") {
        dischargeUnresolved(fact.from, fact.specifier, [{ specifier: fact.specifier, status: "builtin" }])
      }
    }

    if (merged.viteAliases.length > 0) {
      for (const [key, issue] of [...unresolved.entries()]) {
        if (unprovenVirtualByFromSpec.has(key)) continue
        const viteTargets = verifiedViteTargetsByFrom.get(issue.file)
        if (viteTargets === undefined || viteTargets.size === 0) continue
        const candidates = ModuleEvidence.viteAliasCandidates(merged.viteAliases, stripQuery(issue.specifier))
        if (candidates.length === 0) continue
        const matched = [...viteTargets]
          .filter((target) =>
            candidates.some((candidate) => ModuleEvidence.targetMatchesCandidateStem(candidate, target))
          )
          .sort(byCodeUnit)
        if (matched.length > 0 && matched.every((target) => files.has(target))) {
          dischargeUnresolved(
            issue.file,
            issue.specifier,
            matched.map((target) => ({ specifier: issue.specifier, status: "resolved-file", resolved: target }))
          )
        }
      }
    }
  }

  if (evidenceParts.length > 0) {
    const mergedInput = ModuleEvidence.mergeEvidence(evidenceParts)
    await applyEvidencePass(mergedInput)
  }

  if (options.collectedEvidence !== undefined) {
    if (evidenceParts.length > 0 || globFacts.length > 0) {
      const staticGlobEvidence = globFacts.length > 0
        ? ModuleEvidence.buildModuleEvidence({
          sources: [],
          edges: [],
          resolvedSpecifiers: [],
          virtualModules: [],
          unprovenDynamic: [],
          diagnostics: [],
          globs: globFacts,
          viteAliases: []
        })
        : undefined
      options.collectedEvidence.current = ModuleEvidence.mergeEvidence([
        ...evidenceParts,
        ...(staticGlobEvidence === undefined ? [] : [staticGlobEvidence])
      ])
    } else {
      options.collectedEvidence.current = undefined
    }
  }

  return {
    result: {
      files: [...files.keys()].sort().map((path) => ({ path, digest: files.get(path)! })),
      packages: [...packages].sort(),
      unresolved: sortedIssues(unresolved),
      dynamic: sortedIssues(dynamic)
    },
    stats: { parsed, cached }
  }
}

/**
 * Maps one anchored base onto its workspace-relative package path.
 *
 * @category expansion
 * @since 0.1.0
 */
export const packageDirectoryOf = (workspaceRoot: string, base: string): string => {
  if (base === "") return ""
  const relative = Path.containedRelative(NodePath.resolve(workspaceRoot), base)
  if (relative === undefined) {
    throw new ResolverConfigError("outside_workspace", `anchored source is declared outside the workspace: ${base}`)
  }
  if (relative === "") return ""
  return posix(relative)
}

/**
 * Expands anchored sources to a sorted set of workspace-relative files.
 *
 * Globs expand through `Input.expandGlob`, so package scope, `.gitignore`,
 * and host-state exclusion apply exactly as they do to declared inputs.
 * Declared files that do not exist are dropped when `requireFiles` is false
 * and refused loudly when it is true.
 *
 * @category expansion
 * @since 0.1.0
 */
export const expandAnchoredSources = async (options: {
  readonly workspaceRoot: string
  readonly cacheDirectory?: string | undefined
  readonly sources: ReadonlyArray<Compose.AnchoredSource>
  readonly requireFiles: boolean
}): Promise<ReadonlyArray<string>> => {
  const found = new Set<string>()
  for (const { base, source } of options.sources) {
    const packageDirectory = packageDirectoryOf(options.workspaceRoot, base)
    if (source._tag === "File") {
      const path = Input.resolvePath(packageDirectory, source.path)
      try {
        await NodeFs.access(NodePath.join(options.workspaceRoot, path))
        found.add(path)
      } catch {
        if (options.requireFiles) {
          throw new ClosureError("missing_entry", `declared entry file does not exist: ${path}`)
        }
      }
      continue
    }
    const matches = await Input.expandGlob(options.workspaceRoot, packageDirectory, source, {
      cacheDirectory: options.cacheDirectory
    })
    for (const match of matches) {
      const basename = NodePath.posix.basename(match)
      // PACKAGE/WORKSPACE modules are build declarations, not members of a
      // source glob. They remain available when named explicitly as S.file.
      if (!Input.isDeclarationFileName(basename) && !isWorkspaceFileName(basename)) found.add(match)
    }
  }
  return [...found].sort()
}

/**
 * Options shared by the resolver layers.
 *
 * `cache` is the store per-file rows are memoized in; omit it and every
 * closure parses from scratch. `tsconfig` overrides the workspace-relative
 * tsconfig; the default honours a root `tsconfig.json` when present.
 *
 * @category models
 * @since 0.1.0
 */
export interface LiveOptions {
  readonly workspaceRoot: string
  readonly cacheDirectory?: string | undefined
  readonly tsconfig?: string | undefined
  readonly cache?: CacheStore | undefined
  readonly compiler?: boolean | undefined
  readonly evidence?: ModuleEvidence.ModuleEvidence | undefined
}

/**
 * Loads the resolver configuration, expands anchored entry sources, and
 * computes the closure — the one-call surface the package executor binds.
 *
 * @category closure
 * @since 0.1.0
 */
export const closureOfEntries = async (
  options: LiveOptions,
  entries: ReadonlyArray<Compose.AnchoredSource>
): Promise<Compose.ClosureResult> => {
  const config = await loadResolverConfig({
    workspaceRoot: options.workspaceRoot,
    tsconfig: options.tsconfig
  })
  const files = await expandAnchoredSources({
    workspaceRoot: options.workspaceRoot,
    cacheDirectory: options.cacheDirectory,
    sources: entries,
    requireFiles: true
  })
  const outcome = await computeClosure({
    config,
    entries: files,
    cache: options.cache,
    compiler: options.compiler,
    evidence: options.evidence
  })
  return outcome.result
}

/**
 * Implements the `smithers-build/import-closure` action with the resolver.
 *
 * @category layers
 * @since 0.1.0
 */
export const ImportClosureLive = (
  options: LiveOptions
): Layer.Layer<Action.Requirement<"smithers-build/import-closure">, never, FlowRuntime.FlowRuntime> =>
  Compose.ResolveImportClosure.toLayer((payload) =>
    Effect.tryPromise({
      try: () => closureOfEntries(options, payload.entries),
      catch: (cause) =>
        cause instanceof Compose.ImportClosureError
          ? cause
          : new Compose.ImportClosureError({ message: failureMessage(cause) })
    })
  )

const issueLimit = 200

const cappedIssues = (issues: ReadonlyArray<Compose.ClosureIssue>): ReadonlyArray<Compose.ClosureIssue> =>
  issues.slice(0, issueLimit)

/**
 * Reduces one file-algebra operand to its path set. A closure operand with
 * unresolved or dynamic rows fails closed with a typed `FilesTestError`.
 *
 * @category expansion
 * @since 0.1.0
 */
export const operandPaths = async (
  options: LiveOptions,
  operand: Compose.FilesCheckOperand,
  side: "left" | "right"
): Promise<ReadonlyArray<string>> => {
  if (operand._tag === "SourceSet") {
    return expandAnchoredSources({
      workspaceRoot: options.workspaceRoot,
      cacheDirectory: options.cacheDirectory,
      sources: operand.sources,
      requireFiles: false
    })
  }
  const closure = await closureOfEntries(options, operand.entries)
  if (closure.unresolved.length > 0 || closure.dynamic.length > 0) {
    throw new Compose.FilesTestError({
      message: `the ${side} closure is incomplete (${closure.unresolved.length} unresolved, ` +
        `${closure.dynamic.length} dynamic import(s)); the check fails closed rather than ` +
        `reasoning from an incomplete file set`,
      leftover: [],
      unresolved: cappedIssues(closure.unresolved),
      dynamic: cappedIssues(closure.dynamic)
    })
  }
  return closure.files.map((file) => file.path)
}

/**
 * Implements the `smithers-build/files-difference` action: expands both
 * operands, subtracts right from left by path, and requires emptiness.
 *
 * @category layers
 * @since 0.1.0
 */
export const CheckFilesDifferenceLive = (
  options: LiveOptions
): Layer.Layer<Action.Requirement<"smithers-build/files-difference">, never, FlowRuntime.FlowRuntime> =>
  Compose.CheckFilesDifference.toLayer((payload) =>
    Effect.tryPromise({
      try: async () => {
        const left = await operandPaths(options, payload.left, "left")
        const right = new Set(await operandPaths(options, payload.right, "right"))
        const leftover = left.filter((path) => !right.has(path))
        if (leftover.length > 0) {
          throw new Compose.FilesTestError({
            message: `expected the file-set difference to be empty, but ${leftover.length} file(s) ` +
              `in the left set are missing from the right set`,
            leftover: leftover.slice(0, issueLimit),
            unresolved: [],
            dynamic: []
          })
        }
        return undefined
      },
      catch: (cause) =>
        cause instanceof Compose.FilesTestError
          ? cause
          : new Compose.FilesTestError({
            message: failureMessage(cause),
            leftover: [],
            unresolved: [],
            dynamic: []
          })
    })
  )
