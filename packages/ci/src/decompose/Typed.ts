/**
 * Unified typed-command analysis for CI steps: recognizes safe nonincremental
 * `tsc`/`vibelang` checks and non-watch `Vitest` runs (directly or through a
 * single-command `package.json` script), combines them with post-install
 * eligibility checks, and emits structured actionable diagnostics.
 *
 * @since 1.0.0
 */

import type { Inventory, Step } from "../contract/Inventory.vibe"
import { followed } from "./Plan.vibe"
import {
  checkPostInstall,
  inspectInstallStep,
  isBenignPrefixStep,
  type PostInstallCheck,
  priorStepsOf
} from "./PostInstall.ts"
import { runOf } from "./Script.vibe"
import { type Command, commands } from "./Shell.vibe"
import { extractTscInvocation, inspectTscStep, inspectTscWords, type RecognizedTsc } from "./Tsc.ts"
import type { ReadRepoFile } from "./Tsconfig.ts"
import {
  extractVitestInvocation,
  inspectVitestStep,
  inspectVitestWords,
  type RecognizedVitest,
  shardVitestStep,
  splitVitestStep
} from "./Vitest.ts"
import { join, type Manager, type Package, readObject, type Workspace } from "./Workspace.vibe"

/**
 * A recognized typed CI command (`tsc`/`vibelang` or `Vitest`).
 *
 * @category models
 * @since 1.0.0
 */
export type TypedTarget = RecognizedTsc | RecognizedVitest

/**
 * One actionable diagnostic explaining why a step was not eligible for
 * post-install splitting, typed target emission, or file-level unit splitting.
 *
 * @category models
 * @since 1.0.0
 */
export interface TypedDiagnostic {
  readonly source: "post-install" | "tsc" | "vitest"
  readonly code: string
  readonly message: string
}

/**
 * Package-script wrapper metadata when a typed command was invoked through a
 * single-command `package.json` script (such as `pnpm run typecheck` or
 * `npm test`).
 *
 * @category models
 * @since 1.0.0
 */
export interface ScriptWrapper {
  readonly manager: Manager
  readonly script: string
  /** The invocation can be recognized even when appending arguments is unsafe. */
  readonly forwardsArguments?: false
}

/**
 * Full typed and post-install analysis for one CI step.
 *
 * @category models
 * @since 1.0.0
 */
export interface TypedStepAnalysis {
  readonly jobId: string
  readonly stepId: string
  readonly command: string
  readonly cwd: string
  readonly wrapper: ScriptWrapper | undefined
  readonly postInstall: PostInstallCheck | undefined
  readonly recognized: TypedTarget | undefined
  readonly diagnostics: ReadonlyArray<TypedDiagnostic>
}

/**
 * One diagnostic entry scoped to its job and step.
 *
 * @category models
 * @since 1.0.0
 */
export interface StepDiagnostic extends TypedDiagnostic {
  readonly jobId: string
  readonly stepId: string
}

/**
 * Aggregated typed-command and post-install diagnostic report for a whole CI
 * inventory.
 *
 * @category models
 * @since 1.0.0
 */
export interface TypedReport {
  readonly steps: ReadonlyArray<TypedStepAnalysis>
  readonly recognized: ReadonlyArray<TypedStepAnalysis>
  readonly diagnostics: ReadonlyArray<StepDiagnostic>
}

/**
 * Repository facts needed by {@link inspectStep} and {@link analyzeInventory}.
 *
 * @category models
 * @since 1.0.0
 */
export interface AnalyzeContext {
  readonly files: ReadonlySet<string>
  readonly readFile: ReadRepoFile
  readonly workspace: Workspace | undefined
}

/**
 * Per-step execution context supplied to {@link inspectStep}.
 *
 * @category models
 * @since 1.0.0
 */
export interface StepContext extends AnalyzeContext {
  readonly jobId: string
  readonly prior: ReadonlyArray<Step>
  readonly relied: boolean
}

