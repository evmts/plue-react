/** Conservative changed-file selection, including reverse target dependencies.
 * @since 0.1.0
 */

import * as Input from "@smthrs/targets/Input"
import * as Target from "@smthrs/targets/Target"
import * as Data from "effect/Data"
import { Minimatch } from "minimatch"
import * as Fs from "node:fs"
import * as Path from "node:path"
import * as ContainedProcess from "./internal/ContainedProcess.ts"
import { inputPackage } from "./internal/InputPackage.ts"
import { managerFilesOf, nodeModulesDirectories } from "./internal/PackagePlanner.ts"
import { contains } from "./internal/Path.ts"
import * as RulePolicy from "./internal/RulePolicy.ts"
import type { PackageIndex } from "./PackageIndex.ts"
import { productionSourceRoots } from "./Planner.ts"

/** Affected discovery refused a git result or could not finish within its bound.
 * @category errors
 * @since 1.0.0-rc.0
 */
export class AffectedGitError extends Data.TaggedError("smithers-build/AffectedGitError")<{
  readonly code: ContainedProcess.ProcessError["code"] | "nonzero_exit" | "invalid_timeout"
  readonly args: ReadonlyArray<string>
  readonly message: string
  readonly cause?: unknown
}> {
  constructor(code: AffectedGitError["code"], args: ReadonlyArray<string>, message: string, cause?: unknown) {
    super({ code, args: [...args], message, ...(cause === undefined ? {} : { cause }) })
  }
}

/** Where discovery runs and the bounds it runs under. */
interface DiscoveryOptions {
  readonly base: string
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
}

/**
 * The repository's version control as discovery reads it: Git, or Jujutsu in a
 * workspace that holds `.jj` without `.git`. `exec` runs one bounded
 * subcommand and returns its standard output, refusing a non-zero exit.
 */
