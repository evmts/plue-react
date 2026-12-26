/**
 * Conservative static inspection of Vitest configuration files and test-file
 * discovery from git file listings.
 *
 * Never executes repository code. Extracts only statically verifiable config
 * settings (`environment`, `coverage`, `include`, `exclude`, `setupFiles`) and
 * walks local relative imports to build the shared config input set. Dynamic
 * configs, `globalSetup`, `projects`/`workspace`, non-isolated suites, and
 * custom sequencers fail closed with specific diagnostics.
 *
 * @since 1.0.0
 */

import { findNodeAtLocation, type Node, type ParseError, parseTree } from "jsonc-parser"
import { type ReadRepoFile, resolveRepoPath } from "./Tsconfig.ts"
import { join, resolveFile } from "./Workspace.vibe"

/**
 * Diagnostic codes produced while inspecting a Vitest configuration file.
 *
 * @category models
 * @since 1.0.0
 */
export type VitestConfigDiagnosticCode =
  | "vitest-workspace-projects"
  | "vitest-config-outside-repo"
  | "vitest-config-unreadable"
  | "vitest-config-dynamic"
  | "vitest-global-setup"
  | "vitest-non-isolated"
  | "vitest-custom-sequence"
  | "vitest-dynamic-environment"
  | "vitest-dynamic-include"

/**
 * One actionable diagnostic from Vitest config inspection.
 *
 * @category models
 * @since 1.0.0
 */
export interface VitestConfigDiagnostic {
  readonly code: VitestConfigDiagnosticCode
  readonly message: string
}

/**
 * Statically verified Vitest configuration facts.
 *
 * @category models
 * @since 1.0.0
 */
export interface ParsedVitestConfig {
  readonly config: string | undefined
  readonly configFiles: ReadonlyArray<string>
  readonly environment: string | undefined
  readonly coverageEnabled: boolean | undefined
  readonly hasThresholds: boolean
  readonly include: ReadonlyArray<string> | undefined
  readonly exclude: ReadonlyArray<string> | undefined
  readonly diagnostics: ReadonlyArray<VitestConfigDiagnostic>
}

const diag = (code: VitestConfigDiagnosticCode, message: string): VitestConfigDiagnostic => ({ code, message })

const workspaceConfigNames = [
  "vitest.workspace.ts",
  "vitest.workspace.mts",
  "vitest.workspace.cts",
  "vitest.workspace.js",
  "vitest.workspace.mjs",
  "vitest.workspace.cjs",
  "vitest.workspace.json"
]

const defaultConfigNames = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs"
]

const defaultExcludedPath = /(?:^|\/)(?:node_modules|\.git)(?:\/|$)/
const defaultTestSuffix = /\.(?:test|spec)\.[cm]?[jt]sx?$/

const dirnameOf = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? "" : path.slice(0, slash)
}

