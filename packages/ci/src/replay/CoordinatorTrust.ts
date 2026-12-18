/**
 * Entry verification and static declaration trust checks for the warm Smithers
 * build coordinator.
 *
 * Ensures that only genuine `@smthrs/cli` installations can host a persistent
 * coordinator and that arbitrary repository code is never loaded into a
 * trusted coordinator: every declaration must statically verify as pure
 * declarative `@smthrs/targets` calls, and any repository-authored package or
 * factory declaration forces a fail-closed fallback to an isolated cold spawn.
 *
 * @since 1.0.0
 */

import { readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"

/**
 * Environment variable that disables the warm coordinator and forces isolated
 * per-invocation `smthrs` spawns.
 *
 * @category constants
 * @since 1.0.0
 */
export const disableCoordinatorVariable = "SMITHERS_CI_NO_COORDINATOR"

/**
 * Maximum declaration size accepted for trusted coordinator loading (1 MiB),
 * matching the generator's single-file limit.
 *
 * @category constants
 * @since 1.0.0
 */
export const maxDeclarationBytes = 1024 * 1024

/**
 * Verified `@smthrs/cli` entry that can be hosted inside a warm coordinator.
 *
 * @category models
 * @since 1.0.0
 */
export interface CoordinatorEntry {
  /** Node binary used to launch the coordinator worker. */
  readonly node: string
  /** Canonical path to `@smthrs/cli/bin/smithers.mjs`. */
  readonly cliEntry: string
  /** Original path from the caller's command, for jailed runtime remapping. */
  readonly rawCliEntry: string
  /** Whether the starter explicitly authorized passing a cache token out-of-band. */
  readonly withToken: boolean
}

/**
 * Host probes used to resolve a {@link CoordinatorEntry} without ambient side effects.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolveEntryOptions {
  readonly realPath?: ((file: string) => string) | undefined
  readonly readFile?: ((file: string) => string) | undefined
  readonly node?: string | undefined
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
}

const packageNameAt = (
  entryRealPath: string,
  readFile: (file: string) => string
): string | undefined => {
  try {
    const manifest = join(dirname(dirname(entryRealPath)), "package.json")
    const parsed: unknown = JSON.parse(readFile(manifest))
    if (typeof parsed === "object" && parsed !== null && "name" in parsed) {
      const name = (parsed as { readonly name?: unknown }).name
      return typeof name === "string" ? name : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

const realPathOf = (file: string, realPath: (file: string) => string): string | undefined => {
  try {
    return realPath(file)
  } catch {
    return undefined
  }
}

const isNodeExecutable = (program: string): boolean => {
  if (program.trim() === "") return false
  const name = basename(program.replaceAll("\\", "/")).toLowerCase()
  return name !== "bun" && name !== "bun.exe"
}

const verifySmithersCli = (
  candidate: string,
  realPath: (file: string) => string,
  readFile: (file: string) => string
): string | undefined => {
  const real = realPathOf(candidate, realPath)
  if (real === undefined) return undefined
  if (!real.replaceAll("\\", "/").endsWith("/bin/smithers.mjs")) return undefined
  return packageNameAt(real, readFile) === "@smthrs/cli" ? real : undefined
}

const verifyTokenWrapper = (
  candidate: string,
  realPath: (file: string) => string,
  readFile: (file: string) => string
): boolean => {
  const real = realPathOf(candidate, realPath)
  if (real === undefined) return false
  if (!real.replaceAll("\\", "/").endsWith("/bin/smthrs-with-token.mjs")) return false
  return packageNameAt(real, readFile) === "smithers-ci"
}

/**
 * Resolves a command array to a verified `@smthrs/cli` entry suitable for warm
 * coordinator execution, or returns `undefined` (failing closed to a normal
 * child spawn) for custom wrappers, shell shims, Bun runtimes, or when
 * {@link disableCoordinatorVariable} is `"1"`.
 *
 * @throws {never}
 * @category verification
 * @since 1.0.0
 */
export const resolveCoordinatorEntry = (
  starter: readonly [string, ...Array<string>],
  options: ResolveEntryOptions = {}
): CoordinatorEntry | undefined => {
  if (options.environment?.[disableCoordinatorVariable] === "1") return undefined
  const realPath = options.realPath ?? realpathSync
  const readFile = options.readFile ?? ((file: string) => readFileSync(file, "utf8"))
  if (starter.length === 2) {
    const node = starter[0]
    const cliArg = starter[1] as string
    if (!isNodeExecutable(node)) return undefined
    const cliEntry = verifySmithersCli(cliArg, realPath, readFile)
    return cliEntry === undefined ? undefined : { node, cliEntry, rawCliEntry: cliArg, withToken: false }
  }
  if (starter.length === 3) {
    const node = starter[0]
    const wrapperArg = starter[1] as string
    const cliArg = starter[2] as string
    if (!isNodeExecutable(node)) return undefined
    if (!verifyTokenWrapper(wrapperArg, realPath, readFile)) return undefined
    const cliEntry = verifySmithersCli(cliArg, realPath, readFile)
    return cliEntry === undefined ? undefined : { node, cliEntry, rawCliEntry: cliArg, withToken: true }
  }
  if (starter.length === 1) {
    const cliArg = starter[0]
    const node = options.node
    if (node === undefined || !isNodeExecutable(node)) return undefined
    const cliEntry = verifySmithersCli(cliArg, realPath, readFile)
    return cliEntry === undefined ? undefined : { node, cliEntry, rawCliEntry: cliArg, withToken: false }
  }
  return undefined
}

/**
 * Evaluates all replay trust and isolation gates before allowing a commit to
 * run inside a way's persistent coordinator. Fails closed (`undefined`) when:
 * - the commit contains repository-authored `PACKAGE.*` / `FACTORY.*` files,
 * - the generated declaration fails static verification,
 * - a cache token is active (credentials use the isolated starter), or
 * - the starter command is not a verified `@smthrs/cli` entry.
 *
 * @throws {never}
 * @category verification
 * @since 1.0.0
 */
export const selectReplayCoordinatorEntry = (input: {
  readonly smthrs: readonly [string, ...Array<string>]
  readonly smthrsWithToken?: readonly [string, ...Array<string>] | undefined
  readonly hasToken: boolean
  readonly jailed: boolean
  readonly host: string
  readonly node: string | undefined
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly declarationContent: string
  readonly hasRepoDeclarations: boolean
  readonly options?: ResolveEntryOptions | undefined
}): CoordinatorEntry | undefined => {
  if (!input.jailed || input.hasRepoDeclarations || !isTrustedGeneratedDeclaration(input.declarationContent)) {
    return undefined
  }
  if (input.hasToken) return undefined
  return resolveCoordinatorEntry(input.smthrs, {
    ...input.options,
    node: input.node,
    environment: input.environment
  })
}

/** Code identifiers never emitted in declarative `@smthrs/targets` files. */
const forbiddenIdentifiers: ReadonlySet<string> = new Set([
  "Bun",
  "Buffer",
  "Deno",
  "Function",
  "Object",
  "Promise",
  "Proxy",
  "Reflect",
  "WebAssembly",
  "__proto__",
  "async",
  "await",
  "catch",
  "class",
  "constructor",
  "debugger",
  "delete",
  "do",
  "eval",
  "fetch",
  "for",
  "function",
  "global",
  "globalThis",
  "let",
  "new",
  "process",
  "prototype",
  "require",
  "self",
  "setImmediate",
  "setInterval",
  "setTimeout",
  "this",
  "throw",
  "try",
  "var",
  "while",
  "window",
  "with",
  "yield"
])

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number" }
  | { readonly kind: "punct"; readonly value: string }

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch)
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch)

