/**
 * Trusted PACKAGE.ts / WORKSPACE.ts evaluation through tsx.
 *
 * One command evaluates one module instance per declaration file: every
 * discovered file is imported through a single generated entry module, so a
 * Package imported by three siblings and by the loader itself is one
 * namespace and its targets keep one identity — which is what lets one
 * target carry exactly one label.
 *
 * Before anything evaluates, a static import scan walks the transitive
 * relative-import closure of every PACKAGE.ts — helper modules included — so
 * a cycle routed through a helper still fails as `package_import_cycle` with
 * the full chain, a helper importing WORKSPACE.ts still fails the one-way
 * rule, and the per-process load cache re-keys when a helper changes. The
 * scan is lexical but comment- and string-aware; a specifier mentioned in a
 * comment never creates an edge. A specifier whose resolution names a
 * discovered PACKAGE.ts under different case is fatal: on a case-insensitive
 * filesystem it would evaluate a second module instance of the same physical
 * file and split one target identity in two.
 *
 * ## Trust boundary
 *
 * A PACKAGE.ts is executable TypeScript evaluated in this process, exactly
 * as trusted as the repository's own code. See `Workspace.importNamespace`
 * for the full statement; it applies unchanged here.
 *
 * @since 0.1.0
 */

import { Smithers } from "@smthrs/targets"
import * as Input from "@smthrs/targets/Input"
import * as Package from "@smthrs/targets/Package"
import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Target from "@smthrs/targets/Target"
import type * as WorkspaceDeclaration from "@smthrs/targets/WorkspaceDeclaration"
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as NodeModule from "node:module"
const { isBuiltin } = NodeModule
const registerHooks = (hooks: Parameters<typeof NodeModule.registerHooks>[0]) => NodeModule.registerHooks(hooks)
import * as NodePath from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as Diagnostic from "./Diagnostic.ts"
import { buildModuleUrl, type DeclarationRevision, importDeclarationModule } from "./effect-resolution.js"
import { type LoadedFactory, validateFactoryModule } from "./FactoryLoader.ts"
import { assertDeclarationDependencies } from "./internal/DeclarationDependencies.ts"
import { containedRelative } from "./internal/Path.ts"
import { byCodeUnit, posix } from "./internal/Text.ts"
import { isWorkspaceFileName } from "./internal/WorkspaceFiles.ts"
import * as PackageDiscovery from "./PackageDiscovery.ts"
import type { Discovery } from "./PackageDiscovery.ts"
import { PackageError } from "./PackageError.ts"
import { rootPackageOf, validateWorkspaceModule } from "./WorkspaceLoader.ts"

/**
 * One evaluated, validated PACKAGE.ts module.
 *
 * @category models
 * @since 0.1.0
 */
export interface LoadedPackage {
  /**
   * The workspace-relative module path, for example `src/PACKAGE.ts`. The root
   * package a plain workspace file declares names that file, by its absolute
   * path when `--workspace-file` named it.
   */
  readonly file: string
  /** The package path the file's directory derives, `""` for the root. */
  readonly packagePath: string
  /** The validated Package value. */
  readonly value: Package.PackageValue
}

/**
 * One command's evaluated declaration graph.
 *
 * @category models
 * @since 0.1.0
 */
export interface LoadedGraph {
  readonly root: string
  readonly workspace: WorkspaceDeclaration.WorkspaceDeclaration
  /** The factory declared beside the workspace, when `FACTORY.ts` exists. */
  readonly factory: LoadedFactory | undefined
  readonly packages: ReadonlyArray<LoadedPackage>
  /**
   * Every statically scanned declaration module, workspace-relative and
   * sorted: the declaration files, `WORKSPACE.ts`, `FACTORY.ts`, the helpers
   * they import by relative specifier, and the workspace modules they reach
   * by name. Editing any of them can change any target. A graph built
   * without a scan omits it, and then no helper is known.
   */
  readonly modules?: ReadonlyArray<string> | undefined
  /** Source directories of workspace packages imported by name, workspace-relative and sorted. */
  readonly moduleRoots?: ReadonlyArray<string> | undefined
}

/** The base name of a workspace-relative declaration path: `PACKAGE.ts` or `PACKAGE.vibe`. */
const declarationName = (file: string): string => NodePath.posix.basename(file)

const packagePathOf = (file: string): string => {
  const directory = posix(NodePath.dirname(file))
  return directory === "." ? "" : directory
}

/**
 * The absolute path of the workspace declaration: discovery records the file
 * `--workspace-file` names by its absolute path, and every other declaration
 * workspace-relative.
 */
const workspacePathOf = (root: string, workspaceFile: string): string =>
  NodePath.isAbsolute(workspaceFile) ? workspaceFile : NodePath.join(root, workspaceFile)

