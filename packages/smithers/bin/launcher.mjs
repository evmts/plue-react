/**
 * Runtime selection and fast-build command routing for `bin/smithers.mjs`.
 *
 * Kept pure and dependency-free so the launcher stays tiny on every start and
 * tests can verify every routing and fallback edge directly.
 */
import * as Module from "node:module"
import { fileURLToPath } from "node:url"

/** Build execution verbs that live wholly in `@smthrs/build-cli` and need no durable engine at startup. */
export const buildOnlyVerbs = new Set(["ci", "build", "test", "lint", "docs", "bench", "affected", "target"])

/** Flags that need unified help/discovery, compatibility normalization, or protocol transports. */
export const unifiedOnlyFlags = new Set([
  "--",
  "--help",
  "-h",
  "--version",
  "--mcp",
  "--no-mcp",
  "--http",
  "--llms",
  "--llms-full",
  "--schema",
  "--incur-update-check",
  "--update",
  "--root",
  "--quiet",
  "--no-quiet",
  "--no-json",
  "--no-silent",
  "--no-verbose",
  "--backend",
  "--mcp-config",
  "--filter-output",
  "--token-limit",
  "--token-offset"
])

export const unifiedOnlyPrefixes = [
  "--root=",
  "--quiet=",
  "--json=",
  "--silent=",
  "--verbose=",
  "--mcp=",
  "--http=",
  "--backend=",
  "--mcp-config=",
  "--filter-output=",
  "--token-limit=",
  "--token-offset="
]

const booleanLiterals = new Set(["true", "false", "1", "0", "yes", "no", "y", "n", "on", "off"])

/**
 * Whether `args` can run directly on `@smthrs/build-cli` without importing the durable engine,
 * control plane, MCP server, or backend command tree. Any ambiguity falls back to the full CLI.
 */
export const isFastBuildCommand = (
  args,
  { versions = process.versions, registerHooks = Module.registerHooks } = {}
) => {
  if (versions?.bun !== undefined || typeof registerHooks !== "function") return false
  if (!Array.isArray(args) || args.length < 2 || !buildOnlyVerbs.has(args[0])) return false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (unifiedOnlyFlags.has(arg) || unifiedOnlyPrefixes.some((prefix) => arg.startsWith(prefix))) return false
    if (
      (arg === "--json" || arg === "--silent" || arg === "--verbose") &&
      args[index + 1] !== undefined && booleanLiterals.has(args[index + 1])
    ) {
      return false
    }
  }
  return true
}

/**
 * Whether an import failure while loading a precompiled bundle should cleanly
 * fall back before command execution begins. Only bundle-local missing files
 * or syntax corruption qualify; broken external dependencies still surface.
 */
export const isBundleLoadFallbackError = (cause, bundleUrl) => {
  if (cause instanceof SyntaxError) return true
  const dirUrl = new URL("./", bundleUrl).href
  if (cause?.code === "ERR_MODULE_NOT_FOUND") {
    return typeof cause.url === "string" && cause.url.startsWith(dirUrl)
  }
  if (cause?.code === "ENOENT") {
    const dirPath = fileURLToPath(dirUrl)
    return typeof cause.path === "string" && cause.path.startsWith(dirPath)
  }
  return false
}

/**
 * Picks which CLI runtime entry the launcher runs for this invocation.
 *
 * A source checkout always runs the working-tree TypeScript sources, never any
 * stale `dist` output. Published installs prefer the lightweight precompiled
 * build bundle for eligible build/CI commands, fall back to the full bundle,
 * and fall back further to `dist/esm` when bundles are absent, disabled, or
 * running on an unsupported Node release.
 */
export const selectRuntime = ({
  args,
  checkout,
  nodeSupported,
  hasBuildBundle,
  hasFullBundle,
  hasBuiltEntry,
  hasBundleOrigin,
  versions = process.versions,
  registerHooks = Module.registerHooks,
  env = process.env
}) => {
  const fastBuild = isFastBuildCommand(args, { versions, registerHooks })
  if (checkout) return fastBuild ? "source-fast" : "source"

  const bundlesEnabled =
    nodeSupported &&
    versions?.bun === undefined &&
    typeof registerHooks === "function" &&
    hasBundleOrigin &&
    env?.SMITHERS_DISABLE_BUNDLE !== "1"

  const buildBundleEligible = bundlesEnabled && hasBuildBundle && env?.SMITHERS_DISABLE_BUILD_BUNDLE !== "1"
  const fullBundleEligible = bundlesEnabled && hasFullBundle

  if (args.length === 1 && args[0] === "--version" && (fullBundleEligible || buildBundleEligible)) {
    return "version"
  }
  if (fastBuild && buildBundleEligible) return "build-bundle"
  if (fullBundleEligible) return "full-bundle"
  if (hasBuiltEntry) return fastBuild && nodeSupported ? "built-fast" : "built"
  return fastBuild ? "source-fast" : "source"
}