const tokenizeDeclaration = (source: string): ReadonlyArray<Token> | undefined => {
  const tokens: Array<Token> = []
  let index = 0
  while (index < source.length) {
    const ch = source[index] as string
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      index += 1
      continue
    }
    if (ch === "/" && source[index + 1] === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (ch === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end < 0) return undefined
      index = end + 2
      continue
    }
    if (ch === "\"" || ch === "'") {
      const quote = ch
      index += 1
      let text = ""
      let closed = false
      while (index < source.length) {
        const current = source[index] as string
        if (current === "\\") {
          const escaped = source[index + 1]
          if (escaped === undefined) return undefined
          text += escaped
          index += 2
          continue
        }
        if (current === quote) {
          closed = true
          index += 1
          break
        }
        if (current === "\n" || current === "\r") return undefined
        text += current
        index += 1
      }
      if (!closed) return undefined
      tokens.push({ kind: "string", value: text })
      continue
    }
    if (isIdentStart(ch)) {
      let end = index + 1
      while (end < source.length && isIdentPart(source[end] as string)) end += 1
      tokens.push({ kind: "ident", value: source.slice(index, end) })
      index = end
      continue
    }
    if (ch >= "0" && ch <= "9") {
      let end = index + 1
      while (end < source.length && /[0-9._]/.test(source[end] as string)) end += 1
      tokens.push({ kind: "number" })
      index = end
      continue
    }
    if (ch === "=" && source[index + 1] === ">") return undefined
    if ("{}()[],.:;=*".includes(ch)) {
      tokens.push({ kind: "punct", value: ch })
      index += 1
      continue
    }
    return undefined
  }
  return tokens
}

const isPunct = (token: Token | undefined, value: string): boolean => token?.kind === "punct" && token.value === value
const isIdent = (token: Token | undefined, value?: string): boolean =>
  token?.kind === "ident" && (value === undefined || token.value === value)