const shellSettings = /^[-+][A-Za-z]+$/
const pmSettingEnv = /^(?:npm_config_|pnpm_config_|yarn_|bun_config_)/i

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

const manifestPathOf = (cwd: string): string => cwd === "" ? "package.json" : `${cwd}/package.json`

const readScripts = (cwd: string, readFile: ReadRepoFile): Readonly<Record<string, string>> => {
  const text = readFile(manifestPathOf(cwd))
  if (typeof text !== "string") return {}
  const declared = readObject(text)?.["scripts"]
  if (typeof declared !== "object" || declared === null || Array.isArray(declared)) return {}
  return Object.fromEntries(
    Object.entries(declared).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  )
}

interface UnwrappedScript {
  readonly wrapper: ScriptWrapper
  readonly words: ReadonlyArray<string>
}

const nubRunOf = (
  words: ReadonlyArray<string>
): { readonly manager: Manager; readonly script: string; readonly rest: ReadonlyArray<string> } | undefined => {
  const [first, second, third, ...tail] = words
  if (first !== "nub" || second === undefined) return undefined
  if ((second === "run" || second === "run-script") && third !== undefined && !third.startsWith("-")) {
    return { manager: "nub", script: third, rest: tail }
  }
  return undefined
}

const scriptRunOf = (
  words: ReadonlyArray<string>
): { readonly manager: Manager; readonly script: string; readonly rest: ReadonlyArray<string> } | undefined =>
  runOf(words) ?? nubRunOf(words)

const plainWords = (step: Step): ReadonlyArray<string> | undefined => {
  if (step.command.includes(">")) return undefined
  const parsed = commands(step.command)
  if (parsed === undefined) return undefined
  const active = parsed.filter((command) => !isInertLine(command))
  if (active.length !== 1) return undefined
  const only = active[0]!
  const plain = (only.joint === "first" || only.joint === ";") &&
    !only.background &&
    !only.conditional &&
    only.assignments.length === 0 &&
    only.words.every((word) => word.literal)
  if (!plain) return undefined
  return only.words.map((word) => word.text)
}

const unwrapScript = (
  words: ReadonlyArray<string>,
  scripts: Readonly<Record<string, string>>
): UnwrappedScript | undefined => {
  const initial = scriptRunOf(words)
  if (initial === undefined || !Object.hasOwn(scripts, initial.script)) return undefined

  let forwardsArguments = true
  let currentName = initial.script
  let extra = initial.rest[0] === "--" ? initial.rest.slice(1) : initial.rest
  const seen = new Set<string>()
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(currentName)) return undefined
    seen.add(currentName)
    if (Object.hasOwn(scripts, `pre${currentName}`) || Object.hasOwn(scripts, `post${currentName}`)) {
      return undefined
    }
    const body = scripts[currentName]!
    if (body.includes(">")) return undefined
    const inner = commands(body)
    if (inner === undefined || inner.length !== 1) return undefined
    const innerCmd = inner[0]!
    // A package manager appends arguments to the end of the original script.
    if (innerCmd.end === undefined || /[^ \t]/.test(body.slice(innerCmd.end))) forwardsArguments = false
    if (
      innerCmd.background ||
      innerCmd.assignments.length > 0 ||
      innerCmd.words.some((word) => !word.literal)
    ) return undefined
    const innerWords = [...innerCmd.words.map((word) => word.text), ...extra]
    const nested = scriptRunOf(innerWords)
    if (nested !== undefined && nested.manager === initial.manager && Object.hasOwn(scripts, nested.script)) {
      // Each npm boundary consumes a separator. Other managers may
      // forward the separator itself, ending Vitest option parsing.
      if (nested.manager === "npm" ? nested.rest[0] !== "--" : nested.rest.includes("--")) {
        forwardsArguments = false
      }
      currentName = nested.script
      extra = nested.rest[0] === "--" ? nested.rest.slice(1) : nested.rest
      continue
    }
    return {
      wrapper: {
        manager: initial.manager,
        script: initial.script,
        ...(forwardsArguments && !innerWords.includes("--") ? {} : { forwardsArguments: false as const })
      },
      words: innerWords
    }
  }
  return undefined
}