const repository = (root: string, options: DiscoveryOptions, run: typeof ContainedProcess.run) => {
  const timeoutMs = options.timeoutMs ?? 60_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000) {
    throw new AffectedGitError("invalid_timeout", [], "git timeout must be an integer from 1 to 86400000ms")
  }
  const jj = !Fs.existsSync(Path.join(root, ".git")) && Fs.existsSync(Path.join(root, ".jj"))
  const command = jj ? "jj" : "git"
  const exec = async (subcommand: string, rest: ReadonlyArray<string>): Promise<string> => {
    const name = `${command} ${subcommand}`
    const args = [...(jj ? ["--no-pager", "--color=never"] : []), subcommand, ...rest]
    let stdout = ""
    let stderr = ""
    let code: number
    try {
      code = await run({
        command,
        args,
        cwd: root,
        signal: options.signal,
        environment: options.environment,
        timeoutMs,
        maxOutputBytes: 16 * 1024 * 1024,
        fatalUtf8: true,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        }
      })
    } catch (cause) {
      throw new AffectedGitError(
        cause instanceof ContainedProcess.ProcessError ? cause.code : "process_failed",
        args,
        `${name} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause
      )
    }
    if (code !== 0) {
      throw new AffectedGitError("nonzero_exit", args, `${name} exited ${code}: ${stderr.trim()}`, {
        exitCode: code,
        stderr
      })
    }
    return stdout
  }
  return {
    jj,
    exec,
    /** A Jujutsu revision for the base; Git's `HEAD` is the working copy's parent there. */
    jjBase: options.base === "HEAD" ? "@-" : options.base,
    /** Resolves a user revision before any command reads it; a leading dash cannot become an option. */
    gitRevision: async (ref: string) =>
      (await exec("rev-parse", ["--verify", "--end-of-options", `${ref}^{commit}`])).trim()
  }
}

/** Collects changed paths from explicit inputs or a verified Git comparison.
 * The optional process runner admits bounded host execution and fault injection.
 * @category querying
 * @since 0.1.0
 */
export const changedPaths = async (
  root: string,
  options: DiscoveryOptions & {
    readonly head?: string | undefined
    readonly files?: ReadonlyArray<string> | undefined
  },
  run: typeof ContainedProcess.run = ContainedProcess.run
): Promise<ReadonlyArray<string>> => {
  if (options.signal?.aborted) {
    throw new AffectedGitError("cancelled", [], "affected discovery cancelled", options.signal.reason)
  }
  if (options.files !== undefined) return [...new Set(options.files)].sort()
  const vcs = repository(root, options, run)
  if (vcs.jj) {
    const stdout = await vcs.exec("diff", [
      "--template",
      "if(status == \"renamed\", json(source.path()) ++ \"\\0\") ++ json(path) ++ \"\\0\"",
      `--from=${vcs.jjBase}`,
      `--to=${options.head ?? "@"}`
    ])
    // JSON protects control characters from display escaping and a leading BOM from UTF-8 decoding.
    const jjPaths = stdout.split("\0").filter(Boolean).map((record) => JSON.parse(record) as string)
    return [...new Set(jjPaths)].sort()
  }
  const gitPaths = async (subcommand: string, rest: ReadonlyArray<string>) =>
    (await vcs.exec(subcommand, rest)).split("\0").filter(Boolean)
  const base = await vcs.gitRevision(options.base)
  const paths = options.head === undefined
    ? [
      ...await gitPaths("diff", ["--relative", "--name-only", "--no-renames", "-z", base, "--"]),
      ...await gitPaths("ls-files", ["--others", "--exclude-standard", "-z"])
    ]
    : await gitPaths("diff", [
      "--relative",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      await vcs.gitRevision(options.head),
      "--"
    ])
  return [...new Set(paths)].sort()
}

/**
 * The text each path held at the base revision, in the spelling
 * {@link changedPaths} reports. A path the base holds no file at has no entry:
 * a file added since, or a name that was a directory there.
 *
 * @category querying
 * @since 1.0.0
 */
export const baseTexts = async (
  root: string,
  options: DiscoveryOptions & { readonly paths: ReadonlyArray<string> },
  run: typeof ContainedProcess.run = ContainedProcess.run
): Promise<ReadonlyMap<string, string>> => {
  const texts = new Map<string, string>()
  if (options.paths.length === 0) return texts
  const vcs = repository(root, options, run)
  if (vcs.jj) {
    // A fileset string literal takes JSON's escapes; `root-file` reads the path exactly, never as a glob.
    const fileset = (path: string) => `root-file:${JSON.stringify(path)}`
    const listed = await vcs.exec("file", [
      "list",
      `--revision=${vcs.jjBase}`,
      "--template",
      "json(path) ++ \"\\0\"",
      "--",
      ...options.paths.map(fileset)
    ])
    for (const record of listed.split("\0").filter(Boolean)) {
      const path = JSON.parse(record) as string
      texts.set(path, await vcs.exec("file", ["show", `--revision=${vcs.jjBase}`, "--", fileset(path)]))
    }
    return texts
  }
  const base = await vcs.gitRevision(options.base)
  const listed = await vcs.exec("ls-tree", ["-z", base, "--", ...options.paths])
  for (const record of listed.split("\0").filter(Boolean)) {
    // `<mode> <type> <object>\t<path>`: only a blob is a file's text.
    const tab = record.indexOf("\t")
    if (record.slice(0, tab).split(" ")[1] !== "blob") continue
    const path = record.slice(tab + 1)
    texts.set(path, await vcs.exec("show", [`${base}:./${path}`]))
  }
  return texts
}

/**
 * Every file the base revision holds, workspace-relative: the inventory a
 * base's package declarations are found in, which no file added to the
 * checkout since can hide. A Git submodule is a nested checkout, not a file,
 * and is left out.
 *
 * @category querying
 * @since 1.0.0
 */
export const baseFiles = async (
  root: string,
  options: DiscoveryOptions,
  run: typeof ContainedProcess.run = ContainedProcess.run
): Promise<ReadonlyArray<string>> => {
  const vcs = repository(root, options, run)
  if (vcs.jj) {
    const listed = await vcs.exec("file", ["list", `--revision=${vcs.jjBase}`, "--template", "json(path) ++ \"\\0\""])
    return listed.split("\0").filter(Boolean).map((record) => JSON.parse(record) as string)
  }
  const listed = await vcs.exec("ls-tree", ["-r", "-z", await vcs.gitRevision(options.base)])
  const files: Array<string> = []
  for (const record of listed.split("\0").filter(Boolean)) {
    // `<mode> <type> <object>\t<path>`: only a blob is a file.
    const tab = record.indexOf("\t")
    if (record.slice(0, tab).split(" ")[1] === "blob") files.push(record.slice(tab + 1))
  }
  return files
}

const globalPath = (path: string): boolean =>
  !path.includes("/") || path.startsWith(".smithers/") || Input.isDeclarationFileName(Path.posix.basename(path)) ||
  /(^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|flake\.lock|go\.sum|[^/]*\.lock|package\.json|tsconfig[^/]*\.json|\.npmrc|\.yarnrc[^/]*|\.gitignore)$/
    .test(path)

const ambientInput = (input: Input.Declared): boolean => input._tag === "GitDiff" || input._tag === "PnpmWorkspace"

/** One cause by which one changed file directly affects one source target.
 * @category models
 * @since 1.0.0
 */
export interface Change {
  readonly file: string
  readonly kind:
    | "ambient-input"
    | "uncacheable"
    | "sandbox-input"
    | "indirect-input"
    | "package"
    | "declared-input"
    | "empty"
  /** The declared input, for `declared-input`, `ambient-input` and an input's `indirect-input`. */
  readonly input?: Input.Declared
  /** The readable directory, for `sandbox-input` and a directory's `indirect-input`. */
  readonly readPath?: string
}

/**
 * A target that a changed file affects directly. `changes` holds ascending
 * indexes into the selection's `changeSets`; the union of those sets is every
 * (file, cause) pair that affects this target.
 *
 * @category models
 * @since 1.0.0
 */
export interface Source {
  readonly label: string
  readonly rule: string
  readonly changes: ReadonlyArray<number>
}

/** Why every root was selected when a global or unowned file changed.
 * @category models
 * @since 1.0.0
 */
export interface GlobalCause {
  readonly file: string
  readonly kind: "global-input" | "unknown-input"
}

/** A plain selection: each selected root with every changed file that reaches it.
 * @category models
 * @since 1.0.0
 */
export interface Selection {
  readonly pattern: string
  readonly files: ReadonlyArray<string>
  readonly conservative: boolean
  readonly globalInputs: ReadonlyArray<string>
  readonly targets: ReadonlyArray<{ readonly label: string; readonly reasons: ReadonlyArray<string> }>
}

/**
 * An explained selection, factored so its size grows with the selection, not
 * with roots times changed files. Each distinct change record is stored once
 * in `changes`, and each distinct set of them once in `changeSets`, one set
 * per cause of a source. A root's reasons are the files of
 * `changes[i]` for every `i` in `changeSets[s]`, for every `s` in each of its
 * sources' `changes`; a route from a source to a root is a path through
 * `edges`, which maps each target reachable from a source to its direct
 * dependents inside the selected closure.
 *
 * @category models
 * @since 1.0.0
 */
export interface ExplainedSelection {
  readonly pattern: string
  readonly files: ReadonlyArray<string>
  readonly conservative: boolean
  readonly globalInputs: ReadonlyArray<string>
  /** Conservative selections only: one cause per global or unowned file, sorted by file. */
  readonly globalCauses: ReadonlyArray<GlobalCause>
  /** `sources` holds ascending indexes into the top-level `sources`; absent when conservative. */
  readonly targets: ReadonlyArray<{ readonly label: string; readonly sources?: ReadonlyArray<number> }>
  readonly sources: ReadonlyArray<Source>
  /** Each distinct set of change indexes, ascending, in first use walking `sources`. */
  readonly changeSets: ReadonlyArray<ReadonlyArray<number>>
  /** Each distinct change record, sorted by file, kind, then input and read path. */
  readonly changes: ReadonlyArray<Change>
  readonly edges: Readonly<Record<string, ReadonlyArray<string>>>
}

/** Options for {@link select}.
 * @category models
 * @since 1.0.0
 */
export interface SelectOptions {
  readonly explain?: boolean
  readonly cacheDirectory?: string
  /**
   * Whether a change to the build tool's own sources selects every target.
   * It does by default, because the tool that produces a result is part of
   * the result. `false` reads those sources as ordinary files, for a caller
   * that attributes them itself, as test units do for the files a test reads.
   */
  readonly toolSources?: boolean
  /**
   * The host whose native separators the changed paths may use; this
   * process's host by default. Only Windows spells a separator as a
   * backslash, which every other host admits as a filename character.
   */
  readonly platform?: NodeJS.Platform
}

const compileInput = (
  input: Input.Declared,
  packagePath: string,
  glob: (pattern: string) => Minimatch
): (path: string) => boolean => {
  switch (input._tag) {
    case "File": {
      const resolved = Input.resolvePath(packagePath, input.path)
      return (path) => resolved === path
    }
    case "Glob": {
      const pattern = glob(Input.resolvePath(packagePath, input.pattern))
      const excludes = input.exclude.map((exclude) => glob(Input.resolvePath(packagePath, exclude)))
      return (path) => pattern.match(path) && !excludes.some((exclude) => exclude.match(path))
    }
    // An install's identity is its manifest and lockfiles; the installed tree
    // is ignored state and never a changed path.
    case "NodeModules": {
      const paths = Input.nodeModulesPaths(packagePath, input)
      const identity = new Set([paths.manifest, ...paths.lockfiles])
      return (path) => identity.has(path)
    }
    // A link's identity is its own target string, which changes only as a
    // change to the link's path; what it points at is never its input.
    case "Link": {
      const resolved = Input.resolvePath(packagePath, input.path)
      return (path) => resolved === path
    }
    // Ambient inputs affect their target but do not own changed paths.
    case "GitDiff":
    case "PnpmWorkspace":
      return () => false
  }
}

/** Selects roots, among the union of the patterns, whose declarations, package inputs or dependencies may have changed.
 * Every uncacheable target, and each target depending on one, is selected by any change.
 * With `explain`, returns the factored {@link ExplainedSelection} instead of per-root reasons.
 * @category querying
 * @since 0.1.0
 */
export function select(
  index: PackageIndex,
  patterns: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  options: SelectOptions & { readonly explain: true }
): ExplainedSelection
export function select(
  index: PackageIndex,
  patterns: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  options?: SelectOptions & { readonly explain?: false }
): Selection
export function select(
  index: PackageIndex,
  patterns: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  options?: SelectOptions
): Selection | ExplainedSelection
export function select(
  index: PackageIndex,
  patterns: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  options: SelectOptions = {}
): Selection | ExplainedSelection {
  const windows = (options.platform ?? process.platform) === "win32"
  const normalized = [
    ...new Set(paths.map((path) => {
      const value = (windows ? path.replaceAll("\\", "/") : path).replace(/^\.\//, "")
      if (value === "" || Path.posix.isAbsolute(value) || value.split("/").includes("..")) {
        throw new Error(`invalid workspace-relative changed path: ${path}`)
      }
      return value
    }))
  ].sort()
  const rows = index.targets()
  const selected = [
    ...new Map(patterns.flatMap((pattern) => index.resolve(pattern)).map((row) => [row.label, row])).values()
  ]
  const reasons = new Map<string, Set<string>>()
  const labels = new Map(rows.map((row) => [row.target, row.label]))
  let privateCounter = 0
  const labelOf = (target: Target.AnyTarget): string => {
    let label = labels.get(target)
    if (label === undefined) {
      // Diagnostic-local names, like the planner's private labels; never exported roots.
      const metadata = entry(target)
      label = `//${metadata.packagePath}:__private_${
        metadata.metadata.target.replace(/[^A-Za-z0-9]/g, "_")
      }_${++privateCounter}`
      labels.set(target, label)
    }
    return label
  }
  const globs = new Map<string, Minimatch>()
  const glob = (pattern: string): Minimatch => {
    let compiled = globs.get(pattern)
    if (compiled === undefined) {
      compiled = new Minimatch(pattern, { dot: true })
      globs.set(pattern, compiled)
    }
    return compiled
  }
  const cacheDirectory = options.cacheDirectory ?? index.workspace.cache.directory
  let realRoot = index.root
  let rootPresent = true
  try {
    realRoot = Fs.realpathSync(index.root)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    rootPresent = code !== "ENOENT" && code !== "ENOTDIR"
  }
  const links = new Map<string, ReadonlyArray<string> | undefined>()
  const indirectFiles = new Map<string, boolean>()
  const indirectFile = (path: string): boolean => {
    if (!rootPresent) return false
    const known = indirectFiles.get(path)
    if (known !== undefined) return known
    const absolute = Path.resolve(realRoot, path)
    let indirect = false
    try {
      const resolved = Fs.realpathSync(absolute)
      indirect = resolved !== absolute && contains(realRoot, resolved)
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      // A dangling link may become readable when its referent is created.
      for (
        let current = absolute;
        current !== realRoot && current !== Path.dirname(current);
        current = Path.dirname(current)
      ) {
        try {
          if (Fs.lstatSync(current).isSymbolicLink()) {
            indirect = true
            break
          }
        } catch { /* An absent ancestor grants no additional authority. */ }
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") indirect = true
    }
    indirectFiles.set(path, indirect)
    return indirect
  }
  const globLinks = (directory: string): ReadonlyArray<string> | undefined => {
    if (links.has(directory)) return links.get(directory)
    const found: Array<string> = []
    const pending = [directory]
    let entries = 0
    let listed = false
    try {
      for (const current of pending) {
        const children = Fs.readdirSync(Path.resolve(index.root, current), { withFileTypes: true })
        listed = true
        for (const item of children) {
          if (++entries > 100_000) {
            links.set(directory, undefined)
            return undefined
          }
          if (item.name === "node_modules" || item.name === ".git") continue
          const path = Path.posix.join(current, item.name)
          if (path === cacheDirectory || path.startsWith(cacheDirectory + "/")) continue
          if (item.isSymbolicLink()) found.push(path)
          // This is a conservative alias survey, not an input expansion.
          // Entered repositories can make nested packages readable.
          else if (item.isDirectory()) pending.push(path)
        }
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (listed || code !== "ENOENT" && code !== "ENOTDIR") {
        links.set(directory, undefined)
        return undefined
      }
    }
    links.set(directory, found)
    return found
  }
  const indirectInput = (input: Input.Declared, packagePath: string): boolean => {
    if (!rootPresent) return false
    if (input._tag === "File") return indirectFile(Input.resolvePath(packagePath, input.path))
    if (input._tag === "NodeModules") {
      const paths = Input.nodeModulesPaths(packagePath, input)
      return [paths.tree, paths.manifest, ...paths.lockfiles].some(indirectFile)
    }
    if (input._tag !== "Glob") return false
    const pattern = glob(Input.resolvePath(packagePath, input.pattern))
    // Use the matcher's parsed alternatives, including literal patterns,
    // braces and extglobs. A fully literal pattern names a file, not a dir.
    let compiled: ((path: string) => boolean) | undefined
    return pattern.set.some((alternative) => {
      const segments: Array<string> = []
      for (const part of alternative) {
        if (typeof part !== "string") break
        segments.push(part)
      }
      if (segments.length === alternative.length) segments.pop()
      const found = globLinks(segments.join("/"))
      if (found === undefined) return true
      if (found.length === 0) return false
      compiled ??= compileInput(input, packagePath, glob)
      return found.some(compiled)
    })
  }
  const entries = new Map<Target.AnyTarget, {
    readonly metadata: Target.Metadata
    readonly packagePath: string
    readonly packagePrefix: string | undefined
    readonly ambient: boolean
    readonly declaredPath: (path: string) => boolean
  }>()
  const entry = (target: Target.AnyTarget) => {
    let value = entries.get(target)
    if (value !== undefined) return value
    const metadata = Target.metadata(target)
    const packagePath = index.ownerOf(target) ?? ""
    const packagePrefix = packagePath === "" ? undefined : `${packagePath}/`
    let inputs: ReadonlyArray<(path: string) => boolean> | undefined
    const compiledInputs = (): ReadonlyArray<(path: string) => boolean> => {
      if (inputs === undefined) {
        const inputPkg = inputPackage(metadata, packagePath)
        inputs = metadata.inputs.map((input) => compileInput(input, inputPkg, glob))
      }
      return inputs
    }
    const declaredPath = (path: string): boolean => {
      const list = compiledInputs()
      for (let i = 0; i < list.length; i++) {
        if (list[i]!(path)) return true
      }
      return false
    }
    value = {
      metadata,
      packagePath,
      packagePrefix,
      ambient: metadata.inputs.some(ambientInput),
      declaredPath
    }
    entries.set(target, value)
    return value
  }
  const implementationRoots = options.toolSources === false ?
    [] :
    productionSourceRoots().map((source) => Path.relative(index.root, source.directory).replaceAll("\\", "/"))
      .filter((path) => path !== ".." && !path.startsWith("../") && !Path.isAbsolute(path))
  const workspaceInputs = managerFilesOf(index.workspace)
  const indirectWorkspace = workspaceInputs.some(indirectFile)
  // A declaration helper builds other packages' targets as a PACKAGE.ts does:
  // every module the declarations import, directly or by name, is a global input.
  // Named workspace imports also cover their source directory, including new files.
  const declarationModules = new Set(index.modules)
  const declarationRoots = index.moduleRoots
  const global = normalized.filter((path) =>
    globalPath(path) || workspaceInputs.includes(path) || indirectWorkspace || declarationModules.has(path) ||
    declarationRoots.some((directory) => directory === "." || path === directory || path.startsWith(`${directory}/`)) ||
    implementationRoots.some((directory) => path === directory || path.startsWith(`${directory}/`))
  )
  // An unowned file may be an ambient input; conservatively invalidate the graph.
  // Check fast package-prefix ownership first so we never compile globs for
  // unrelated targets when a changed file belongs to a known package.
  const packagePrefixes = normalized.length === 0
    ? []
    : [...new Set(rows.map((row) => row.packagePath).filter((pkg) => pkg !== ""))]
      .map((pkg) => `${pkg}/`)
  const unknown = normalized.filter((path) => {
    for (let i = 0; i < packagePrefixes.length; i++) {
      if (path.startsWith(packagePrefixes[i]!)) return false
    }
    for (let i = 0; i < rows.length; i++) {
      if (entry(rows[i]!.target).declaredPath(path)) return false
    }
    return true
  })
  const conservative = global.length + unknown.length > 0
  const globalInputs = [...new Set([...global, ...unknown])].sort()
  const envelope = { pattern: patterns.join(" "), files: normalized, conservative, globalInputs }
  // Explained, a conservative selection names its causes once, not once per root.
  if (conservative && options.explain) {
    const globals = new Set(global)
    return {
      ...envelope,
      globalCauses: globalInputs.map((file) => ({
        file,
        kind: globals.has(file) ? "global-input" as const : "unknown-input" as const
      })),
      targets: selected.map((row) => ({ label: row.label })),
      sources: [],
      changeSets: [],
      changes: [],
      edges: {}
    }
  }
  const sources: Array<{ readonly target: Target.AnyTarget; readonly changes: ReadonlyArray<number> }> = []
  const changeSets: Array<ReadonlyArray<number>> = []
  const changes: Array<Change> = []
  const reached = new Map<Target.AnyTarget, Array<number>>()
  const edges = new Map<string, ReadonlyArray<string>>()
  if (conservative) {
    for (const row of selected) reasons.set(row.label, new Set(globalInputs))
  } else if (normalized.length > 0) {
    const direct = new Map<Target.AnyTarget, (path: string) => boolean>()
    // A cause is a change record without its file: (kind, input, readPath).
    // Each target's causes are interned once; a (cause, file) pair becomes an
    // integer, so explaining allocates nothing per (source, file).
    const causeIds = new Map<string, number>()
    const causeOf: Array<{ readonly cause: Omit<Change, "file">; readonly key: string }> = []
    const internCause = (cause: Omit<Change, "file">): number => {
      const key = `${cause.kind}\0${cause.input === undefined ? "" : JSON.stringify(cause.input)}\0${
        cause.readPath ?? ""
      }`
      let id = causeIds.get(key)
      if (id === undefined) {
        causeIds.set(key, id = causeOf.length)
        causeOf.push({ cause, key })
      }
      return id
    }
    const causesOf = new Map<
      Target.AnyTarget,
      ReadonlyArray<{ readonly cause: number; readonly matches: ((file: string) => boolean) | undefined }>
    >()
    const reverse = new Map<Target.AnyTarget, Set<Target.AnyTarget>>()
    const selectors = new Map<string, ReadonlyArray<Target.AnyTarget>>()
    const pending = selected.map((row) => row.target)
    // Index the selected closure once, including private and verb-specific edges.
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const target = pending[cursor]!
      if (direct.has(target)) continue
      const value = entry(target)
      const metadata = value.metadata
      const prefix = value.packagePrefix
      const views = metadata.kinds.map((kind) => metadata.forKind(kind))
      const viewInputs = views.flatMap((view) => view.inputs)
      const readsPackage = RulePolicy.readsPackage(
        metadata.target,
        [metadata.attrs, ...views.map((view) => view.attrs)],
        index.workspace.sandboxes
      )
      const sandboxDirectories = RulePolicy.sandboxReadDirectories(
        metadata.target,
        [metadata.attrs, ...views.map((view) => view.attrs)],
        value.packagePath,
        cacheDirectory,
        [
          ...nodeModulesDirectories([".", value.packagePath]),
          ...[...metadata.inputs, ...viewInputs].flatMap((input) =>
            input._tag === "NodeModules"
              ? [Input.nodeModulesPaths(inputPackage(metadata, value.packagePath), input).tree]
              : []
          )
        ]
      )
      const sandboxInputs = sandboxDirectories.map((directory) => ({
        readPath: directory,
        matches: (path: string) =>
          directory === "." || directory === "" || path === directory || path.startsWith(directory + "/")
      }))
      const indirectDirectories = sandboxDirectories.filter(indirectFile)
      const indirect = [...metadata.inputs, ...viewInputs].filter((input) =>
        indirectInput(input, inputPackage(metadata, value.packagePath))
      )
      // Pure composition rules (Suite, Alias) execute nothing of their own and
      // have no undeclared inputs; they are affected strictly through dependencies.
      const isCompositionRule = metadata.target === "Suite" || metadata.target === "Alias"
      // An uncacheable target makes no promise that its inputs are complete: it may import
      // undeclared packages or read files it never declared. Only running it is sound.
      const policyCache = RulePolicy.of(metadata.target).cache
      const uncacheable = !isCompositionRule &&
        (policyCache === false ||
          policyCache === undefined && (!metadata.cacheable || views.some((view) => !view.cacheable)))
      const everyChange = indirect.length > 0 || indirectDirectories.length > 0 || value.ambient ||
        viewInputs.some(ambientInput) || uncacheable
      const inputs = viewInputs
        .map((input) => compileInput(input, inputPackage(metadata, value.packagePath), glob))
      direct.set(
        target,
        (path) =>
          everyChange || value.declaredPath(path) || sandboxInputs.some((input) => input.matches(path)) ||
          readsPackage && prefix !== undefined && path.startsWith(prefix) ||
          inputs.some((input) => input(path)) ||
          metadata.inputs.length === 0 && metadata.dependencies.length === 0
      )
      if (options.explain) {
        const declarations = [...new Set([...metadata.inputs, ...viewInputs])]
        const declared = declarations.map((input) => ({
          input,
          matches: compileInput(input, inputPackage(metadata, value.packagePath), glob)
        }))
        // `matches` undefined: the cause applies to every changed file.
        const causes: Array<{ readonly cause: number; readonly matches: ((file: string) => boolean) | undefined }> = []
        const add = (cause: Omit<Change, "file">, matches?: (file: string) => boolean) => {
          const id = internCause(cause)
          if (!causes.some((existing) => existing.cause === id)) causes.push({ cause: id, matches })
        }
        for (const { input, matches } of declared) {
          if (ambientInput(input)) add({ kind: "ambient-input", input })
          else add({ kind: "declared-input", input }, matches)
        }
        for (const { readPath, matches } of sandboxInputs) add({ kind: "sandbox-input", readPath }, matches)
        for (const input of indirect) add({ kind: "indirect-input", input })
        for (const readPath of indirectDirectories) add({ kind: "indirect-input", readPath })
        if (uncacheable) add({ kind: "uncacheable" })
        if (readsPackage && prefix !== undefined) {
          add({ kind: "package" }, (file) => file.startsWith(prefix))
        }
        if (metadata.inputs.length === 0 && metadata.dependencies.length === 0) add({ kind: "empty" })
        causesOf.set(target, causes)
      }
      const dependencies = new Set([
        ...metadata.dependencies,
        ...views.flatMap((view) => view.dependencies)
      ])
      for (const selector of [...metadata.dependencySelectors, ...views.flatMap((view) => view.dependencySelectors)]) {
        const label = `${selector.pattern}:${selector.target}`
        let resolved = selectors.get(label)
        if (resolved === undefined) {
          resolved = index.resolve(label).map((row) => row.target)
          selectors.set(label, resolved)
        }
        for (const dependency of resolved) dependencies.add(dependency)
      }
      for (const dependency of dependencies) {
        let dependents = reverse.get(dependency)
        if (dependents === undefined) reverse.set(dependency, dependents = new Set())
        dependents.add(target)
        pending.push(dependency)
      }
    }
    if (options.explain) {
      // Each directly affected target is one source. A (cause, file) pair is
      // the integer cause * files + file, interned to a provisional change id;
      // a source keeps one integer list per cause. Reach is computed once per
      // source, never per changed path.
      const files = normalized.length
      const provisional = new Map<number, number>()
      const pairs: Array<number> = []
      const listsOf = new Map<Target.AnyTarget, Array<Array<number>>>()
      normalized.forEach((path, file) => {
        for (const [target, matches] of direct) {
          if (!matches(path)) continue
          const causes = causesOf.get(target)!
          let lists = listsOf.get(target)
          if (lists === undefined) listsOf.set(target, lists = causes.map(() => []))
          causes.forEach(({ cause, matches: applies }, at) => {
            if (applies !== undefined && !applies(path)) return
            const pair = cause * files + file
            let id = provisional.get(pair)
            if (id === undefined) {
              provisional.set(pair, id = pairs.length)
              pairs.push(pair)
            }
            lists[at]!.push(id)
          })
        }
      })
      // Final change order: file, then kind, then input and read path. Files
      // are already sorted, so a cause list stays ascending after renumbering.
      const order = pairs.map((_, id) => id).sort((left, right) => {
        const leftFile = pairs[left]! % files
        const rightFile = pairs[right]! % files
        if (leftFile !== rightFile) return leftFile - rightFile
        const leftKey = causeOf[Math.floor(pairs[left]! / files)]!.key
        const rightKey = causeOf[Math.floor(pairs[right]! / files)]!.key
        // One file never repeats a cause, so keys never tie here.
        return leftKey < rightKey ? -1 : 1
      })
      const renumbered = new Array<number>(pairs.length)
      order.forEach((id, at) => {
        renumbered[id] = at
        changes.push({ file: normalized[pairs[id]! % files]!, ...causeOf[Math.floor(pairs[id]! / files)]!.cause })
      })
      // Labels are assigned in discovery order so private names are stable.
      const found = [...listsOf].map(([target, lists]) => ({ target, label: labelOf(target), lists }))
      // Labels are unique, so the order is total without a tie arm.
      found.sort((left, right) => left.label < right.label ? -1 : 1)
      const setIds = new Map<string, number>()
      const roots = new Set(selected.map((row) => row.target))
      const expanded = new Set<Target.AnyTarget>()
      found.forEach(({ lists, target: source }, at) => {
        const sets = lists.filter((list) => list.length > 0)
          .map((list) => list.map((id) => renumbered[id]!))
          .sort((left, right) => left[0]! - right[0]!)
          .map((set) => {
            const key = set.join(",")
            let id = setIds.get(key)
            if (id === undefined) {
              setIds.set(key, id = changeSets.length)
              changeSets.push(set)
            }
            return id
          })
        sources.push({ target: source, changes: [...new Set(sets)].sort((left, right) => left - right) })
        const seen = new Set([source])
        for (const target of seen) {
          if (roots.has(target)) {
            let into = reached.get(target)
            if (into === undefined) reached.set(target, into = [])
            into.push(at)
          }
          const dependents = reverse.get(target)
          if (dependents === undefined) continue
          if (!expanded.has(target)) {
            expanded.add(target)
            edges.set(labelOf(target), [...dependents].map(labelOf).sort())
          }
          for (const dependent of dependents) seen.add(dependent)
        }
      })
    }
    for (const path of options.explain ? [] : normalized) {
      const affected = new Set<Target.AnyTarget>()
      for (const [target, matches] of direct) if (matches(path)) affected.add(target)
      // Set iteration includes newly added dependents and visits each target/path once,
      // even when several selected roots share dependencies or the graph has a cycle.
      for (const target of affected) {
        for (const dependent of reverse.get(target) ?? []) affected.add(dependent)
      }
      for (const row of selected) {
        if (!affected.has(row.target)) continue
        let causes = reasons.get(row.label)
        if (causes === undefined) reasons.set(row.label, causes = new Set())
        causes.add(path)
      }
    }
  }
  if (options.explain) {
    return {
      ...envelope,
      globalCauses: [],
      targets: selected.flatMap((row) => {
        const from = reached.get(row.target)
        return from === undefined ? [] : [{ label: row.label, sources: from }]
      }),
      sources: sources.map(({ changes: sets, target }) => ({
        label: labelOf(target),
        rule: entry(target).metadata.target,
        changes: sets
      })),
      changeSets,
      changes,
      edges: Object.fromEntries([...edges].sort(([left], [right]) => left < right ? -1 : 1))
    }
  }
  return {
    ...envelope,
    targets: selected.filter((row) => reasons.has(row.label)).map((row) => ({
      label: row.label,
      reasons: [...reasons.get(row.label)!].sort()
    }))
  }
}

/**
 * Whether changed files meet a pattern that names no target: an empty graph
 * or a renamed package, which would otherwise gate a real diff with nothing
 * and pass green. Pass the number of targets each pattern resolves to. A
 * pattern that resolves but whose targets the diff does not reach, or that
 * have no rule of the verb's kind, is a legitimate green.
 *
 * @category selection
 * @since 1.0.0
 */
export const silent = (files: ReadonlyArray<string>, resolved: ReadonlyArray<number>): boolean =>
  files.length > 0 && resolved.some((count) => count === 0)

/**
 * The labels an execution summary holds no record of: a planned target the
 * executor never recorded never ran, and that is red.
 *
 * @category selection
 * @since 1.0.0
 */
export const unrecorded = (
  labels: ReadonlyArray<string>,
  summary: { readonly results: ReadonlyArray<{ readonly label: string }> }
): ReadonlyArray<string> => {
  const recorded = new Set(summary.results.map((row) => row.label))
  return labels.filter((label) => !recorded.has(label))
}

/**
 * A summary in which a selected gate was skipped without a failure behind it,
 * turned red. A skip is a failure's shadow only when its `blockedBy` chain ends
 * at a failed row; one that ends anywhere else never ran for a reason of its
 * own (a review whose engine is not installed here), whatever else failed. The
 * skipped rows become failed rows that keep their reason, so the results
 * survive and the known-red list can still excuse one by label and failure.
 *
 * @category selection
 * @since 1.0.0
 */
export const unskipped = <
  S extends {
    readonly ok: boolean
    readonly counts: { readonly failed: number; readonly skipped: number }
    readonly results: ReadonlyArray<
      {
        readonly label: string
        readonly status: string
        readonly error?: string | undefined
        readonly blockedBy?: string | undefined
      }
    >
  }
>(labels: ReadonlyArray<string>, summary: S): S => {
  const selected = new Set(labels)
  const byLabel = new Map(summary.results.map((row) => [row.label, row]))
  const shadowOfFailure = (row: S["results"][number]): boolean => {
    const seen = new Set<string>()
    let current: S["results"][number] | undefined = row
    while (current !== undefined && current.status === "skipped" && current.blockedBy !== undefined) {
      if (seen.has(current.label)) return false
      seen.add(current.label)
      current = byLabel.get(current.blockedBy)
    }
    return current?.status === "failed"
  }
  const skipped = summary.results.filter((row) =>
    selected.has(row.label) && row.status === "skipped" && !shadowOfFailure(row)
  )
  if (skipped.length === 0) return summary
  return {
    ...summary,
    ok: false,
    counts: {
      ...summary.counts,
      failed: summary.counts.failed + skipped.length,
      skipped: summary.counts.skipped - skipped.length
    },
    results: summary.results.map((row) =>
      skipped.includes(row)
        ? { ...row, status: "failed", error: `skipped without running: ${row.error ?? "no reason recorded"}` }
        : row
    )
  }
}