/**
 * The URL the workspace declaration is imported by. A file `--workspace-file`
 * names is admitted as a declaration module explicitly, so it evaluates as an
 * ES module whatever its name; the others are admitted by their names.
 */
const workspaceUrlOf = (root: string, workspaceFile: string): string => {
  const url = pathToFileURL(workspacePathOf(root, workspaceFile)).href
  return NodePath.isAbsolute(workspaceFile) ? buildModuleUrl(url) : url
}

/**
 * Extracts the import specifiers a declaration module names.
 *
 * The scan is lexical but comment- and string-aware: it walks the source
 * once, skips line and block comments, template literals, and regular
 * expression literals, and records a string literal only when the token
 * immediately before it is the keyword `from` or `import`. A specifier
 * mentioned inside a comment or an ordinary string therefore never creates
 * an edge. It is still not a full parser: dynamic `import(...)` expressions
 * are out of scope for declaration modules, exactly as before.
 */
const importSpecifiers = (source: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  const length = source.length
  let index = 0
  /** The identifier most recently completed; "" after any punctuation. */
  let lastWord = ""
  /** The last significant character, for the regex-position heuristic. */
  let lastSignificant = ""
  const wordChar = /[A-Za-z0-9_$]/
  while (index < length) {
    const char = source[index]!
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index)
      index = end === -1 ? length : end + 1
      continue
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      index = end === -1 ? length : end + 2
      continue
    }
    if (char === "\"" || char === "'") {
      index += 1
      let value = ""
      let closed = false
      while (index < length) {
        const c = source[index]!
        if (c === "\\") {
          const escape = source[index + 1] === "\r" && source[index + 2] === "\n" ? 3 : 2
          value += source.slice(index, index + escape)
          index += escape
          continue
        }
        if (c === char) {
          index += 1
          closed = true
          break
        }
        if (c === "\n") break
        value += c
        index += 1
      }
      if (closed && (lastWord === "from" || lastWord === "import")) {
        const decoded = decodeStringLiteral(value)
        if (decoded !== undefined && decoded !== "") found.push(decoded)
      }
      lastWord = ""
      lastSignificant = char
      continue
    }
    if (char === "`") {
      index += 1
      let depth = 0
      while (index < length) {
        const c = source[index]!
        if (c === "\\") {
          index += 2
          continue
        }
        if (depth === 0 && c === "`") {
          index += 1
          break
        }
        if (c === "$" && source[index + 1] === "{") {
          depth += 1
          index += 2
          continue
        }
        if (depth > 0 && c === "}") depth -= 1
        index += 1
      }
      lastWord = ""
      lastSignificant = "`"
      continue
    }
    if (char === "/") {
      const regexPosition = lastSignificant === "" ||
        "=([{,;:!&|?+-*%<>~^".includes(lastSignificant) ||
        regexKeywords.has(lastWord)
      if (regexPosition) {
        index += 1
        let inClass = false
        while (index < length) {
          const c = source[index]!
          if (c === "\\") {
            index += 2
            continue
          }
          if (c === "[") inClass = true
          else if (c === "]") inClass = false
          else if (c === "/" && !inClass) {
            index += 1
            break
          } else if (c === "\n") break
          index += 1
        }
      } else {
        index += 1
      }
      lastWord = ""
      lastSignificant = "/"
      continue
    }
    if (wordChar.test(char)) {
      let end = index + 1
      while (end < length && wordChar.test(source[end]!)) end += 1
      lastWord = source.slice(index, end)
      lastSignificant = source[end - 1]!
      index = end
      continue
    }
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      index += 1
      continue
    }
    lastWord = ""
    lastSignificant = char
    index += 1
  }
  return found
}

/** Single-character escapes of an ECMAScript string literal. */
const singleEscapes: Readonly<Record<string, string>> = {
  "b": "\b",
  "f": "\f",
  "n": "\n",
  "r": "\r",
  "t": "\t",
  "v": "\v"
}

/**
 * Decodes the body of a module-specifier string literal with the language's
 * escape rules, so `"./\u0068elper.ts"` names `./helper.ts` exactly as the
 * module loader sees it. Returns `undefined` for a body a module cannot
 * contain (a legacy octal or malformed escape is a syntax error in a module).
 */
