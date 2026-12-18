/**
 * Safe recognition of nonincremental `tsc` and `vibelang` commands.
 *
 * Parses strict allowlisted compiler flags, resolves and verifies the
 * `tsconfig.json` `extends` chain via {@link loadTsconfigChain}, enforces
 * nonincremental and non-composite constraints, checks closed declaration
 * boundaries via {@link checkDeclarationBoundary}, and reports specific
 * actionable diagnostics whenever typed target emission cannot be proven safe.
 *
 * @since 1.0.0
 */

import type { Step } from "../contract/Inventory.vibe"
import { type Command, commands } from "./Shell.vibe"
import {
  checkDeclarationBoundary,
  type DeclarationBoundaryStatus,
  loadTsconfigChain,
  type ReadRepoFile,
  resolveProjectPath,
  resolveRepoPath,
  type TsconfigDiagnosticCode
} from "./Tsconfig.ts"
import { join, type Package } from "./Workspace.vibe"

/**
 * Compiler binary invoked by a recognized TypeScript command.
 *
 * @category models
 * @since 1.0.0
 */
export type TscCompiler = "tsc" | "vibelang"

/**
 * Effective compilation mode determined from CLI flags and `tsconfig.json`.
 *
 * @category models
 * @since 1.0.0
 */
export type TscMode = "typecheck" | "dts-build" | "ts-build"

/**
 * Specific diagnostic codes for rejected or constrained TypeScript steps.
 *
 * @category models
 * @since 1.0.0
 */
export type TscDiagnosticCode =
  | TsconfigDiagnosticCode
  | "tsc-complex-shell"
  | "tsc-cwd-invalid"
  | "tsc-build-mode"
  | "tsc-watch-mode"
  | "tsc-incremental-flag"
  | "tsc-composite-flag"
  | "tsc-build-info-flag"
  | "tsc-non-check-flag"
  | "tsc-positional-files"
  | "tsc-multiple-projects"
  | "tsc-unknown-flag"
  | "tsc-project-outside-repo"
  | "tsc-tsconfig-incremental"
  | "tsc-tsconfig-composite"
  | "tsc-tsconfig-build-info"
  | "tsc-tsconfig-references"
  | "tsc-missing-declarations"
  | "tsc-missing-out-dir"
  | "tsc-runner-wrapper"
  | "tsc-preceded-by-writes"
  | "tsc-requires-tsc-tool"

/**
 * One actionable diagnostic explaining why a TypeScript step was rejected or
 * cannot yet emit a typed target directly.
 *
 * @category models
 * @since 1.0.0
 */
export interface TscDiagnostic {
  readonly code: TscDiagnosticCode
  readonly message: string
}

/**
 * A verified nonincremental `tsc` or `vibelang` command with its effective
 * configuration, boundary verdict, and any remaining emission blockers.
 *
 * @category models
 * @since 1.0.0
 */
export interface RecognizedTsc {
  readonly kind: "tsc"
  readonly compiler: TscCompiler
  readonly mode: TscMode
  readonly cwd: string
  readonly tsconfig: string
  readonly tsconfigChain: ReadonlyArray<string>
  readonly noEmit: boolean
  readonly emitDeclarationOnly: boolean
  readonly declaration: boolean
  readonly declarationMap: boolean
  readonly skipLibCheck: boolean
  readonly outDir: string | undefined
  readonly targetCompatibility: "direct" | "requires-tsc-tool"
  readonly declarationBoundary: DeclarationBoundaryStatus
  readonly blockingDiagnostics: ReadonlyArray<TscDiagnostic>
  readonly preserveShellCommand: boolean
}

/**
 * Result of inspecting a command or step as a TypeScript compiler invocation.
 *
 * @category models
 * @since 1.0.0
 */
export type TscInspection =
  | { readonly kind: "none" }
  | { readonly kind: "rejected"; readonly compiler: TscCompiler; readonly diagnostics: ReadonlyArray<TscDiagnostic> }
  | { readonly kind: "recognized"; readonly target: RecognizedTsc }

/**
 * Context supplied to {@link inspectTscWords} and {@link inspectTscStep}.
 *
 * @category models
 * @since 1.0.0
 */
