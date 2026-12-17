/**
 * Consumer-side TypeScript declaration eligibility on resolved config layers.
 * Hosts resolve extends and collect producer evidence before calling this rule.
 *
 * @since 1.0.0
 */

import { normalizePosix } from "./Paths.ts"

/**
 * One config in base-first order. Paths are workspace relative, with "" at the root.
 * @category models
 * @since 1.0.0
 */
export interface DeclarationLayer {
  readonly dir: string
  readonly compilerOptions: Readonly<Record<string, unknown>>
  readonly vibe?: Readonly<Record<string, unknown>> | undefined
  readonly files?: ReadonlyArray<string> | undefined
  readonly include?: ReadonlyArray<string> | undefined
  readonly references?: ReadonlyArray<string> | undefined
}

/**
 * Only known declaration outputs and the package manifest can be exempt.
 * @category models
 * @since 1.0.0
 */
export interface DeclarationProducer {
  readonly packageDir: string
  readonly outDirs?: ReadonlyArray<string> | undefined
  readonly manifestPath?: string | undefined
}

/**
 * Reason for refusing a narrowed consumer key, with the supplying config's index.
 * @category models
 * @since 1.0.0
 */
export interface DeclarationIssue {
  readonly layer: number
  readonly field: string
  readonly reason: string
  readonly pattern?: string
  readonly producer?: string
}

/** A TypeScript declaration file.
 * @category guards
 * @since 1.0.0
 */
export const isDeclarationFile = (path: string): boolean => /\.d\.[cm]?ts$/i.test(path)

/** A source entry that can bypass emitted declarations.
 * @category guards
 * @since 1.0.0
 */
export const isSourceCodeTarget = (path: string): boolean =>
  /\.(?:tsx?|mts|cts|vibex?)$/i.test(path) && !isDeclarationFile(path)

const within = (path: string, dir: string): boolean => dir === "" || path === dir || path.startsWith(dir + "/")

const prefix = (path: string): string => {
  const wildcard = path.search(/[*?[]|(?<!\$)\{/)
  if (wildcard < 0) return path
  const slash = path.lastIndexOf("/", wildcard)
  return slash < 0 ? "." : path.slice(0, slash) || "/"
}

const resolveSnapshot = (dir: string, path: string, configDir: string): string | undefined => {
  if (/^(?:[~/]|[A-Za-z]:)/.test(path) || path.includes("\\")) return undefined
  const expanded = path.replaceAll("${configDir}", () => "/" + configDir)
  return normalizePosix(expanded.startsWith("/") ? expanded : dir + "/" + expanded)
}

const strings = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

/**
 * Determine which effective consumer settings can expose producer source.
 * The last layer defining a setting wins. The optional host resolver supports
 * native absolute paths and must return a workspace-relative path or undefined.
 * An empty result only proves the config checks, not the producer manifests,
 * incremental state or other inputs the build planner must verify.
 *
 * @category declarations
 * @since 1.0.0
 */
export const declarationBoundary = (
  layers: ReadonlyArray<DeclarationLayer>,
  producers: ReadonlyArray<DeclarationProducer>,
  resolve: (dir: string, path: string, configDir: string) => string | undefined = resolveSnapshot
): ReadonlyArray<DeclarationIssue> => {
  const issues: Array<DeclarationIssue> = []
  const child = layers.length - 1
  if (child < 0) return issues
  const configDir = layers[child]!.dir
  const options = new Map<string, { readonly layer: number; readonly value: unknown }>()
  for (const [layer, config] of layers.entries()) {
    for (const field of ["customConditions", "moduleSuffixes", "baseUrl", "paths", "rootDirs", "typeRoots"]) {
      const value = config.compilerOptions[field]
      if (value !== undefined) options.set(field, { layer, value })
    }
    if (config.vibe?.["sidecarDir"] !== undefined) {
      options.set("sidecarDir", { layer, value: config.vibe["sidecarDir"] })
    }
    for (const field of ["files", "include", "references"] as const) {
      const value = config[field]
      if (value !== undefined) options.set(field, { layer, value })
    }
  }
  const invalid = (layer: number, field: string) => {
    issues.push({ layer, field, reason: "consumer-tsconfig-invalid-" + field })
  }
  for (const field of ["customConditions", "moduleSuffixes"]) {
    const setting = options.get(field)
    if (setting === undefined) continue
    const { layer, value } = setting
    if (!strings(value)) invalid(layer, field)
    else if (field === "customConditions" ? value.length > 0 : value.some((suffix) => suffix !== "")) {
      const code = field === "customConditions" ? "custom-conditions" : "module-suffixes"
      issues.push({ layer, field, reason: "consumer-tsconfig-" + code })
    }
  }

  const check = (layer: number, field: string, pattern: string, glob: boolean, base = layers[layer]!.dir) => {
    const path = resolve(base, glob ? prefix(pattern) : pattern, configDir)
    if (producers.length === 0) return path
    for (const producer of producers) {
      if (path !== undefined) {
        if (producer.outDirs?.some((out) => within(path, out))) {
          if (!isSourceCodeTarget(pattern)) continue
        } else if (within(path, producer.packageDir)) {
          if (path === producer.manifestPath) continue
        } else if (!glob || !within(producer.packageDir, path)) continue
      }
      issues.push({
        layer,
        field,
        pattern,
        producer: path === undefined ? "outside-repo" : producer.packageDir,
        reason: `consumer-tsconfig-${field}-escape:${pattern}->${path ?? "outside-repo"}`
      })
      break
    }
    return path
  }

  const base = options.get("baseUrl")
  let baseUrl: string | undefined
  if (base !== undefined) {
    if (typeof base.value !== "string") invalid(base.layer, "baseUrl")
    else baseUrl = check(base.layer, "baseUrl", base.value, true)
  }
  const paths = options.get("paths")
  if (paths !== undefined) {
    const { layer, value } = paths
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(layer, "paths")
    else {
      for (const mapping of Object.values(value)) {
        if (!strings(mapping)) invalid(layer, "paths")
        else for (const path of mapping) check(layer, "paths", path, path.includes("*"), baseUrl)
      }
    }
  }

  for (const field of ["rootDirs", "typeRoots", "sidecarDir", "files", "include", "references"]) {
    const setting = options.get(field)
    if (setting === undefined) continue
    const { layer, value } = setting
    if (field === "sidecarDir") {
      if (typeof value !== "string") invalid(layer, field)
      else check(layer, field, value, true)
    } else if (!strings(value)) invalid(layer, field)
    else for (const path of value) check(layer, field, path, field !== "files")
  }
  if (issues.length === 0 && !options.has("files") && !options.has("include")) {
    check(child, "default-include", "**/*", true)
  }
  return issues
}