const decodeStringLiteral = (body: string): string | undefined => {
  let decoded = ""
  let index = 0
  while (index < body.length) {
    const char = body[index]!
    if (char !== "\\") {
      decoded += char
      index += 1
      continue
    }
    // The lexer only hands over a closed literal, and it consumes every
    // escape with the character after it, so a backslash never ends the body.
    const next = body[index + 1]!
    index += 2
    if (next === "\n" || next === "\u2028" || next === "\u2029") continue
    if (next === "\r") {
      if (body[index] === "\n") index += 1
      continue
    }
    const single = singleEscapes[next]
    if (single !== undefined) {
      decoded += single
      continue
    }
    if (next === "0") {
      if (/[0-9]/.test(body[index] ?? "")) return undefined
      decoded += "\0"
      continue
    }
    if (/[1-9]/.test(next)) return undefined
    if (next === "x") {
      const hex = body.slice(index, index + 2)
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined
      decoded += String.fromCharCode(Number.parseInt(hex, 16))
      index += 2
      continue
    }
    if (next === "u") {
      if (body[index] === "{") {
        const close = body.indexOf("}", index)
        const hex = close === -1 ? "" : body.slice(index + 1, close)
        if (!/^[0-9A-Fa-f]+$/.test(hex)) return undefined
        const point = Number.parseInt(hex, 16)
        if (point > 0x10ffff) return undefined
        decoded += String.fromCodePoint(point)
        index = close + 1
        continue
      }
      const hex = body.slice(index, index + 4)
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined
      decoded += String.fromCharCode(Number.parseInt(hex, 16))
      index += 4
      continue
    }
    decoded += next
  }
  return decoded
}

/** Words after which a `/` starts a regular expression, not a division. */
const regexKeywords: ReadonlySet<string> = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "instanceof",
  "do",
  "else",
  "yield",
  "await"
])

/** Resolves one relative specifier to a workspace-relative posix path. */
const resolveRelative = (file: string, specifier: string): string => {
  const joined = posix(NodePath.normalize(NodePath.join(NodePath.dirname(file), specifier)))
  return joined === "." ? "" : joined
}

/**
 * The on-disk files a NodeNext specifier may resolve to, in tsx's order: the
 * `.ts` sibling first, the literal file second. A VibeLang module names its
 * own `.vibe` file. A specifier without a scannable extension (JSON, assets)
 * resolves to nothing here; the real import fails loudly if it is genuinely
 * broken.
 */
const moduleCandidates = (resolved: string): ReadonlyArray<string> => {
  if (resolved.endsWith(".js")) return [`${resolved.slice(0, -3)}.ts`, resolved]
  if (resolved.endsWith(".mjs")) return [`${resolved.slice(0, -4)}.mts`, resolved]
  if (resolved.endsWith(".cjs")) return [`${resolved.slice(0, -4)}.cts`, resolved]
  if (
    resolved.endsWith(".ts") || resolved.endsWith(".mts") || resolved.endsWith(".cts") || resolved.endsWith(".vibe")
  ) return [resolved]
  return []
}

interface StaticScan {
  /** Lexical imports already read during this scan. Never shared between loads. */
  readonly specifiers: ReadonlyMap<string, ReadonlyArray<string>>
  /** module file -> imported module files, over the whole scanned closure */
  readonly edges: ReadonlyMap<string, ReadonlyArray<string>>
  /** Every scanned module file — declaration files plus helpers — sorted. */
  readonly files: ReadonlyArray<string>
}

/**
 * The URL `specifier` resolves to when imported from `parentURL`, through the
 * process's registered module hooks with `import` conditions, exactly as the
 * declaration evaluation resolves it, or undefined when nothing resolves.
 * `import.meta.resolve` ignores a parent argument, so a momentary hook hands
 * the request to the rest of the chain with the parent set.
 */
const resolveImport = (specifier: string, parentURL: string): string | undefined => {
  let url: string | undefined
  // Use the built-in that the probe returns. Only intercept this one
  // synchronous lookup, never a nested resolution by an existing hook.
  let probing = true
  const hooks = registerHooks({
    resolve(request, context, nextResolve) {
      if (!probing || request !== "node:module") return nextResolve(request, context)
      probing = false
      try {
        url = nextResolve(specifier, { ...context, parentURL }).url
      } catch {
        // An unresolvable import fails the evaluation, which reports it.
      }
      return { url: "node:module", shortCircuit: true }
    }
  })
  try {
    import.meta.resolve("node:module")
  } finally {
    hooks.deregister()
  }
  return url
}

/**
 * The workspace-relative module files the scanned declaration modules reach
 * through imports by name, sorted, with everything those reach in turn: a
 * workspace package, linked into `node_modules`, is followed into its own
 * files; an installed dependency, whose real path lies under `node_modules`,
 * and anything outside the workspace end the walk. The walk only collects
 * paths and source directories; the declaration rules apply to the relative
 * closure alone.
 */
