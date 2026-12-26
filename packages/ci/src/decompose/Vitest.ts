/**
 * Safe recognition of non-watch Vitest commands, coverage-merging and runtime
 * dependency preservation, the default split into `--shard` steps, and
 * explicit safe opt-in file-level unit splitting.
 *
 * Never drops coverage merging or thresholds, always classifies workspace
 * dependencies as full runtime dependencies (never declaration-only), tracks
 * Vitest config files as shared invalidating inputs, and fails closed with
 * actionable diagnostics whenever watch mode, dynamic config, `globalSetup`,
 * workspaces/projects, custom reporters, or sharding prevent safe rewriting.
 *
 * @since 1.0.0
 */

import type { Step } from "../contract/Inventory.vibe"
import { type Command, commands, quote } from "./Shell.vibe"
import type { ReadRepoFile } from "./Tsconfig.ts"
import { discoverTestFiles, inspectVitestConfig, type VitestConfigDiagnosticCode } from "./VitestConfig.ts"
import { join, type Manager } from "./Workspace.vibe"

/**
 * Specific diagnostic codes for rejected or constrained Vitest steps.
 *
 * @category models
 * @since 1.0.0
 */
export type VitestDiagnosticCode =
  | VitestConfigDiagnosticCode
  | "vitest-complex-shell"
  | "vitest-cwd-invalid"
  | "vitest-watch-mode"
  | "vitest-implicit-watch-mode"
  | "vitest-bench-mode"
  | "vitest-typecheck-mode"
  | "vitest-unsupported-subcommand"
  | "vitest-sharded"
  | "vitest-changed-filter"
  | "vitest-ui-mode"
  | "vitest-merge-reports"
  | "vitest-custom-reporter"
  | "vitest-custom-root"
  | "vitest-filter-or-sequence"
  | "vitest-positional-filter"
  | "vitest-unknown-flag"
  | "vitest-coverage-requires-merge"
  | "vitest-cli-coverage-needs-flag"
  | "vitest-cli-option-unmodeled"
  | "vitest-runner-wrapper"
  | "vitest-preceded-by-writes"
  | "vitest-too-few-files"
  | "vitest-step-followed"
  | "vitest-step-time-limit"

/**
 * One actionable diagnostic explaining why a Vitest step was rejected or
 * cannot be split / emitted as a typed target.
 *
 * @category models
 * @since 1.0.0
 */
export interface VitestDiagnostic {
  readonly code: VitestDiagnosticCode
  readonly message: string
}

/**
 * Effective coverage policy for a recognized Vitest step.
 *
 * @category models
 * @since 1.0.0
 */
export interface VitestCoverage {
  readonly mode: "enabled" | "disabled"
  readonly source: "cli" | "config" | "default"
  readonly requiresMerge: boolean
  readonly hasThresholds: boolean
}

/**
 * Parsed Vitest `--shard=K/N` metadata (1-based shard index and total shard
 * count).
 *
 * @category models
 * @since 1.0.0
 */
export interface VitestShard {
  readonly index: number
  readonly count: number
}

/**
 * A verified non-watch Vitest invocation with its config inputs, coverage
 * policy, full runtime dependencies, discovered test files, optional shard
 * metadata, and separate eligibility verdicts for typed
 * `S.Vitest({ units: "file" })` emission vs observed shell per-file splitting.
 *
 * @category models
 * @since 1.0.0
 */
export interface RecognizedVitest {
  readonly kind: "vitest"
  readonly cwd: string
  readonly config: string | undefined
  readonly configFiles: ReadonlyArray<string>
  readonly environment: string
  readonly coverage: VitestCoverage
  readonly passWithNoTests: boolean
  readonly bail: number | undefined
  readonly shard: VitestShard | undefined
  readonly testFiles: ReadonlyArray<string>
  readonly runtimeDependencyMode: "full"
  readonly runtimeDependencies: ReadonlyArray<string>
  readonly typedTargetEligible: boolean
  readonly typedTargetBlockers: ReadonlyArray<VitestDiagnostic>
  readonly shellFileSplitEligible: boolean
  readonly shellFileSplitBlockers: ReadonlyArray<VitestDiagnostic>
}