export interface TscContext {
  readonly readFile: ReadRepoFile
  readonly upstreamPackages?: ReadonlyArray<Package> | undefined
  readonly precededByWrites?: boolean | undefined
  readonly packageScripts?: ReadonlySet<string> | undefined
}

interface ParsedCli {
  readonly project: string | undefined
  readonly noEmit: boolean | undefined
  readonly emitDeclarationOnly: boolean | undefined
  readonly declaration: boolean | undefined
  readonly declarationMap: boolean | undefined
  readonly skipLibCheck: boolean | undefined
  readonly incremental: boolean | undefined
  readonly composite: boolean | undefined
  readonly outDir: string | undefined
  readonly diagnostics: ReadonlyArray<TscDiagnostic>
}

const diag = (code: TscDiagnosticCode, message: string): TscDiagnostic => ({ code, message })

const nonCheckFlags = new Set(["--showConfig", "--init", "--version", "-v", "--help", "-h", "--all", "--listFilesOnly"])

const shellSettings = /^[-+][A-Za-z]+$/

const isInertLine = (command: Command): boolean => {
  const [head, ...rest] = command.words.map((word) => word.text)
  return (command.joint === "first" || command.joint === ";") &&
    head === "set" &&
    command.assignments.length === 0 &&
    rest.every((word, index) => shellSettings.test(word) || /^[-+][A-Za-z]*o$/.test(rest[index - 1] ?? ""))
}

const normalizeCwd = (cwd: string): string | undefined => {
  if (cwd.includes("${{") || cwd.startsWith("/") || cwd.startsWith("~")) return undefined
  return join("", cwd)
}

const matchBinary = (word: string): TscCompiler | undefined => {
  if (word === "tsc" || word === "./node_modules/.bin/tsc" || word === "node_modules/.bin/tsc") return "tsc"
  if (word === "vibelang" || word === "./node_modules/.bin/vibelang" || word === "node_modules/.bin/vibelang") {
    return "vibelang"
  }
  return undefined
}