const scanNamedImports = async (
  root: string,
  scan: StaticScan
): Promise<{ readonly files: ReadonlyArray<string>; readonly roots: ReadonlyArray<string> }> => {
  // The relative walk already read and lexed the declaration files. Keep
  // only imports, and share an in-flight read when two modules reach a helper.
  const pending = new Map<string, Promise<ReadonlyArray<string> | undefined>>()
  const read = (file: string): Promise<ReadonlyArray<string> | undefined> => {
    const scanned = scan.specifiers.get(file)
    if (scanned !== undefined) return Promise.resolve(scanned)
    let imports = pending.get(file)
    if (imports === undefined) {
      // An unreadable module stays a recorded path; only its imports go unseen.
      imports = SafeFs.readText(NodePath.join(root, file), { root, what: file, maximumBytes: SafeFs.maximumTextBytes })
        .catch(() => undefined)
        .then((text) => text === undefined ? undefined : importSpecifiers(text))
      pending.set(file, imports)
    }
    return imports
  }
  const known = new Set(scan.files)
  const found = new Set<string>()
  const roots = new Set<string>()
  const queue = [...scan.files]
  const reach = (file: string) => {
    if (known.has(file)) return
    known.add(file)
    found.add(file)
    queue.push(file)
  }
  const visit = async (file: string): Promise<void> => {
    const imports = await read(file)
    if (imports === undefined) return
    for (const specifier of imports) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const resolved = resolveRelative(file, specifier)
        if (resolved.startsWith("../") || NodePath.isAbsolute(resolved)) continue
        for (const candidate of moduleCandidates(resolved)) {
          if (await read(candidate) === undefined) continue
          reach(candidate)
          break
        }
        continue
      }
      if (specifier.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(specifier) || isBuiltin(specifier)) continue
      const url = resolveImport(specifier, pathToFileURL(NodePath.join(root, file)).href)
      if (url === undefined || !url.startsWith("file:")) continue
      let absolute: string
      try {
        absolute = await Fs.realpath(fileURLToPath(url))
      } catch {
        continue
      }
      const relative = containedRelative(root, absolute)
      if (relative === undefined) continue
      const reached = posix(relative)
      if (!reached.split("/").includes("node_modules")) {
        roots.add(NodePath.posix.dirname(reached))
        reach(reached)
      }
    }
  }
  // This walk only accumulates sets. Keep candidate resolution ordered
  // within each import, but overlap independent files under the digest bound.
  for (let next = 0; next < queue.length;) {
    const batch = queue.slice(next, next + 16)
    next += batch.length
    await Promise.all(batch.map(visit))
  }
  return { files: [...found].sort(byCodeUnit), roots: [...roots].sort(byCodeUnit) }
}

/**
 * Scans the transitive relative-import closure of every PACKAGE.ts, then the
 * WORKSPACE.ts closure.
 *
 * The Package pass enforces containment, the one-way WORKSPACE rule, and
 * exact-case specifiers for discovered PACKAGE.ts files. The workspace pass
 * collects files for the graph digest only — WORKSPACE.ts may import
 * Packages and its own siblings freely — but the exact-case rule still
 * applies, because a case-mismatched Package import would split target
 * identity no matter who wrote it.
 */