/**
 * Result of inspecting a command or step as a Vitest invocation.
 *
 * @category models
 * @since 1.0.0
 */
export type VitestInspection =
  | { readonly kind: "none" }
  | { readonly kind: "rejected"; readonly diagnostics: ReadonlyArray<VitestDiagnostic> }
  | { readonly kind: "recognized"; readonly target: RecognizedVitest }

/**
 * Context supplied to {@link inspectVitestWords} and {@link inspectVitestStep}.
 *
 * @category models
 * @since 1.0.0
 */
export interface VitestContext {
  readonly files: ReadonlySet<string>
  readonly readFile: ReadRepoFile
  readonly runtimeDependencies?: ReadonlyArray<string> | undefined
  readonly precededByWrites?: boolean | undefined
  readonly followed?: boolean | undefined
  readonly packageScripts?: ReadonlySet<string> | undefined
}

interface ParsedCli {
  readonly config: string | undefined
  readonly environment: string | undefined
  readonly cliCoverage: "enabled" | "disabled" | undefined
  readonly passWithNoTests: boolean
  readonly bail: number | undefined
  readonly shard: VitestShard | undefined
  readonly unmodeledCliFlags: ReadonlyArray<string>
  readonly diagnostics: ReadonlyArray<VitestDiagnostic>
}

const diag = (code: VitestDiagnosticCode, message: string): VitestDiagnostic => ({ code, message })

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

const isVitestBinary = (word: string): boolean =>
  word === "vitest" || word === "./node_modules/.bin/vitest" || word === "node_modules/.bin/vitest"