const transitiveUpstream = (workspace: Workspace | undefined, cwd: string): ReadonlyArray<Package> => {
  if (workspace === undefined) return []
  const owner = workspace.packages.find((pkg) => pkg.directory === cwd)
  if (owner === undefined) return []
  const byName = new Map(workspace.packages.map((pkg) => [pkg.name, pkg]))
  const seen = new Set<string>([owner.name])
  const queue: Array<Package> = [owner]
  const upstream: Array<Package> = []
  for (const next of queue) {
    for (const depName of next.dependencies) {
      if (seen.has(depName)) continue
      seen.add(depName)
      const dep = byName.get(depName)
      if (dep !== undefined) {
        upstream.push(dep)
        queue.push(dep)
      }
    }
  }
  return upstream
}

/**
 * Inspects one CI step for post-install eligibility and safe typed `tsc` or
 * `Vitest` recognition (either direct or through a single-command
 * `package.json` script).
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const inspectStep = (step: Step, context: StepContext): TypedStepAnalysis => {
  const diagnostics: Array<TypedDiagnostic> = []
  const postInstall = context.prior.length > 0 ? checkPostInstall(step, context.prior, context.relied) : undefined
  if (postInstall !== undefined && !postInstall.eligible) {
    diagnostics.push({ source: "post-install", code: postInstall.code, message: postInstall.message })
  }
  const precededByWrites = context.prior.some(
    (earlier) => !inspectInstallStep(earlier).ok && !isBenignPrefixStep(earlier)
  )

  const normalizedCwd = normalizeCwd(step.cwd)
  const scripts = normalizedCwd === undefined ? {} : readScripts(normalizedCwd, context.readFile)
  const scriptNames = new Set(Object.keys(scripts))
  // Share the shell parse across both recognizers. Complex commands still need their rejection diagnostics.
  const direct = plainWords(step)
  const unwrapped = direct === undefined || normalizedCwd === undefined ||
      Object.keys(step.env).some((name) => pmSettingEnv.test(name))
    ? undefined
    : unwrapScript(direct, scripts)
  const words = unwrapped?.words ?? direct

  // Avoid walking the workspace for ordinary shell steps. Keep the original checks for complex commands.
  const upstream = normalizedCwd === undefined ||
      (words !== undefined && extractTscInvocation(words, scriptNames) === undefined &&
        extractVitestInvocation(words, scriptNames) === undefined)
    ? []
    : transitiveUpstream(context.workspace, normalizedCwd)
  const tscContext = {
    readFile: context.readFile,
    upstreamPackages: upstream,
    precededByWrites,
    packageScripts: scriptNames
  }
  const vitestContext = {
    files: context.files,
    readFile: context.readFile,
    runtimeDependencies: upstream.map((pkg) => pkg.name),
    precededByWrites,
    followed: context.relied,
    packageScripts: scriptNames
  }

  const tsc = words === undefined
    ? inspectTscStep(step, tscContext)
    : inspectTscWords(words, step.cwd, tscContext, step.runner)
  if (tsc.kind === "recognized") {
    for (const item of tsc.target.blockingDiagnostics) {
      diagnostics.push({ source: "tsc", code: item.code, message: item.message })
    }
    if (!tsc.target.declarationBoundary.eligible) {
      for (const reason of tsc.target.declarationBoundary.reasons) {
        diagnostics.push({ source: "tsc", code: reason.code, message: reason.message })
      }
    }
    return {
      jobId: context.jobId,
      stepId: step.id,
      command: step.command,
      cwd: step.cwd,
      wrapper: unwrapped?.wrapper,
      postInstall,
      recognized: tsc.target,
      diagnostics
    }
  }
  if (tsc.kind === "rejected") {
    for (const item of tsc.diagnostics) {
      diagnostics.push({ source: "tsc", code: item.code, message: item.message })
    }
    return {
      jobId: context.jobId,
      stepId: step.id,
      command: step.command,
      cwd: step.cwd,
      wrapper: unwrapped?.wrapper,
      postInstall,
      recognized: undefined,
      diagnostics
    }
  }

  const vitest = words === undefined
    ? inspectVitestStep(step, vitestContext)
    : inspectVitestWords(words, step.cwd, vitestContext, step.runner)
  if (vitest.kind === "recognized") {
    for (const item of vitest.target.typedTargetBlockers) {
      diagnostics.push({ source: "vitest", code: item.code, message: item.message })
    }
    for (const item of vitest.target.shellFileSplitBlockers) {
      if (!diagnostics.some((existing) => existing.source === "vitest" && existing.code === item.code)) {
        diagnostics.push({ source: "vitest", code: item.code, message: item.message })
      }
    }
    return {
      jobId: context.jobId,
      stepId: step.id,
      command: step.command,
      cwd: step.cwd,
      wrapper: unwrapped?.wrapper,
      postInstall,
      recognized: vitest.target,
      diagnostics
    }
  }
  if (vitest.kind === "rejected") {
    for (const item of vitest.diagnostics) {
      diagnostics.push({ source: "vitest", code: item.code, message: item.message })
    }
    return {
      jobId: context.jobId,
      stepId: step.id,
      command: step.command,
      cwd: step.cwd,
      wrapper: unwrapped?.wrapper,
      postInstall,
      recognized: undefined,
      diagnostics
    }
  }

  return {
    jobId: context.jobId,
    stepId: step.id,
    command: step.command,
    cwd: step.cwd,
    wrapper: undefined,
    postInstall,
    recognized: undefined,
    diagnostics
  }
}

/**
 * Analyzes every step of every job in `inventory` and returns a structured
 * {@link TypedReport} of recognized typed targets and actionable diagnostics.
 *
 * @category recognizing
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeInventory = (inventory: Pick<Inventory, "jobs">, context: AnalyzeContext): TypedReport => {
  const relied = followed(inventory.jobs)
  const priors = priorStepsOf(inventory.jobs)
  const steps: Array<TypedStepAnalysis> = []
  for (const job of inventory.jobs) {
    for (const step of job.steps) {
      steps.push(
        inspectStep(step, {
          ...context,
          jobId: job.id,
          prior: priors.get(step)!,
          relied: relied.has(step)
        })
      )
    }
  }
  const recognized = steps.filter((entry) => entry.recognized !== undefined)
  const diagnostics = steps.flatMap((entry) =>
    entry.diagnostics.map((item): StepDiagnostic => ({ ...item, jobId: entry.jobId, stepId: entry.stepId }))
  )
  return { steps, recognized, diagnostics }
}

/**
 * Applies explicit opt-in observed file-level splitting to a step whose
 * {@link TypedStepAnalysis} recognized an eligible coverage-disabled Vitest
 * invocation. Returns `undefined` when ineligible.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const splitOptInVitestStep = (
  step: Step,
  analysis: TypedStepAnalysis
): ReadonlyArray<Step> | undefined =>
  analysis.recognized?.kind === "vitest" && analysis.wrapper?.forwardsArguments !== false
    ? splitVitestStep(step, analysis.recognized, analysis.wrapper?.manager)
    : undefined

/**
 * What {@link splitDefaultVitestStep} reads beside a step's analysis: the
 * repository's files, the steps before it in its working tree, and whether a
 * later step relies on it (a trailing cache save does not).
 *
 * @category models
 * @since 1.0.0
 */