const scanImports = async (discovery: Discovery): Promise<StaticScan> => {
  // The file `--workspace-file` names, when it lies inside the workspace: a
  // Package module may not import it under any name.
  const inside = NodePath.isAbsolute(discovery.workspaceFile)
    ? containedRelative(discovery.root, discovery.workspaceFile)
    : undefined
  const namedWorkspaceFile = inside === undefined ? undefined : posix(inside)
  const packageSet = new Set(discovery.packageFiles)
  const foldedPackages = new Map<string, string>()
  for (const file of discovery.packageFiles) foldedPackages.set(file.toLowerCase(), file)
  const edges = new Map<string, ReadonlyArray<string>>()
  const scanned = new Set<string>()
  const specifiers = new Map<string, ReadonlyArray<string>>()
  const texts = new Map<string, string | undefined>()
  const readModule = async (file: string): Promise<string | undefined> => {
    if (texts.has(file)) return texts.get(file)
    const text = await SafeFs.readText(NodePath.join(discovery.root, file), {
      root: discovery.root,
      what: file,
      maximumBytes: SafeFs.maximumTextBytes
    })
    texts.set(file, text)
    return text
  }
  const scanPass = async (
    roots: ReadonlyArray<string>,
    rules: { readonly contained: boolean; readonly workspaceOneWay: boolean }
  ): Promise<void> => {
    const queue = [...roots]
    while (queue.length > 0) {
      const file = queue.shift()!
      if (scanned.has(file)) continue
      scanned.add(file)
      const text = await readModule(file)
      if (text === undefined) {
        if (packageSet.has(file)) {
          throw new PackageError("module_missing", `${declarationName(file)} disappeared before it was scanned`, {
            path: file
          })
        }
        continue
      }
      const found: Array<string> = []
      const imports = importSpecifiers(text)
      specifiers.set(file, imports)
      for (const specifier of imports) {
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue
        const resolved = resolveRelative(file, specifier)
        if (resolved.startsWith("../") || NodePath.isAbsolute(resolved)) {
          if (!rules.contained) continue
          throw new PackageError(
            "module_outside_workspace",
            `a relative import leaves the workspace: ${JSON.stringify(specifier)}`,
            { path: file }
          )
        }
        const basename = resolved.split("/").at(-1)!
        if (isWorkspaceFileName(basename) || basename === "WORKSPACE.js" || resolved === namedWorkspaceFile) {
          if (!rules.workspaceOneWay) continue
          throw new PackageError(
            "unsupported_module_specifier",
            "a module reachable from a Package imports WORKSPACE.ts; the dependency is one-way — only WORKSPACE.ts may import Packages",
            { path: file }
          )
        }
        for (const candidate of moduleCandidates(resolved)) {
          const exact = foldedPackages.get(candidate.toLowerCase())
          if (exact !== undefined) {
            if (exact !== candidate) {
              throw new PackageError(
                "case_collision",
                `import ${JSON.stringify(specifier)} resolves to ${exact} under different case (${candidate}); ` +
                  "a case-mismatched specifier would evaluate a second instance of the module",
                { path: file }
              )
            }
            found.push(exact)
            queue.push(exact)
            break
          }
          if (await readModule(candidate) !== undefined) {
            found.push(candidate)
            queue.push(candidate)
            break
          }
        }
      }
      edges.set(file, found)
    }
  }
  await scanPass(discovery.packageFiles, { contained: true, workspaceOneWay: true })
  // A file `--workspace-file` names is not a workspace module: its imports are
  // its own, resolved from where it is. Only its content is digested.
  if (!NodePath.isAbsolute(discovery.workspaceFile)) {
    await scanPass([discovery.workspaceFile], { contained: false, workspaceOneWay: false })
  }
  if (discovery.factoryFile !== undefined) {
    await scanPass([discovery.factoryFile], { contained: true, workspaceOneWay: false })
    checkFactoryImports(discovery, edges)
  }
  return { edges, specifiers, files: [...scanned].sort(byCodeUnit) }
}

/**
 * Fails when FACTORY.ts reaches a PACKAGE.ts through its own imports. The
 * walk stops at WORKSPACE.ts, which may import Packages for git hooks: the
 * factory names its targets by label, and the one-way rule is between the
 * factory and every Package, not between the factory and the workspace. The
 * scan records no edge into a WORKSPACE.ts, so the walk never enters it.
 */
const checkFactoryImports = (discovery: Discovery, edges: ReadonlyMap<string, ReadonlyArray<string>>): void => {
  const packageSet = new Set(discovery.packageFiles)
  const seen = new Set<string>()
  const stack: Array<Array<string>> = [[discovery.factoryFile!]]
  while (stack.length > 0) {
    const chain = stack.pop()!
    const file = chain.at(-1)!
    if (seen.has(file)) continue
    seen.add(file)
    for (const next of edges.get(file) ?? []) {
      const nextChain = [...chain, next]
      if (packageSet.has(next) || Input.isDeclarationFileName(declarationName(next))) {
        throw new PackageError(
          "factory_imports_package",
          `FACTORY.ts imports a PACKAGE.ts; a factory names the targets it needs by label, S.label("//pkg:name"), never by import`,
          { path: discovery.factoryFile, chain: nextChain }
        )
      }
      stack.push(nextChain)
    }
  }
}

/**
 * Fails on the first import cycle that passes through a PACKAGE.ts, with the
 * full module chain — helper modules included. A cycle among helper modules
 * alone is legal ESM and is left to the module system.
 */
const checkCycles = (scan: StaticScan, files: ReadonlyArray<string>): void => {
  const packageSet = new Set(files)
  const visiting = new Set<string>()
  const done = new Set<string>()
  const stack: Array<string> = []
  const visit = (file: string): void => {
    if (done.has(file)) return
    if (visiting.has(file)) {
      const start = stack.indexOf(file)
      const chain = [...stack.slice(start), file]
      if (chain.some((entry) => packageSet.has(entry))) {
        throw new PackageError("package_import_cycle", "Package modules import each other in a cycle", {
          path: file,
          chain
        })
      }
      return
    }
    visiting.add(file)
    stack.push(file)
    // Every visited file was scanned by the Package pass, which records edges
    // for each file it reads and fails on a Package it cannot read.
    for (const next of scan.edges.get(file)!) visit(next)
    stack.pop()
    visiting.delete(file)
    done.add(file)
  }
  for (const file of files) visit(file)
}

/**
 * Digests every scanned module file — declaration files and the helpers they
 * import — so any edit re-keys the whole load.
 */
