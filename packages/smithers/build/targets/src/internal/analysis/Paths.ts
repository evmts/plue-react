/**
 * Workspace labels, path classification and matching for snapshot analysis.
 *
 * @since 1.0.0
 */

const DOCS_EXT = new Set([".md", ".mdx", ".txt", ".rst", ".adoc", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"])
/** Whether an extension identifies a documentation asset.
 * @category guards
 * @since 1.0.0
 * @throws {never}
 */
export const isDocsExtension = (ext: string): boolean => DOCS_EXT.has(ext.toLowerCase())

const DOCS_BASENAME = /^(?:readme|license|copying|notice|changelog|authors|contributors|contributing|code_of_conduct)/i

/**
 * Regex matching build, manifest, lockfile and workflow configuration files.
 *
 * @category constants
 * @since 1.0.0
 */
export const CONFIG_FILE_PATTERN =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|tsconfig(?:\.[^/]+)?\.json|cargo\.toml|cargo\.lock|go\.mod|go\.sum|pyproject\.toml|poetry\.lock|requirements[^/]*\.txt|gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?|makefile|justfile|dockerfile(?:\.[^/]+)?|workspace(?:\.[^/]+)?|package\.(?:ts|vibe)|\.github\/workflows\/.+|[^/]+\.config\.[^/]+)$/i

/**
 * Regex matching test file paths across common language conventions.
 *
 * @category constants
 * @since 1.0.0
 */
export const TEST_PATH_PATTERN = /(^|[/._-])(tests?|spec|__tests__)([/._-]|$)/i

/**
 * Extract the project directory from a target label.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const projectOfLabel = (label: string): string => {
  const path = label.replace(/#.*$/, "").replace(/^\/\//, "").replace(/:[^:]*$/, "")
  return path === "" ? "." : path
}

/**
 * Extract normalized lowercase extension from a file path, or `(none)`.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const extensionOfPath = (file: string): string => {
  const slash = file.lastIndexOf("/")
  const name = slash === -1 ? file : file.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot).toLowerCase() : "(none)"
}

/**
 * Check whether a file path is documentation or static image asset only.
 *
 * @category features
 * @since 1.0.0
 * @throws {never}
 */
export const isDocsFile = (file: string): boolean => {
  const normalized = file.toLowerCase()
  const slash = normalized.lastIndexOf("/")
  const base = slash === -1 ? normalized : normalized.slice(slash + 1)
  if (DOCS_BASENAME.test(base)) return true
  return isDocsExtension(extensionOfPath(normalized))
}

/**
 * Linear-time, ReDoS-free wildcard matcher supporting `*` and `**`.
 *
 * @category matching
 * @since 1.0.0
 * @throws {never}
 */
export const matchesPattern = (pattern: string, value: string): boolean => {
  let pi = 0
  let vi = 0
  let starPi = -1
  let starVi = -1
  let starMatchesSlash = false
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === "*") {
      const doubleStar = pattern[pi + 1] === "*"
      starMatchesSlash = doubleStar
      pi += doubleStar ? 2 : 1
      if (doubleStar && pattern[pi] === "/") pi += 1
      starPi = pi
      starVi = vi
    } else if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi += 1
      vi += 1
    } else if (starPi !== -1 && (starMatchesSlash || value[starVi] !== "/")) {
      starVi += 1
      vi = starVi
      pi = starPi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1
  return pi === pattern.length
}

/**
 * Deterministic code-unit string comparator (`-1`, `0`, `1`).
 *
 * @category hashing
 * @since 1.0.0
 * @throws {never}
 */
export const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/**
 * Normalize a relative path without traversing above the workspace.
 * @private
 * @since 1.0.0
 */
export const normalizePosix = (raw: string): string | undefined => {
  const parts: Array<string> = []
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length === 0) return undefined
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.join("/")
}