/** Strips JS/TS comments while preserving quoted string literals. */
const stripComments = (source: string): string => {
  let out = ""
  let index = 0
  while (index < source.length) {
    const ch = source[index]!
    const next = source[index + 1]
    if (ch === "'" || ch === "\"" || ch === "`") {
      out += ch
      index += 1
      while (index < source.length) {
        const inner = source[index]!
        out += inner
        index += 1
        if (inner === "\\" && index < source.length) {
          out += source[index]!
          index += 1
        } else if (inner === ch) {
          break
        }
      }
      continue
    }
    if (ch === "/" && next === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (ch === "/" && next === "*") {
      index += 2
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1
      index += 2
      out += " "
      continue
    }
    out += ch
    index += 1
  }
  return out
}

const extractStringArray = (text: string, key: string): ReadonlyArray<string> | "dynamic" | undefined => {
  const start = new RegExp(`\\b${key}\\s*:\\s*`, "g")
  const match = start.exec(text)
  if (match === null) return undefined
  const after = text.slice(match.index + match[0].length)
  if (!after.startsWith("[")) return "dynamic"
  const close = after.indexOf("]")
  if (close < 0) return "dynamic"
  const body = after.slice(1, close).trim()
  if (body === "") return []
  const items: Array<string> = []
  // A brace glob may contain commas inside one string. Require a full
  // sequence of quoted literals rather than interpreting expressions.
  const literal = /\s*(["'])([^"'\\$]+)\1\s*(?:,|$)/y
  while (literal.lastIndex < body.length) {
    const quoted = literal.exec(body)
    if (quoted === null) return "dynamic"
    items.push(quoted[2]!)
  }
  return items
}

const extractSetupFiles = (text: string): ReadonlyArray<string> | "dynamic" | undefined => {
  const match = /\bsetupFiles\s*:\s*/.exec(text)
  if (match === null) return undefined
  const after = text.slice(match.index + match[0].length)
  const single = /^["']([^"'`\\$]+)["']/.exec(after)
  if (single !== null) return [single[1]!]
  return extractStringArray(text, "setupFiles")
}

const collectLocalImports = (
  entry: string,
  files: ReadonlySet<string>,
  readFile: ReadRepoFile
): ReadonlyArray<string> => {
  const seen = new Set<string>([entry])
  const queue: Array<readonly [path: string, depth: number]> = [[entry, 0]]
  const importPattern = /(?:import|export)\s+(?:[^"'`]+?\s+from\s+)?["'](\.\.?\/[^"'`]+)["']/g
  while (queue.length > 0) {
    const [current, depth] = queue.shift()!
    if (depth >= 8) continue
    const raw = readFile(current)
    if (typeof raw !== "string") continue
    const dir = dirnameOf(current)
    const stripped = stripComments(raw)
    for (const match of stripped.matchAll(importPattern)) {
      const target = join(dir, match[1]!)
      if (target === undefined) continue
      const resolved = resolveFile(target, files)
      if (resolved !== undefined && !seen.has(resolved)) {
        seen.add(resolved)
        queue.push([resolved, depth + 1])
      }
    }
  }
  return [...seen].sort()
}

const extractBraceBlock = (text: string, openIndex: number): string | undefined => {
  let depth = 0
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index]!
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return text.slice(openIndex, index + 1)
    }
  }
  return undefined
}

// Translate only literal config objects to a syntax tree. Repeated keys,
// computed properties, shorthand, functions and spreads keep the suite whole.
// Literal strings are tokenized first so a glob cannot introduce a property.
const staticConfig = (text: string): Node | undefined => {
  const body = text.trim().replace(/^(?:import\s+[^\n;]+[;\n]\s*)+/, "")
  if (/^export\s+default\s+defineConfig\b/.test(body)) {
    const bindings = text.trim().slice(0, -body.length).split(/[;\n]/).filter((line) => /\bdefineConfig\b/.test(line))
    if (
      bindings.length !== 1 ||
      !/^\s*import\s*\{\s*defineConfig\s*,?\s*\}\s*from\s*["']vitest\/config["']\s*$/.test(bindings[0]!)
    ) {
      return undefined
    }
  }
  const match = /^(?:export\s+default\s+(?:defineConfig\s*\(\s*)?|module\.exports\s*=\s*)(\{[\s\S]*\})\s*\)?\s*;?$/
    .exec(body)
  if (!match || match[1]!.includes("\\")) return undefined
  let ambiguous = false
  const json = match[1]!.replace(/"[^"\n]*"|'[^'\n]*'|\b[a-zA-Z]+\s*:/g, (token, offset: number) => {
    if (token.endsWith(":")) return JSON.stringify(token.slice(0, -1).trim()) + ":"
    if (/^\s*:/.test(match[1]!.slice(offset + token.length))) ambiguous = true
    return JSON.stringify(token.slice(1, -1))
  })
  const errors: Array<ParseError> = []
  const root = parseTree(json, errors, { allowTrailingComma: true, disallowComments: true })
  if (!root || errors.length > 0 || ambiguous) return undefined
  const allowed: Record<string, ReadonlyArray<string>> = {
    root: ["test"],
    test: ["include", "exclude", "environment", "setupFiles", "coverage", "isolate"],
    coverage: ["provider", "enabled", "thresholds", "include", "exclude"],
    thresholds: ["lines", "branches", "functions", "statements"]
  }
  const valid = (node: Node, scope: string): boolean => {
    if (node.type !== "object") return false
    const seen = new Set<string>()
    // parseTree gives every object and array a children list, including empty literals.
    for (const field of node.children!) {
      const key: unknown = field.children?.[0]?.value
      const value = field.children?.[1]
      if (!value || typeof key !== "string" || !allowed[scope]?.includes(key) || seen.has(key)) return false
      seen.add(key)
      if (Object.hasOwn(allowed, key)) {
        if (!valid(value, key)) return false
      } else if (key === "include" || key === "exclude" || (key === "setupFiles" && value.type !== "string")) {
        if (value.type !== "array" || value.children?.some((item) => item.type !== "string")) return false
      } else if (key === "isolate" || key === "enabled") {
        if (value.type !== "boolean") return false
      } else if (value.type !== (scope === "thresholds" ? "number" : "string")) return false
    }
    return true
  }
  return valid(root, "root") ? root : undefined
}

const hasBraceOverlap = (pattern: string): boolean => {
  let open = false
  for (const ch of pattern) {
    if (ch === "{") {
      if (open) return true
      open = true
    } else if (ch === "}") {
      if (!open) return true
      open = false
    }
  }
  return open
}

const compileGlob = (pattern: string): RegExp | undefined => {
  const clean = pattern.replace(/^\.\//, "")
  const invalid = clean === "" || clean.startsWith("/") || clean.includes("..") ||
    hasBraceOverlap(clean) || /[[\]()]/.test(clean)
  if (invalid || /[!@+\\]/.test(clean)) return undefined
  // A globstar can cross directories only as a complete path segment.
  if (clean.split("/").some((segment) => !segment || segment === "." || (segment.includes("**") && segment !== "**"))) {
    return undefined
  }
  let regex = "^"
  for (let index = 0; index < clean.length; index += 1) {
    const ch = clean[index]!
    if (ch === "*" && clean[index + 1] === "*") {
      if (clean[index + 2] === "/") {
        regex += "(?:.*/)?"
        index += 2
      } else {
        regex += ".*"
        index += 1
      }
    } else if (ch === "*") {
      regex += "[^/]*"
    } else if (ch === "?") {
      regex += "[^/]"
    } else if (ch === "{") {
      const close = clean.indexOf("}", index + 1)
      const alternatives = clean.slice(index + 1, close).split(",")
      if (alternatives.length < 2 || alternatives.some((value) => !/^[a-zA-Z0-9._-]+$/.test(value))) return undefined
      const options = alternatives.map((value) => value.replaceAll(".", "\\."))
      regex += `(?:${options.join("|")})`
      index = close
    } else {
      regex += ch.replace(/[.+^$|\\]/g, "\\$&")
    }
  }
  return new RegExp(`${regex}$`)
}

/**
 * Inspects a Vitest configuration file (explicit `--config` or auto-discovered
 * in `cwd`) without executing code.
 *
 * @category reading
 * @since 1.0.0
 * @throws {never}
 */
export const inspectVitestConfig = (
  cwd: string,
  explicitConfig: string | undefined,
  files: ReadonlySet<string>,
  readFile: ReadRepoFile
): ParsedVitestConfig => {
  const diagnostics: Array<VitestConfigDiagnostic> = []
  const prefix = cwd === "" ? "" : `${cwd}/`
  const manifest = `${prefix}package.json`
  const baseFiles = new Set<string>(files.has(manifest) ? [manifest] : [])
  const workspaceDirs = cwd === "" ? [""] : ["", cwd]
  for (const dir of workspaceDirs) {
    const base = dir === "" ? "" : `${dir}/`
    const found = workspaceConfigNames.find((name) => files.has(`${base}${name}`))
    if (found !== undefined) {
      diagnostics.push(
        diag("vitest-workspace-projects", `Vitest workspace file "${base}${found}" defines multiple projects`)
      )
      break
    }
  }

  let configPath: string | undefined
  if (explicitConfig !== undefined) {
    const resolved = resolveRepoPath(cwd, explicitConfig)
    if (resolved === undefined) {
      diagnostics.push(diag("vitest-config-outside-repo", `--config "${explicitConfig}" escapes the repository`))
      return {
        config: undefined,
        configFiles: [...baseFiles].sort(),
        environment: undefined,
        coverageEnabled: undefined,
        hasThresholds: false,
        include: undefined,
        exclude: undefined,
        diagnostics
      }
    }
    configPath = resolved
  } else {
    const found = defaultConfigNames.find((name) => files.has(`${prefix}${name}`))
    configPath = found === undefined ? undefined : `${prefix}${found}`
  }

  if (configPath === undefined) {
    return {
      config: undefined,
      configFiles: [...baseFiles].sort(),
      environment: undefined,
      coverageEnabled: undefined,
      hasThresholds: false,
      include: undefined,
      exclude: undefined,
      diagnostics
    }
  }

  const raw = readFile(configPath)
  if (typeof raw !== "string") {
    diagnostics.push(diag("vitest-config-unreadable", `Vitest config "${configPath}" is missing or unreadable`))
    return {
      config: configPath,
      configFiles: [...new Set([...baseFiles, configPath])].sort(),
      environment: undefined,
      coverageEnabled: undefined,
      hasThresholds: false,
      include: undefined,
      exclude: undefined,
      diagnostics
    }
  }

  const configFiles = new Set<string>([...baseFiles, ...collectLocalImports(configPath, files, readFile)])
  const stripped = stripComments(raw)

  const tree = staticConfig(stripped)
  if (
    tree === undefined ||
    /\bmergeConfig\s*\(/.test(stripped) ||
    /\bprocess\.env\b|\bimport\.meta\.env\b|\.\.\./.test(stripped) ||
    /\b(?:root|dir)\s*:/.test(stripped)
  ) {
    diagnostics.push(
      diag("vitest-config-dynamic", `Vitest config "${configPath}" computes settings dynamically`)
    )
  }
  if (/\b(?:projects|workspace)\s*:/.test(stripped)) {
    diagnostics.push(diag("vitest-workspace-projects", `Vitest config "${configPath}" declares projects/workspace`))
  }
  if (/\bglobalSetup\s*:/.test(stripped)) {
    diagnostics.push(diag("vitest-global-setup", `Vitest config "${configPath}" declares globalSetup`))
  }
  if (/\bisolate\s*:\s*false\b/.test(stripped)) {
    diagnostics.push(diag("vitest-non-isolated", `Vitest config "${configPath}" disables test isolation`))
  }
  if (/\bsequence\s*:/.test(stripped)) {
    diagnostics.push(diag("vitest-custom-sequence", `Vitest config "${configPath}" customizes test sequence`))
  }

  let environment: string | undefined
  if (/\benvironment\s*:/.test(stripped)) {
    const match = /\benvironment\s*:\s*["']([A-Za-z0-9._/-]+)["']/.exec(stripped)
    if (match === null) {
      diagnostics.push(diag("vitest-dynamic-environment", `Vitest config "${configPath}" has non-literal environment`))
    } else {
      environment = match[1]
    }
  }

  let coverageEnabled: boolean | undefined
  let hasThresholds = false
  const coverageMatch = /\bcoverage\s*:\s*\{/.exec(stripped)
  if (coverageMatch !== null) {
    const block = extractBraceBlock(stripped, coverageMatch.index + coverageMatch[0].length - 1)
    if (block === undefined) {
      diagnostics.push(
        diag("vitest-config-dynamic", `Vitest config "${configPath}" has an unclosed coverage block`)
      )
    } else {
      hasThresholds = /\bthresholds\s*:/.test(block)
      const enabledField = /\benabled\s*:\s*([^,\n}]+)/.exec(block)
      if (enabledField !== null) {
        const value = enabledField[1]!.trim()
        if (value === "true") coverageEnabled = true
        else if (value === "false") coverageEnabled = false
        else {
          diagnostics.push(
            diag("vitest-config-dynamic", `Vitest config "${configPath}" computes coverage.enabled dynamically`)
          )
        }
      } else if (hasThresholds) {
        coverageEnabled = true
      }
    }
  }

  const setup = extractSetupFiles(stripped)
  if (setup === "dynamic") {
    diagnostics.push(diag("vitest-config-dynamic", `Vitest config "${configPath}" computes setupFiles dynamically`))
  } else if (setup !== undefined) {
    for (const entry of setup) {
      const resolved = resolveRepoPath(cwd, entry)
      if (resolved === undefined) {
        diagnostics.push(diag("vitest-config-outside-repo", `setupFiles entry "${entry}" escapes the repository`))
      } else {
        const target = resolveFile(resolved, files) ?? resolved
        for (const file of collectLocalImports(target, files, readFile)) configFiles.add(file)
      }
    }
  }

  // Coverage filters describe instrumented sources, never the set of tests.
  const testGlobs = (key: string) => {
    if (tree === undefined) return extractStringArray(stripped, key)
    const field = findNodeAtLocation(tree, ["test", key])
    // staticConfig accepts only arrays of strings for these two fields.
    return field?.children!.map((child) => String(child.value))
  }
  const include = testGlobs("include")
  const exclude = testGlobs("exclude")
  if (include === "dynamic" || exclude === "dynamic") {
    diagnostics.push(
      diag("vitest-dynamic-include", `Vitest config "${configPath}" computes include/exclude dynamically`)
    )
  } else {
    for (const pattern of [...(include ?? []), ...(exclude ?? [])]) {
      if (compileGlob(pattern) === undefined) {
        diagnostics.push(
          diag("vitest-dynamic-include", `Vitest config "${configPath}" uses unsupported glob "${pattern}"`)
        )
      }
    }
  }

  return {
    config: configPath,
    configFiles: [...configFiles].sort(),
    environment,
    coverageEnabled,
    hasThresholds,
    include: Array.isArray(include) ? include : undefined,
    exclude: Array.isArray(exclude) ? exclude : undefined,
    diagnostics
  }
}

/**
 * Discovers matching test files under `cwd` from the repository file set using
 * verified static `include`/`exclude` patterns (or Vitest defaults).
 *
 * @category reading
 * @since 1.0.0
 * @throws {never}
 */
export const discoverTestFiles = (
  cwd: string,
  files: ReadonlySet<string>,
  include: ReadonlyArray<string> | undefined,
  exclude: ReadonlyArray<string> | undefined
): ReadonlyArray<string> => {
  const prefix = cwd === "" ? "" : `${cwd}/`
  const includes = include?.map((pattern) => compileGlob(pattern)!)
  const excludes = exclude?.map((pattern) => compileGlob(pattern)!)
  const matched: Array<string> = []
  for (const file of files) {
    if (prefix !== "" && !file.startsWith(prefix)) continue
    const rel = prefix === "" ? file : file.slice(prefix.length)
    if (excludes === undefined) {
      // Most repository paths are not tests. Check the suffix first on the default path.
      if (includes === undefined) {
        if (defaultTestSuffix.test(rel) && !defaultExcludedPath.test(rel)) matched.push(file)
        continue
      }
      if (defaultExcludedPath.test(rel)) continue
    } else if (excludes.some((pattern) => pattern.test(rel))) continue
    const ok = includes === undefined ? defaultTestSuffix.test(rel) : includes.some((pattern) => pattern.test(rel))
    if (ok) matched.push(file)
  }
  return matched.sort()
}