const graphDigest = async (discovery: Discovery, scannedFiles: ReadonlyArray<string>): Promise<string> => {
  const files = new Set<string>([discovery.workspaceFile, ...scannedFiles])
  // Sibling .smithers modules (agents.ts, sandbox.ts) load transitively from
  // WORKSPACE.ts; digest them even when unimported so editing one re-keys
  // the load.
  try {
    const siblings = await Fs.readdir(NodePath.join(discovery.root, ".smithers"))
    for (const name of siblings.sort()) {
      if (name.endsWith(".ts") && name !== "WORKSPACE.ts") files.add(`.smithers/${name}`)
    }
  } catch {
    // No .smithers directory: the root WORKSPACE.ts fallback is in use.
  }
  const digests: Array<string> = []
  for (const repository of discovery.repositories) {
    digests.push(`repo\0${repository.name}\0${repository.path}`)
  }
  for (const pruned of discovery.pruned) digests.push(`pruned\0${pruned}`)
  const sortedFiles = [...files].sort(byCodeUnit)
  const fileDigests = new Array<string>(sortedFiles.length)
  let nextIndex = 0
  const digestWorker = async (): Promise<void> => {
    while (nextIndex < sortedFiles.length) {
      const index = nextIndex++
      const file = sortedFiles[index]!
      const digest = await SafeFs.digestFile(workspacePathOf(discovery.root, file), { what: file })
      fileDigests[index] = `${file}\0${digest ?? "absent"}`
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, sortedFiles.length) }, digestWorker))
  digests.push(...fileDigests)
  return createHash("sha256").update(digests.join("\n")).digest("hex")
}

/**
 * The absolute paths whose shared runtime packages must be the CLI's own:
 * every scanned module, and a file `--workspace-file` names, which resolves
 * `@smthrs/targets` from its own directory.
 */
const declarationPaths = (discovery: Discovery, files: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...files.map((file) => NodePath.join(discovery.root, file)),
  ...(NodePath.isAbsolute(discovery.workspaceFile) ? [discovery.workspaceFile] : [])
]

const loads = new Map<string, Promise<LoadedGraph>>()

/** One successful probe per workspace, bound to its declaration content. */
const probes = new Map<string, { readonly digest: string; readonly directory: string }>()

/** Validates the namespace object an `import * as` of one PACKAGE.ts binds. */
const validatePackageModule = (namespace: object, file: string): Package.PackageValue => {
  let value: Package.PackageValue | undefined
  for (const [name, exported] of Object.entries(namespace)) {
    if (Package.isPackage(exported)) {
      if (name !== "Package") {
        throw new PackageError(
          "invalid_package_export",
          `a Package value is exported as ${JSON.stringify(name)}; the one legal export name is Package`,
          { path: file }
        )
      }
      // Export names are unique, so this is the namespace's only Package value.
      value = exported
      continue
    }
    if (name === "Package") {
      throw new PackageError("invalid_package_export", "the Package export is not an S.Package value", { path: file })
    }
    if (Target.isTarget(exported)) {
      throw new PackageError(
        "naked_target_export",
        `${declarationName(file)} exports a naked target ${
          JSON.stringify(name)
        }; a target is addressable only through the Package map`,
        { path: file }
      )
    }
  }
  if (value === undefined) {
    throw new PackageError("package_export_missing", `${declarationName(file)} has no Package export`, { path: file })
  }
  return value
}

const undefinedRead = /Cannot read properties of undefined \(reading '([^']+)'\)/

/**
 * The capitalized members the `Smithers` surface exports: the namespaces and
 * rule constructors a PACKAGE.ts reaches through `S.`.
 */
const surfaceNamespaces = (): string => Object.keys(Smithers).filter((key) => /^[A-Z]/.test(key)).sort().join(", ")

/**
 * A declaration that names a namespace this surface lacks (`S.Go.Test(...)`)
 * fails as a property read off `undefined`, which names the member but not
 * the missing namespace. Append what the surface does export so the author
 * sees the gap instead of a bare JavaScript TypeError.
 */
const undefinedNamespaceHint = (message: string): string => {
  const match = undefinedRead.exec(message)
  if (match === null) return message
  return `${message}; a declaration read .${match[1]} off undefined. ` +
    `If that value is S.<Name>, this loader exports no such namespace; it exports: ${surfaceNamespaces()}`
}