/**
 * Extracts a `tsc` or `vibelang` compiler invocation and its argument list
 * from tokenized command words, or `undefined` when the command invokes
 * something else.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const extractTscInvocation = (
  words: ReadonlyArray<string>,
  packageScripts?: ReadonlySet<string>
): { readonly compiler: TscCompiler; readonly args: ReadonlyArray<string> } | undefined => {
  const [first, second, third] = words
  if (first === undefined) return undefined
  const direct = matchBinary(first)
  if (direct !== undefined) return { compiler: direct, args: words.slice(1) }
  if ((first === "pnpm" || first === "yarn") && second === "exec" && third !== undefined) {
    const bin = matchBinary(third)
    return bin === undefined ? undefined : { compiler: bin, args: words.slice(3) }
  }
  if (first === "nub" && second === "exec") {
    const skip = third === "--node" ? 3 : 2
    const target = words[skip]
    const bin = target === undefined ? undefined : matchBinary(target)
    if (bin !== undefined) return { compiler: bin, args: words.slice(skip + 1) }
  }
  if (first === "nub" && second === "x" && third !== undefined) {
    const bin = matchBinary(third)
    return bin === undefined ? undefined : { compiler: bin, args: words.slice(3) }
  }
  if (first === "pnpm" && second !== undefined) {
    const bin = matchBinary(second)
    if (bin !== undefined && packageScripts?.has(second) !== true) return { compiler: bin, args: words.slice(2) }
  }
  if (first === "bun" && second === "x" && third !== undefined) {
    const bin = matchBinary(third)
    return bin === undefined ? undefined : { compiler: bin, args: words.slice(3) }
  }
  if (first === "bunx" && second !== undefined) {
    const bin = matchBinary(second)
    return bin === undefined ? undefined : { compiler: bin, args: words.slice(2) }
  }
  if (first === "npx") {
    const skip = second === "--no" || second === "--no-install" ? 2 : 1
    const target = words[skip]
    const bin = target === undefined ? undefined : matchBinary(target)
    return bin === undefined ? undefined : { compiler: bin, args: words.slice(skip + 1) }
  }
  return undefined
}

const parseBooleanOption = (raw: string | undefined): boolean | undefined => {
  if (raw === undefined || raw === "true") return true
  if (raw === "false") return false
  return undefined
}

const splitFlag = (word: string): readonly [name: string, inline: string | undefined] => {
  const eq = word.indexOf("=")
  return eq > 0 ? [word.slice(0, eq), word.slice(eq + 1)] : [word, undefined]
}

const parseCliArgs = (args: ReadonlyArray<string>): ParsedCli => {
  let project: string | undefined
  let noEmit: boolean | undefined
  let emitDeclarationOnly: boolean | undefined
  let declaration: boolean | undefined
  let declarationMap: boolean | undefined
  let skipLibCheck: boolean | undefined
  let incremental: boolean | undefined
  let composite: boolean | undefined
  let outDir: string | undefined
  const diagnostics: Array<TscDiagnostic> = []

  const readBool = (word: string, inline: string | undefined, set: (value: boolean) => void): void => {
    const value = parseBooleanOption(inline)
    if (value === undefined) diagnostics.push(diag("tsc-unknown-flag", `unsupported flag value "${word}"`))
    else set(value)
  }

  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!
    if (!word.startsWith("-")) {
      diagnostics.push(diag("tsc-positional-files", `positional file "${word}" overrides tsconfig.json`))
      continue
    }
    const [name, inline] = splitFlag(word)
    if (name === "-b" || name === "--build") {
      diagnostics.push(diag("tsc-build-mode", "project-references build mode (-b/--build) is not nonincremental"))
      continue
    }
    if (name === "-w" || name === "--watch") {
      diagnostics.push(diag("tsc-watch-mode", "watch mode (-w/--watch) is not a bounded CI check"))
      continue
    }
    if (name === "-i" || name === "--incremental") {
      if (parseBooleanOption(inline) === false) incremental = false
      else diagnostics.push(diag("tsc-incremental-flag", `flag "${word}" enables incremental build info state`))
      continue
    }
    if (name === "--composite") {
      if (parseBooleanOption(inline) === false) composite = false
      else diagnostics.push(diag("tsc-composite-flag", `flag "${word}" enables composite build state`))
      continue
    }
    if (name === "--tsBuildInfoFile") {
      diagnostics.push(diag("tsc-build-info-flag", "flag --tsBuildInfoFile carries incremental build state"))
      if (inline === undefined && args[index + 1] !== undefined) index += 1
      continue
    }
    if (nonCheckFlags.has(name)) {
      diagnostics.push(diag("tsc-non-check-flag", `flag "${name}" does not run a project compilation check`))
      continue
    }
    if (name === "-p" || name === "--project") {
      const value = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value.startsWith("-")) {
        diagnostics.push(diag("tsc-unknown-flag", `flag "${name}" is missing its project path`))
      } else if (project !== undefined) {
        diagnostics.push(diag("tsc-multiple-projects", "multiple -p/--project arguments are not supported"))
      } else {
        project = value
      }
      continue
    }
    if (name === "--outDir") {
      const value = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value.startsWith("-")) {
        diagnostics.push(diag("tsc-unknown-flag", "flag --outDir is missing its directory"))
      } else {
        outDir = value
      }
      continue
    }
    if (name === "--noEmit") {
      readBool(word, inline, (value) => {
        noEmit = value
      })
      continue
    }
    if (name === "--emitDeclarationOnly") {
      readBool(word, inline, (value) => {
        emitDeclarationOnly = value
      })
      continue
    }
    if (name === "-d" || name === "--declaration") {
      readBool(word, inline, (value) => {
        declaration = value
      })
      continue
    }
    if (name === "--declarationMap") {
      readBool(word, inline, (value) => {
        declarationMap = value
      })
      continue
    }
    if (name === "--skipLibCheck") {
      readBool(word, inline, (value) => {
        skipLibCheck = value
      })
      continue
    }
    if (name === "--pretty" || name === "--noErrorTruncation") {
      if (name === "--pretty" && parseBooleanOption(inline) === undefined) {
        diagnostics.push(diag("tsc-unknown-flag", `unsupported flag value "${word}"`))
      }
      continue
    }
    diagnostics.push(diag("tsc-unknown-flag", `unrecognized tsc flag "${word}"`))
  }

  return {
    project,
    noEmit,
    emitDeclarationOnly,
    declaration,
    declarationMap,
    skipLibCheck,
    incremental,
    composite,
    outDir,
    diagnostics
  }
}

/**
 * Inspects tokenized words of one command as a safe nonincremental `tsc` or
 * `vibelang` invocation in `cwd`.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const inspectTscWords = (
  words: ReadonlyArray<string>,
  cwd: string,
  context: TscContext,
  runner?: string | undefined
): TscInspection => {
  const invocation = extractTscInvocation(words, context.packageScripts)
  if (invocation === undefined) return { kind: "none" }
  const normalizedCwd = normalizeCwd(cwd)
  if (normalizedCwd === undefined) {
    return {
      kind: "rejected",
      compiler: invocation.compiler,
      diagnostics: [diag("tsc-cwd-invalid", `working directory "${cwd}" cannot be resolved statically`)]
    }
  }
  const cli = parseCliArgs(invocation.args)
  if (cli.diagnostics.length > 0) {
    return { kind: "rejected", compiler: invocation.compiler, diagnostics: cli.diagnostics }
  }
  const tsconfig = resolveProjectPath(normalizedCwd, cli.project, context.readFile)
  if (tsconfig === undefined) {
    return {
      kind: "rejected",
      compiler: invocation.compiler,
      diagnostics: [diag("tsc-project-outside-repo", `project path "${cli.project!}" escapes the repository`)]
    }
  }
  const loaded = loadTsconfigChain(tsconfig, context.readFile)
  if (!loaded.ok) {
    return { kind: "rejected", compiler: invocation.compiler, diagnostics: [loaded.error] }
  }

  let incremental = false
  let composite = false
  let tsBuildInfoFile: string | undefined
  let noEmit = false
  let emitDeclarationOnly = false
  let declaration = false
  let declarationMap = false
  let skipLibCheck = false
  let outDir: string | undefined
  let references: ReadonlyArray<string> = []

  for (const layer of loaded.layers) {
    const opts = layer.compilerOptions
    if (typeof opts["incremental"] === "boolean") incremental = opts["incremental"]
    if (typeof opts["composite"] === "boolean") composite = opts["composite"]
    if (typeof opts["tsBuildInfoFile"] === "string") tsBuildInfoFile = opts["tsBuildInfoFile"]
    if (typeof opts["noEmit"] === "boolean") noEmit = opts["noEmit"]
    if (typeof opts["emitDeclarationOnly"] === "boolean") emitDeclarationOnly = opts["emitDeclarationOnly"]
    if (typeof opts["declaration"] === "boolean") declaration = opts["declaration"]
    if (typeof opts["declarationMap"] === "boolean") declarationMap = opts["declarationMap"]
    if (typeof opts["skipLibCheck"] === "boolean") skipLibCheck = opts["skipLibCheck"]
    if (typeof opts["outDir"] === "string") {
      const base = opts["outDir"].startsWith("${configDir}") ? loaded.layers.at(-1)!.dir : layer.dir
      outDir = resolveRepoPath(base, opts["outDir"].replaceAll("${configDir}", "."))
    }
    if (layer.references !== undefined) references = layer.references
  }

  if (cli.incremental !== undefined) incremental = cli.incremental
  if (cli.composite !== undefined) composite = cli.composite
  if (cli.noEmit !== undefined) noEmit = cli.noEmit
  if (cli.emitDeclarationOnly !== undefined) emitDeclarationOnly = cli.emitDeclarationOnly
  if (cli.declaration !== undefined) declaration = cli.declaration
  if (cli.declarationMap !== undefined) declarationMap = cli.declarationMap
  if (cli.skipLibCheck !== undefined) skipLibCheck = cli.skipLibCheck
  if (cli.outDir !== undefined) {
    const resolved = resolveRepoPath(normalizedCwd, cli.outDir)
    if (resolved === undefined) {
      return {
        kind: "rejected",
        compiler: invocation.compiler,
        diagnostics: [diag("tsc-project-outside-repo", `--outDir "${cli.outDir}" escapes the repository`)]
      }
    }
    outDir = resolved
  }

  const configDiagnostics: Array<TscDiagnostic> = []
  if (incremental) {
    configDiagnostics.push(diag("tsc-tsconfig-incremental", `tsconfig "${tsconfig}" enables incremental build state`))
  }
  if (composite) {
    configDiagnostics.push(diag("tsc-tsconfig-composite", `tsconfig "${tsconfig}" enables composite build state`))
  }
  if (tsBuildInfoFile !== undefined && tsBuildInfoFile.length > 0) {
    configDiagnostics.push(
      diag("tsc-tsconfig-build-info", `tsconfig "${tsconfig}" sets tsBuildInfoFile "${tsBuildInfoFile}"`)
    )
  }
  if (references.length > 0) {
    configDiagnostics.push(diag("tsc-tsconfig-references", `tsconfig "${tsconfig}" declares project references`))
  }
  const mode: TscMode = noEmit ? "typecheck" : emitDeclarationOnly ? "dts-build" : "ts-build"
  if (mode === "dts-build" && !declaration) {
    configDiagnostics.push(diag("tsc-missing-declarations", "--emitDeclarationOnly requires declaration: true"))
  }
  if (mode !== "typecheck" && outDir === undefined) {
    configDiagnostics.push(diag("tsc-missing-out-dir", `emitting ${mode} requires an in-repo compilerOptions.outDir`))
  }
  if (configDiagnostics.length > 0) {
    return { kind: "rejected", compiler: invocation.compiler, diagnostics: configDiagnostics }
  }

  const declarationBoundary = checkDeclarationBoundary(loaded.layers, context.upstreamPackages ?? [], context.readFile)
  const blockingDiagnostics: Array<TscDiagnostic> = []
  if (runner !== undefined) {
    blockingDiagnostics.push(
      diag("tsc-runner-wrapper", "step carries a GitHub runner wrapper; keep shell execution until runner-free")
    )
  }
  if (context.precededByWrites === true) {
    blockingDiagnostics.push(
      diag("tsc-preceded-by-writes", "step follows non-install writes; keep observed shell execution")
    )
  }
  const targetCompatibility = invocation.compiler === "vibelang" ? "direct" : "requires-tsc-tool"
  if (targetCompatibility === "requires-tsc-tool") {
    blockingDiagnostics.push(
      diag(
        "tsc-requires-tsc-tool",
        "S.Typecheck currently executes vibelang; keep tsc shell command until tsc tool support or opt-in is enabled"
      )
    )
  }

  return {
    kind: "recognized",
    target: {
      kind: "tsc",
      compiler: invocation.compiler,
      mode,
      cwd: normalizedCwd,
      tsconfig,
      tsconfigChain: [...new Set(loaded.layers.map((layer) => layer.path))].sort(),
      noEmit,
      emitDeclarationOnly,
      declaration,
      declarationMap,
      skipLibCheck,
      outDir,
      targetCompatibility,
      declarationBoundary,
      blockingDiagnostics,
      preserveShellCommand: blockingDiagnostics.length > 0
    }
  }
}

/**
 * Inspects a CI step directly as a nonincremental `tsc` or `vibelang` command.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const inspectTscStep = (
  step: Pick<Step, "command" | "cwd" | "runner">,
  context: TscContext
): TscInspection => {
  const parsed = commands(step.command)
  if (parsed === undefined) return { kind: "none" }
  const active = parsed.filter((command) => !isInertLine(command))
  const [only, ...more] = active
  if (only === undefined) return { kind: "none" }
  const words = only.words.map((word) => word.text)
  const extracted = extractTscInvocation(words, context.packageScripts)
  if (extracted === undefined) return { kind: "none" }
  const plain = !step.command.includes(">") &&
    more.length === 0 &&
    (only.joint === "first" || only.joint === ";") &&
    !only.background &&
    !only.conditional &&
    only.assignments.length === 0 &&
    only.words.every((word) => word.literal)
  if (!plain) {
    return {
      kind: "rejected",
      compiler: extracted.compiler,
      diagnostics: [diag("tsc-complex-shell", "tsc command uses extra shell syntax, redirections or variables")]
    }
  }
  return inspectTscWords(words, step.cwd, context, step.runner)
}