export interface ShardContext {
  readonly readFile: ReadRepoFile
  readonly prior: ReadonlyArray<Step>
  readonly relied: boolean
}

// A generated cache save is already excluded by context.relied. Never infer from a
// script name (including "build" or "lint") that it leaves the configuration intact.
const shardWaived = new Set(["vitest-step-followed", "vitest-preceded-by-writes", "vitest-too-few-files"])

/**
 * Only non-mutating setup and installs without lifecycle scripts allow automatic sharding.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const leavesShardsDecided = (step: Step): boolean =>
  inspectInstallStep(step, true).ok || (isBenignPrefixStep(step) && !step.command.includes("SMITHERS_CI_CACHE_STORE"))

// The package can explicitly confirm that its install hooks leave test discovery and configuration intact.
// Other writes are still a blocker. A child package never inherits the parent's choice.
const shardSetting = (cwd: string, readFile: ReadRepoFile): unknown => {
  const text = readFile(manifestPathOf(cwd))
  const options = typeof text === "string" ? readObject(text)?.["smithersCi"] : undefined
  return typeof options === "object" && options !== null && Object.hasOwn(options, "vitestShards")
    ? (options as Record<string, unknown>)["vitestShards"]
    : undefined
}

const vitestSpecIn = (manifest: string, readFile: ReadRepoFile): string | undefined => {
  const text = readFile(manifest)
  const parsed = typeof text === "string" ? readObject(text) : undefined
  for (const field of ["devDependencies", "dependencies"]) {
    const declared = parsed?.[field]
    if (typeof declared === "object" && declared !== null && !Array.isArray(declared)) {
      const spec = (declared as Record<string, unknown>)["vitest"]
      if (typeof spec === "string") return spec
    }
  }
  return undefined
}

// One release or caret, tilde or `>=` range: `^2.1.0`, `~3.0`, `>=1`, `4.0.0-beta.1`, `npm:vitest@^3`.
const simpleRange = /^(?:npm:vitest@)?(?:\^|~|>=\s*)?v?(\d+)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?$/

/**
 * True when the package that runs Vitest in `cwd`, or else the root package,
 * declares a Vitest release of 1 or later, which all have `--shard`. A
 * catalog, workspace or compound range is not read, and returns false.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const declaresShardableVitest = (cwd: string, readFile: ReadRepoFile): boolean => {
  const spec = vitestSpecIn(manifestPathOf(cwd), readFile) ??
    (cwd === "" ? undefined : vitestSpecIn("package.json", readFile))
  const match = spec === undefined ? null : simpleRange.exec(spec.trim())
  return match !== null && Number(match[1]) >= 1
}

/**
 * The default split of a Vitest step: `vitest --shard=<i>/<n>` steps that run
 * observed, from {@link shardVitestStep}, or `undefined` when the step stays
 * whole. It stays whole when a later step relies on it, an earlier step can
 * change the test script or Vitest's configuration
 * ({@link leavesShardsDecided}), the package does not declare Vitest 1 or
 * later, or any per-file blocker but order, earlier checks and file count
 * holds: coverage, a time limit, a sharded run or job state. The shards run
 * at the same time unless the suite ran one file at a time (a Vitest option
 * the analysis does not model, or a `VITEST_*` variable).
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const splitDefaultVitestStep = (
  step: Step,
  analysis: TypedStepAnalysis,
  context: ShardContext
): ReadonlyArray<Step> | undefined => {
  const target = analysis.recognized
  if (target?.kind !== "vitest" || context.relied || target.bail !== undefined) return undefined
  if (analysis.wrapper?.forwardsArguments === false) return undefined
  if (target.shellFileSplitBlockers.some((item) => !shardWaived.has(item.code))) return undefined
  if (!declaresShardableVitest(target.cwd, context.readFile)) return undefined
  const setting = shardSetting(target.cwd, context.readFile)
  if (setting !== undefined && setting !== true) return undefined
  const safePrior = (earlier: Step) =>
    leavesShardsDecided(earlier) || (setting === true && inspectInstallStep(earlier).ok)
  if (!context.prior.every(safePrior)) return undefined
  const parallel = !target.typedTargetBlockers.some((item) => item.code === "vitest-cli-option-unmodeled") &&
    !Object.keys(step.env).some((name) => /^VITEST_/i.test(name))
  return shardVitestStep(step, target, { wrapperManager: analysis.wrapper?.manager, parallel })
}