const consumeTrustedImport = (tokens: ReadonlyArray<Token>, start: number): number | undefined => {
  let cursor = start + 1
  if (isPunct(tokens[cursor], "*")) {
    if (!isIdent(tokens[cursor + 1], "as") || !isIdent(tokens[cursor + 2])) return undefined
    cursor += 3
  } else if (isPunct(tokens[cursor], "{")) {
    cursor += 1
    let count = 0
    while (cursor < tokens.length && !isPunct(tokens[cursor], "}")) {
      if (!isIdent(tokens[cursor])) return undefined
      cursor += 1
      count += 1
      if (isIdent(tokens[cursor], "as")) {
        if (!isIdent(tokens[cursor + 1])) return undefined
        cursor += 2
      }
      if (isPunct(tokens[cursor], ",")) cursor += 1
      else if (!isPunct(tokens[cursor], "}")) return undefined
    }
    if (count === 0 || !isPunct(tokens[cursor], "}")) return undefined
    cursor += 1
  } else {
    return undefined
  }
  if (!isIdent(tokens[cursor], "from")) return undefined
  const specifier = tokens[cursor + 1]
  if (specifier?.kind !== "string" || specifier.value !== "@smthrs/targets") return undefined
  return cursor + 2
}

/**
 * Statically verifies that `source` is a pure declarative Smithers target file
 * importing exclusively from `"@smthrs/targets"` with no arbitrary repository
 * code, dynamic imports, template literals, computed property lookups, or
 * direct function calls outside member methods on the imported namespace.
 *
 * Fails closed (`false`) on any unrecognized syntax or oversized input.
 *
 * @throws {never}
 * @category verification
 * @since 1.0.0
 */
export const isTrustedGeneratedDeclaration = (source: string): boolean => {
  if (source.trim() === "" || Buffer.byteLength(source, "utf8") > maxDeclarationBytes) return false
  const tokens = tokenizeDeclaration(source)
  if (tokens === undefined || tokens.length === 0) return false
  let imports = 0
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] as Token
    if (isIdent(token, "import")) {
      const next = consumeTrustedImport(tokens, index)
      if (next === undefined) return false
      imports += 1
      index = next
      continue
    }
    if (isIdent(token, "export")) {
      if (!isIdent(tokens[index + 1], "const") || !isIdent(tokens[index + 2]) || !isPunct(tokens[index + 3], "=")) {
        return false
      }
      index += 1
      continue
    }
    if (token.kind === "ident" && forbiddenIdentifiers.has(token.value)) return false
    if (isPunct(token, "[")) {
      const prev = tokens[index - 1]
      if (
        prev !== undefined &&
        (prev.kind === "ident" ||
          prev.kind === "string" ||
          prev.kind === "number" ||
          isPunct(prev, ")") ||
          isPunct(prev, "]") ||
          isPunct(prev, "}"))
      ) {
        return false
      }
    }
    if (isPunct(token, "(")) {
      const prev = tokens[index - 1]
      const before = tokens[index - 2]
      if (!isIdent(prev) || !isPunct(before, ".")) return false
    }
    index += 1
  }
  return imports > 0
}

const repoDeclarationNames: ReadonlySet<string> = new Set([
  "package.ts",
  "package.vibe",
  "factory.ts",
  "factory.vibe"
])

const allDeclarationNames: ReadonlySet<string> = new Set([
  ...repoDeclarationNames,
  "workspace.ts",
  "workspace.vibe",
  "workspace.smithers"
])

/**
 * Returns `true` when any path in a commit tree names a repository-authored
 * package or factory declaration that `PackageDiscovery` would load even when
 * `--workspace-file` points outside the checkout.
 *
 * @throws {never}
 * @category verification
 * @since 1.0.0
 */
export const hasRepositoryDeclarations = (paths: ReadonlyArray<string>): boolean =>
  paths.some((entry) => {
    const normalized = entry.replaceAll("\\", "/")
    const parts = normalized.split("/")
    if (parts.some((part) => part === ".git" || part === "node_modules")) return false
    if (/(?:^|\/)\.smithers\/config\.(?:[cm]?[jt]s|[jt]sx|vibe|smithers)$/i.test(normalized)) return true
    const file = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase()
    return repoDeclarationNames.has(file) || file === "build.ts" || file === "package.smithers"
  })

/**
 * Returns `true` when a relative path is a Smithers workspace, package, or
 * factory declaration file outside `.git` and `node_modules`.
 *
 * @throws {never}
 * @category verification
 * @since 1.0.0
 */
export const isDeclarationFile = (entry: string): boolean => {
  const normalized = entry.replaceAll("\\", "/")
  const parts = normalized.split("/")
  if (parts.some((part) => part === ".git" || part === "node_modules")) return false
  const file = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase()
  return allDeclarationNames.has(file)
}