/**
 * Extracts Vitest CLI arguments from tokenized command words, or `undefined`
 * when the command does not invoke Vitest.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const extractVitestInvocation = (
  words: ReadonlyArray<string>,
  packageScripts?: ReadonlySet<string>
): ReadonlyArray<string> | undefined => {
  const [first, second, third] = words
  if (first === undefined) return undefined
  if (isVitestBinary(first)) return words.slice(1)
  if ((first === "pnpm" || first === "yarn") && second === "exec" && third !== undefined && isVitestBinary(third)) {
    return words.slice(3)
  }
  if (first === "nub" && second === "exec") {
    const skip = third === "--node" ? 3 : 2
    const target = words[skip]
    if (target !== undefined && isVitestBinary(target)) return words.slice(skip + 1)
  }
  if (first === "nub" && second === "x" && third !== undefined && isVitestBinary(third)) return words.slice(3)
  if (first === "pnpm" && second !== undefined && isVitestBinary(second) && packageScripts?.has(second) !== true) {
    return words.slice(2)
  }
  if (first === "bun" && second === "x" && third !== undefined && isVitestBinary(third)) return words.slice(3)
  if (first === "bunx" && second !== undefined && isVitestBinary(second)) return words.slice(2)
  if (first === "npx") {
    const skip = second === "--no" || second === "--no-install" ? 2 : 1
    const target = words[skip]
    if (target !== undefined && isVitestBinary(target)) return words.slice(skip + 1)
  }
  return undefined
}

const splitFlag = (word: string): readonly [name: string, inline: string | undefined] => {
  const eq = word.indexOf("=")
  return eq > 0 ? [word.slice(0, eq), word.slice(eq + 1)] : [word, undefined]
}

const parseBool = (raw: string | undefined): boolean | undefined => {
  if (raw === undefined || raw === "true") return true
  if (raw === "false") return false
  return undefined
}

const parseShard = (raw: string | undefined): VitestShard | undefined => {
  if (raw === undefined) return undefined
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(raw)
  if (match === null) return undefined
  const index = Number(match[1])
  const count = Number(match[2])
  return Number.isSafeInteger(index) && Number.isSafeInteger(count) && index >= 1 && index <= count
    ? { index, count }
    : undefined
}

const unsupportedSubcommands = new Set(["related", "list", "init"])

const parseCliArgs = (args: ReadonlyArray<string>): ParsedCli => {
  let config: string | undefined
  let environment: string | undefined
  let cliCoverage: "enabled" | "disabled" | undefined
  let passWithNoTests = false
  let bail: number | undefined
  let shard: VitestShard | undefined
  let explicitRun = false
  const unmodeledCliFlags: Array<string> = []
  const diagnostics: Array<VitestDiagnostic> = []

  let start = 0
  const first = args[0]
  if (first !== undefined && !first.startsWith("-")) {
    if (first === "run") {
      explicitRun = true
      start = 1
    } else if (first === "watch" || first === "dev") {
      diagnostics.push(diag("vitest-watch-mode", `subcommand "${first}" runs Vitest in watch mode`))
      start = 1
    } else if (first === "bench") {
      diagnostics.push(diag("vitest-bench-mode", "Vitest benchmark mode is not a unit test run"))
      start = 1
    } else if (first === "typecheck") {
      diagnostics.push(diag("vitest-typecheck-mode", "Vitest typecheck subcommand is not a runtime test run"))
      start = 1
    } else if (unsupportedSubcommands.has(first)) {
      diagnostics.push(diag("vitest-unsupported-subcommand", `Vitest subcommand "${first}" is not supported`))
      start = 1
    }
  }

  for (let index = start; index < args.length; index += 1) {
    const word = args[index]!
    if (!word.startsWith("-")) {
      diagnostics.push(diag("vitest-positional-filter", `positional test filter "${word}" narrows the suite`))
      continue
    }
    const [name, inline] = splitFlag(word)
    if (name === "--run") {
      const value = parseBool(inline)
      if (value === true) explicitRun = true
      else if (value === false) diagnostics.push(diag("vitest-watch-mode", "--run=false enables watch mode"))
      else diagnostics.push(diag("vitest-unknown-flag", `unsupported flag value "${word}"`))
      continue
    }
    if (name === "--no-watch") {
      explicitRun = true
      continue
    }
    if (name === "-w" || name === "--watch") {
      const value = parseBool(inline)
      if (value === false) explicitRun = true
      else diagnostics.push(diag("vitest-watch-mode", `flag "${word}" enables watch mode`))
      continue
    }
    if (name === "--shard") {
      const raw = inline ?? args[index + 1]
      if (inline === undefined && raw !== undefined && !raw.startsWith("-")) index += 1
      const parsed = parseShard(raw)
      if (parsed === undefined) {
        diagnostics.push(diag("vitest-unknown-flag", `invalid --shard value "${raw ?? ""}"`))
      } else if (shard !== undefined && (shard.index !== parsed.index || shard.count !== parsed.count)) {
        diagnostics.push(
          diag("vitest-unknown-flag", `conflicting --shard values "${shard.index}/${shard.count}" and "${raw}"`)
        )
      } else {
        shard = parsed
      }
      continue
    }
    if (name === "--changed") {
      diagnostics.push(diag("vitest-changed-filter", "--changed depends on git history"))
      if (inline === undefined && args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) index += 1
      continue
    }
    if (name === "--ui" || name === "--open") {
      diagnostics.push(diag("vitest-ui-mode", `interactive flag "${name}" is not a headless test run`))
      continue
    }
    if (name === "--merge-reports") {
      diagnostics.push(diag("vitest-merge-reports", "--merge-reports is already a report-merging step"))
      if (inline === undefined && args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) index += 1
      continue
    }
    if (name === "--workspace" || name === "--project") {
      diagnostics.push(diag("vitest-workspace-projects", `flag "${name}" selects Vitest workspace projects`))
      if (inline === undefined && args[index + 1] !== undefined) index += 1
      continue
    }
    if (name === "--reporter" || name === "--outputFile") {
      diagnostics.push(diag("vitest-custom-reporter", `flag "${name}" customizes report output`))
      if (inline === undefined && args[index + 1] !== undefined) index += 1
      continue
    }
    if (name === "--root" || name === "-r" || name === "--dir" || name === "--configLoader") {
      diagnostics.push(diag("vitest-custom-root", `flag "${name}" overrides Vitest root or config loader`))
      if (inline === undefined && args[index + 1] !== undefined) index += 1
      continue
    }
    if (name === "-t" || name === "--testNamePattern" || name.startsWith("--sequence.")) {
      diagnostics.push(diag("vitest-filter-or-sequence", `flag "${name}" filters tests or alters test sequencing`))
      if (inline === undefined && args[index + 1] !== undefined && !name.startsWith("--sequence.")) index += 1
      continue
    }
    if (name === "--typecheck" || name.startsWith("--typecheck.")) {
      diagnostics.push(diag("vitest-typecheck-mode", `flag "${name}" runs Vitest typecheck mode`))
      continue
    }
    if (name === "-c" || name === "--config") {
      const value = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value.startsWith("-")) {
        diagnostics.push(diag("vitest-unknown-flag", `flag "${name}" is missing its config path`))
      } else {
        config = value
      }
      continue
    }
    if (name === "--environment") {
      const value = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value.startsWith("-")) {
        diagnostics.push(diag("vitest-unknown-flag", "flag --environment is missing its value"))
      } else {
        environment = value
      }
      continue
    }
    if (name === "--coverage" || name === "--coverage.enabled") {
      const value = parseBool(inline)
      if (value === undefined) diagnostics.push(diag("vitest-unknown-flag", `unsupported flag value "${word}"`))
      else cliCoverage = value ? "enabled" : "disabled"
      continue
    }
    if (name === "--no-coverage") {
      cliCoverage = "disabled"
      continue
    }
    if (name === "--passWithNoTests") {
      const value = parseBool(inline)
      if (value === undefined) diagnostics.push(diag("vitest-unknown-flag", `unsupported flag value "${word}"`))
      else passWithNoTests = value
      continue
    }
    if (name === "--bail") {
      const raw = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      const parsed = raw !== undefined && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : undefined
      if (parsed === undefined) diagnostics.push(diag("vitest-unknown-flag", `invalid --bail value "${raw ?? ""}"`))
      else bail = parsed
      continue
    }
    if (name === "--silent" || name === "--no-file-parallelism" || name === "--color" || name === "--no-color") {
      if (name !== "--color" && name !== "--no-color") unmodeledCliFlags.push(word)
      continue
    }
    if (name === "--maxWorkers" || name === "--pool") {
      const value = inline ?? args[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value.startsWith("-")) {
        diagnostics.push(diag("vitest-unknown-flag", `flag "${name}" is missing its value`))
      } else {
        unmodeledCliFlags.push(inline === undefined ? `${name} ${value}` : word)
      }
      continue
    }
    diagnostics.push(diag("vitest-unknown-flag", `unrecognized Vitest flag "${word}"`))
  }

  if (!explicitRun && diagnostics.length === 0) {
    diagnostics.push(
      diag("vitest-implicit-watch-mode", "bare `vitest` defaults to watch mode outside CI; pass `vitest run`")
    )
  }

  return { config, environment, cliCoverage, passWithNoTests, bail, shard, unmodeledCliFlags, diagnostics }
}

/**
 * Inspects tokenized words of one command as a safe non-watch Vitest run in
 * `cwd`.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const inspectVitestWords = (
  words: ReadonlyArray<string>,
  cwd: string,
  context: VitestContext,
  runner?: string | undefined
): VitestInspection => {
  const args = extractVitestInvocation(words, context.packageScripts)
  if (args === undefined) return { kind: "none" }
  const normalizedCwd = normalizeCwd(cwd)
  if (normalizedCwd === undefined) {
    return {
      kind: "rejected",
      diagnostics: [diag("vitest-cwd-invalid", `working directory "${cwd}" cannot be resolved statically`)]
    }
  }
  const cli = parseCliArgs(args)
  if (cli.diagnostics.length > 0) {
    return { kind: "rejected", diagnostics: cli.diagnostics }
  }
  const config = inspectVitestConfig(normalizedCwd, cli.config, context.files, context.readFile)
  if (config.diagnostics.length > 0) {
    return { kind: "rejected", diagnostics: config.diagnostics }
  }

  const coverageMode: "enabled" | "disabled" = cli.cliCoverage !== undefined
    ? cli.cliCoverage
    : config.coverageEnabled === true
    ? "enabled"
    : "disabled"
  const coverageSource: "cli" | "config" | "default" = cli.cliCoverage !== undefined
    ? "cli"
    : config.coverageEnabled !== undefined
    ? "config"
    : "default"
  const coverage: VitestCoverage = {
    mode: coverageMode,
    source: coverageSource,
    requiresMerge: coverageMode === "enabled",
    hasThresholds: config.hasThresholds
  }

  const environment = cli.environment ?? config.environment ?? "node"
  const testFiles = discoverTestFiles(normalizedCwd, context.files, config.include, config.exclude)
  const runtimeDependencies = [...new Set(context.runtimeDependencies ?? [])].sort()

  const typedTargetBlockers: Array<VitestDiagnostic> = []
  if (cli.shard !== undefined) {
    typedTargetBlockers.push(
      diag(
        "vitest-sharded",
        `sharded Vitest run (--shard=${cli.shard.index}/${cli.shard.count}) must be coalesced across all ${cli.shard.count} shards before emitting S.Vitest`
      )
    )
  }
  if (runner !== undefined) {
    typedTargetBlockers.push(
      diag("vitest-runner-wrapper", "step carries a GitHub runner wrapper; keep shell execution until runner-free")
    )
  }
  if (context.precededByWrites === true) {
    typedTargetBlockers.push(
      diag("vitest-preceded-by-writes", "step follows non-install writes; keep observed shell execution")
    )
  }
  if (cli.cliCoverage === "enabled" && config.coverageEnabled !== true) {
    typedTargetBlockers.push(
      diag(
        "vitest-cli-coverage-needs-flag",
        "CLI passed --coverage without config coverage.enabled: true; S.Vitest relies on config when coverage is true"
      )
    )
  }
  if (cli.unmodeledCliFlags.length > 0) {
    typedTargetBlockers.push(
      diag("vitest-cli-option-unmodeled", `CLI flags (${cli.unmodeledCliFlags.join(", ")}) are not modeled by S.Vitest`)
    )
  }
  if (testFiles.length === 0) {
    typedTargetBlockers.push(diag("vitest-too-few-files", "no matching test files discovered for file-level units"))
  }

  const shellFileSplitBlockers: Array<VitestDiagnostic> = []
  if (cli.shard !== undefined) {
    shellFileSplitBlockers.push(
      diag(
        "vitest-sharded",
        `sharded Vitest run (--shard=${cli.shard.index}/${cli.shard.count}) cannot be split independently without coalescing shards`
      )
    )
  }
  if (coverage.requiresMerge) {
    shellFileSplitBlockers.push(
      diag(
        "vitest-coverage-requires-merge",
        "coverage is enabled; plain shell splitting would break coverage merging (use S.Vitest units: 'file')"
      )
    )
  }
  if (context.followed === true) {
    shellFileSplitBlockers.push(diag("vitest-step-followed", "a later step relies on this step's outputs"))
  }
  if (context.precededByWrites === true) {
    shellFileSplitBlockers.push(
      diag("vitest-preceded-by-writes", "step follows non-install writes in the same working tree")
    )
  }
  if (/^__limit=/m.test(runner ?? "")) {
    shellFileSplitBlockers.push(
      diag("vitest-step-time-limit", "step has a timeout-minutes limit that applies to the whole suite")
    )
  }
  if (runner !== undefined && /mkdir -p -- "\$__state"/.test(runner)) {
    shellFileSplitBlockers.push(diag("vitest-runner-wrapper", "step initializes shared runner state for the job"))
  }
  if (testFiles.length < 2) {
    shellFileSplitBlockers.push(
      diag("vitest-too-few-files", `found ${testFiles.length} test file(s); need at least 2 to split`)
    )
  }

  return {
    kind: "recognized",
    target: {
      kind: "vitest",
      cwd: normalizedCwd,
      config: config.config,
      configFiles: config.configFiles,
      environment,
      coverage,
      passWithNoTests: cli.passWithNoTests,
      bail: cli.bail,
      shard: cli.shard,
      testFiles,
      runtimeDependencyMode: "full",
      runtimeDependencies,
      typedTargetEligible: typedTargetBlockers.length === 0,
      typedTargetBlockers,
      shellFileSplitEligible: shellFileSplitBlockers.length === 0,
      shellFileSplitBlockers
    }
  }
}

/**
 * Inspects a CI step directly as a safe non-watch Vitest run.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const inspectVitestStep = (
  step: Pick<Step, "command" | "cwd" | "runner">,
  context: VitestContext
): VitestInspection => {
  const parsed = commands(step.command)
  if (parsed === undefined) return { kind: "none" }
  const active = parsed.filter((command) => !isInertLine(command))
  const [only, ...more] = active
  if (only === undefined) return { kind: "none" }
  const words = only.words.map((word) => word.text)
  const extracted = extractVitestInvocation(words, context.packageScripts)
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
      diagnostics: [diag("vitest-complex-shell", "Vitest command uses extra shell syntax, redirections or variables")]
    }
  }
  return inspectVitestWords(words, step.cwd, context, step.runner)
}

/**
 * Returns the deterministic slice of `testFiles` owned by `shard` (matching
 * Vitest's contiguous 1-based shard partitioning over sorted test files).
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const shardTestFiles = (
  testFiles: ReadonlyArray<string>,
  shard: VitestShard
): ReadonlyArray<string> => {
  const total = testFiles.length
  if (total === 0 || shard.count <= 0 || shard.index < 1 || shard.index > shard.count) return []
  const size = Math.ceil(total / shard.count)
  const start = (shard.index - 1) * size
  return testFiles.slice(start, start + size)
}

/**
 * Splits a verified, coverage-disabled Vitest step into one observed shell step
 * per test file (`inputs: undefined`, `inOrder: true`), preserving the original
 * command, flags, working directory, environment, secrets, and runner wrapper.
 * Returns `undefined` when `target.shellFileSplitEligible` is false.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const splitVitestStep = (
  step: Step,
  target: RecognizedVitest,
  wrapperManager?: Manager | undefined
): ReadonlyArray<Step> | undefined => {
  if (!target.shellFileSplitEligible) return undefined
  const parsed = commands(step.command)
  const active = parsed?.filter((command) => !isInertLine(command))
  const only = active?.length === 1 ? active[0] : undefined
  if (only === undefined || only.end === undefined) return undefined
  const hasDoubleDash = only.words.some((word) => word.text === "--")
  const prefix = target.cwd === "" ? "" : `${target.cwd}/`
  const separator = wrapperManager === "npm" && !hasDoubleDash ? " -- " : " "
  const head = step.command.slice(0, only.end)
  const tail = step.command.slice(only.end)
  return target.testFiles.map((file) => {
    const relative = prefix === "" ? file : file.slice(prefix.length)
    return {
      ...step,
      id: `${step.id}:${relative}`,
      command: `${head}${separator}${quote(relative)}${tail}`,
      ...(step.name === undefined ? {} : { name: `${step.name} (${relative})` }),
      from: step.id,
      inOrder: true
    }
  })
}

// A shard is planned for at least this many test files, so its Vitest start-up stays small beside its tests.
const shardFiles = 8
// The most shards one step becomes. Each runs Vitest once more when every shard has to run again.
const shardLimit = 16
// Beyond the final threshold in shardCountFor, additional files cannot change the plan.
const shardLimitFiles = shardLimit * Math.max(shardFiles, shardLimit)

// Vitest 1 to 3 leave these out by default and Vitest 4 runs them, so a file here is not surely one Vitest runs.
// Match whole directory segments. A config prefix excludes only the final file name.
const versionExcluded =
  /(?:^|\/)(?:(?:dist|cypress|\.(?:idea|git|cache|output|temp))\/|(?:karma|rollup|webpack|vite|vitest|jest|ava|babel|nyc|cypress|tsup|build|eslint|prettier)\.config\.[^/]*$)/

const surelyRuns = (cwd: string): (file: string) => boolean => {
  const offset = cwd === "" ? 0 : cwd.length + 1
  return (file) => !versionExcluded.test(file.slice(offset))
}

/**
 * The test files of `target` that every Vitest release from 1 on runs: the
 * discovered files, less those Vitest 1 to 3 leave out by default.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const surelyRunFiles = (target: Pick<RecognizedVitest, "cwd" | "testFiles">): ReadonlyArray<string> =>
  target.testFiles.filter(surelyRuns(target.cwd))

/**
 * How many shards a suite of `files` test files becomes: the largest power
 * of two, at most 16, that leaves at least 8 files to each shard and at
 * least as many files to each shard as there are shards. A power of two keeps
 * most files in their shard when the suite grows past a bound.
 *
 * Vitest gives shard `i` of `n` the files from `(i - 1) * ceil(files / n)`
 * on, so with `files <= n * (n - 1)` the last shard can get none, and Vitest
 * fails a run that finds no test file. `files >= n * n` rules that out.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const shardCountFor = (files: number): number => {
  let count = 1
  while (count < shardLimit && count * 2 * Math.max(shardFiles, count * 2) <= files) count *= 2
  return count
}

/**
 * How {@link shardVitestStep} writes its steps. `wrapperManager` is the
 * package manager whose script runs Vitest, when one does. `parallel` is true
 * when the suite ran its files at the same time, so its shards may too.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShardPlan {
  readonly wrapperManager: Manager | undefined
  readonly parallel: boolean
}

/**
 * Splits a recognized, coverage-disabled, unsharded Vitest step into
 * `vitest --shard=<i>/<n>` steps that run observed (`inputs: undefined`).
 * Vitest picks each shard's files when it runs, so the shards run every test
 * file the suite runs, including a file added after the split. The steps keep
 * the command, flags, working directory, environment, secrets and runner, and
 * name Vitest's results cache under `node_modules/.vite/vitest` as what they
 * share. Returns `undefined` for fewer than 16 test files, a script run by a
 * package manager that may read the flag itself, or a command with more than
 * one command.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const shardVitestStep = (
  step: Step,
  target: RecognizedVitest,
  plan: ShardPlan
): ReadonlyArray<Step> | undefined => {
  if (target.shard !== undefined || target.coverage.mode !== "disabled" || plan.wrapperManager === "nub") {
    return undefined
  }
  const runs = surelyRuns(target.cwd)
  let files = 0
  for (const file of target.testFiles) {
    if (runs(file)) files += 1
    if (files === shardLimitFiles) break
  }
  const count = shardCountFor(files)
  if (count < 2 || step.command.includes(">")) return undefined
  const active = commands(step.command)?.filter((command) => !isInertLine(command))
  const only = active?.length === 1 ? active[0] : undefined
  if (only === undefined || only.end === undefined) return undefined
  // npm reads an option after the script's name itself; pnpm, Yarn and Bun pass it on, and some pass `--` on too.
  const hasDoubleDash = only.words.some((word) => word.text === "--")
  if (hasDoubleDash && plan.wrapperManager !== "npm") return undefined
  const separator = plan.wrapperManager === "npm" && !hasDoubleDash ? " -- " : " "
  const head = step.command.slice(0, only.end)
  const tail = step.command.slice(only.end)
  const shares = [`${target.cwd === "" ? "" : `${target.cwd}/`}node_modules/.vite/vitest`]
  return Array.from({ length: count }, (_, index): Step => {
    const shard = `${index + 1}/${count}`
    return {
      ...step,
      id: `${step.id}:shard-${index + 1}-of-${count}`,
      command: `${head}${separator}--shard=${shard}${tail}`,
      ...(step.name === undefined ? {} : { name: `${step.name} (shard ${shard})` }),
      from: step.id,
      ...(plan.parallel ? { atOnce: true } : { inOrder: true }),
      shares
    }
  })
}