const importGraph = async (
  discovery: Discovery,
  modules: ReadonlyArray<string>,
  moduleRoots: ReadonlyArray<string>,
  revision?: DeclarationRevision
): Promise<LoadedGraph> => {
  const lines: Array<string> = []
  const bindings: Array<string> = []
  const workspaceUrl = workspaceUrlOf(discovery.root, discovery.workspaceFile)
  lines.push(`import * as workspaceModule from ${JSON.stringify(workspaceUrl)}`)
  if (discovery.factoryFile !== undefined) {
    const factoryUrl = pathToFileURL(NodePath.join(discovery.root, discovery.factoryFile)).href
    lines.push(`import * as factoryModule from ${JSON.stringify(factoryUrl)}`)
    lines.push(`export const factory = factoryModule`)
  } else {
    lines.push(`export const factory = undefined`)
  }
  discovery.packageFiles.forEach((file, index) => {
    const url = pathToFileURL(NodePath.join(discovery.root, file)).href
    lines.push(`import * as p${index} from ${JSON.stringify(url)}`)
    bindings.push(`[${JSON.stringify(file)}, p${index}]`)
  })
  lines.push(`export const workspace = workspaceModule`)
  lines.push(`export const packages = [${bindings.join(", ")}]`)
  // No file is written: the entry's address stays the same from start to
  // start, so Node reuses its compiled code and adds nothing to its cache.
  const entryUrl = pathToFileURL(NodePath.join(discovery.root, ".smithers", ".package-entry.mjs")).href
  let entry: {
    readonly workspace: unknown
    readonly factory: unknown
    readonly packages: ReadonlyArray<readonly [string, object]>
  }
  try {
    entry = await importDeclarationModule(
      entryUrl,
      import.meta.url,
      `${lines.join("\n")}\n`,
      revision
    ) as typeof entry
  } catch (cause) {
    // A PackageError the declaration code throws is wrapped too: only module
    // evaluation runs in this try, so every failure here is the declaration's.
    // The cause's own message carries what the author needs — a rejected
    // declaration names its PACKAGE.ts path, line, and the failing attr —
    // so fold it in rather than blaming WORKSPACE.ts for every failure.
    throw new PackageError(
      "module_import_failed",
      `evaluating the workspace's declaration modules failed: ${undefinedNamespaceHint(Diagnostic.describe(cause))}`,
      { cause }
    )
  }
  const workspace = validateWorkspaceModule(entry.workspace, discovery.workspaceFile)
  const factory = discovery.factoryFile === undefined
    ? undefined
    : validateFactoryModule(entry.factory, discovery.factoryFile)
  const packages: Array<LoadedPackage> = []
  // The root package a plain workspace file declares. A root PACKAGE.ts beside
  // it is a second declaration of `//`, which the index refuses.
  const rootPackage = rootPackageOf(entry.workspace, discovery.workspaceFile)
  if (rootPackage !== undefined) packages.push({ file: discovery.workspaceFile, packagePath: "", value: rootPackage })
  for (const [file, namespace] of entry.packages) {
    packages.push({
      file,
      packagePath: packagePathOf(file),
      value: validatePackageModule(namespace, file)
    })
  }
  return {
    root: discovery.root,
    workspace,
    factory,
    packages,
    modules,
    moduleRoots
  }
}

/**
 * Evaluates and validates every discovered declaration module, once per
 * content digest per process. The digest covers the transitive
 * declaration import closure, including named workspace imports, so editing
 * any helper a PACKAGE.ts imports re-keys the load and refreshes its inputs.
 *
 * @category loading
 * @since 0.1.0
 */
export const load = async (discovery: Discovery): Promise<LoadedGraph> => {
  const scan = await scanImports(discovery)
  checkCycles(scan, discovery.packageFiles)
  assertDeclarationDependencies(declarationPaths(discovery, scan.files), { bootstrap: true })
  const named = await scanNamedImports(discovery.root, scan)
  const modules = [...scan.files, ...named.files].sort(byCodeUnit)
  const digest = await graphDigest(discovery, modules)
  const key = `${discovery.root}\0${digest}\0${JSON.stringify(named.roots)}`
  const existing = loads.get(key)
  if (existing !== undefined) return existing
  const loaded = importGraph(discovery, modules, named.roots)
  loads.set(key, loaded)
  // A failed load must not pin its rejection for the process lifetime: the
  // next command re-evaluates after the author fixes the file.
  loaded.catch(() => loads.delete(key))
  return loaded
}

/**
 * A base revision as the declaration graph reads it: every path changed
 * since it, the text of each changed one the base holds, and every file the
 * base holds, all workspace-relative.
 *
 * @category models
 * @since 1.0.0
 */
export interface Revision {
  readonly changed: ReadonlySet<string>
  readonly texts: ReadonlyMap<string, string>
  readonly files: ReadonlyArray<string>
}

/**
 * Evaluates the declaration graph a base revision held.
 *
 * The base's own workspace declaration is evaluated first, alone, and
 * `boundaries` reads off it the cache directory, child repositories and
 * `discovery.prune` paths the base declared. The package inventory is then
 * the base's file list within those boundaries
 * ({@link PackageDiscovery.discoverAt}), never the checkout's walk: a marker
 * file or a prune path the change adds cannot remove a package, a package
 * declaration added since is left out, and one deleted since is evaluated
 * from its base text.
 *
 * Every changed module is read as the base held it. An unchanged file is
 * read from the checkout, where it is what the base held. A changed file the
 * base holds no text for is refused, so the graph never mixes in a
 * declaration as the change wrote it.
 *
 * What a declaration reads outside module imports (a directory listing, a
 * file read through `node:fs`) is still read from the checkout. The static
 * checks {@link load} runs are not repeated, and nothing is memoized.
 *
 * @category loading
 * @since 1.0.0
 */
export const loadAt = async (
  checkout: Discovery,
  revision: Revision,
  boundaries: (workspace: WorkspaceDeclaration.WorkspaceDeclaration) => PackageDiscovery.Boundaries
): Promise<LoadedGraph> => {
  const absolute = (file: string): string => NodePath.join(checkout.root, file)
  const held: DeclarationRevision = {
    changed: new Set([...revision.changed].map(absolute)),
    texts: new Map([...revision.texts].map(([file, text]) => [absolute(file), text]))
  }
  const alone = PackageDiscovery.discoverAt(checkout, revision.files)
  const { workspace } = await importGraph({ ...alone, factoryFile: undefined, packageFiles: [] }, [], [], held)
  return importGraph(PackageDiscovery.discoverAt(checkout, revision.files, boundaries(workspace)), [], [], held)
}

/**
 * Evaluates only WORKSPACE.ts (with its own imports) and returns the
 * validated declaration, so discovery can read the two boundaries it bounds
 * itself with — the cache directory and the child repositories — before the
 * package walk.
 *
 * Every failure rejects: a typed `PackageError` from the scan or from the
 * declaration itself passes through untouched, and anything else is wrapped
 * as `module_import_failed` naming the workspace file. Nothing here resolves
 * to undefined, and this function keeps no memo of its own, so every call
 * re-evaluates the module.
 *
 * `workspaceFile` is workspace-relative, or the absolute path of the file
 * `--workspace-file` names. That file is not scanned as a workspace module:
 * its imports resolve from its own directory.
 *
 * ## Evaluation lifetime
 *
 * Each call evaluates the workspace in a fresh tsx namespace, separate from
 * the one {@link load} uses. The full graph evaluates the workspace again,
 * with its packages sharing that graph's namespace, so target identity always
 * comes from the one real load and the namespace this call evaluates is
 * discarded once the declaration validates.
 *
 * @category loading
 * @since 0.1.0
 */
export const loadWorkspaceDeclaration = async (
  root: string,
  workspaceFile: string
): Promise<WorkspaceDeclaration.WorkspaceDeclaration> => {
  let namespace: unknown
  try {
    const canonicalRoot = await Fs.realpath(root)
    const discovery: Discovery = {
      root: canonicalRoot,
      workspaceFile,
      packageFiles: [],
      cacheDirectory: "",
      repositories: [],
      pruned: [],
      directories: 0
    }
    const scan = await scanImports(discovery)
    assertDeclarationDependencies(declarationPaths(discovery, scan.files), { bootstrap: true })
    namespace = await importDeclarationModule(workspaceUrlOf(root, workspaceFile), import.meta.url)
  } catch (cause) {
    if (cause instanceof PackageError) throw cause
    throw new PackageError(
      "module_import_failed",
      `evaluating the workspace declaration failed: ${undefinedNamespaceHint(Diagnostic.describe(cause))}`,
      { path: workspaceFile, cause }
    )
  }
  return validateWorkspaceModule(namespace, workspaceFile)
}

/**
 * Reads the declared cache directory off the workspace declaration, so the
 * package walk can prune it before it lists anything.
 *
 * The probe is deliberately forgiving: any failure returns undefined and the
 * full load reports the real diagnostic. Successful probes are reused only
 * while the content digest of the workspace and its imports is unchanged.
 * Failures are never memoized. The full loader remains unmemoized.
 *
 * @category loading
 * @since 0.1.0
 */
export const probeCacheDirectory = async (root: string, workspaceFile: string): Promise<string | undefined> => {
  const key = `${root}\0${workspaceFile}`
  try {
    const discovery: Discovery = {
      root: await Fs.realpath(root),
      workspaceFile,
      packageFiles: [],
      cacheDirectory: "",
      repositories: [],
      pruned: [],
      directories: 0
    }
    const scan = await scanImports(discovery)
    const named = await scanNamedImports(discovery.root, scan)
    const digest = await graphDigest(discovery, [...scan.files, ...named.files])
    const existing = probes.get(key)
    if (existing?.digest === digest) return existing.directory
    const workspace = await loadWorkspaceDeclaration(root, workspaceFile)
    probes.set(key, { digest, directory: workspace.cache.directory })
    return workspace.cache.directory
  } catch {
    probes.delete(key)
    return undefined
  }
}
