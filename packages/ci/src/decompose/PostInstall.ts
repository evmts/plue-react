/**
 * Verifies when a CI step that follows earlier steps in its working tree may
 * still be split into per-package observed steps.
 *
 * A step after an arbitrary command may read files that earlier command wrote,
 * so static declared inputs are unsafe. When every earlier step in the same
 * working tree is a verified root package-manager install (`pnpm install`,
 * `npm ci`, `npm install`, `bun install`, `yarn install`), splitting the
 * following multi-package command without declared `inputs` (using observed
 * reads instead, in order) still records every read of `node_modules` and any
 * generated files produced by `postinstall` or `prepare` scripts.
 *
 * @since 1.0.0
 */

import { type Job, type Step, treeOrder } from "../contract/Inventory.vibe"
import { type Command, commands } from "./Shell.vibe"
import { join, type Manager } from "./Workspace.vibe"

/**
 * Why a step does not qualify as a verified root package-manager install.
 *
 * @category models
 * @since 1.0.0
 */
export type InstallFailureReason =
  | "cwd-not-root"
  | "shell-redirection"
  | "shell-syntax"
  | "unsupported-command"
  | "unknown-flag"
  | "positional-argument"
  | "no-install-command"

/**
 * Result of checking whether one step is a pure root package-manager install.
 *
 * @category models
 * @since 1.0.0
 */
export type InstallCheck =
  | { readonly ok: true; readonly managers: ReadonlyArray<Manager> }
  | { readonly ok: false; readonly reason: InstallFailureReason; readonly detail: string }

/**
 * Actionable reason why a step was not eligible for post-install observed
 * package splitting.
 *
 * @category models
 * @since 1.0.0
 */
export type PostInstallCode =
  | "not-preceded"
  | "followed-by-later-step"
  | "step-has-time-limit"
  | "runner-starts-job-state"
  | "step-redirects-output"
  | "preceded-by-non-install"

/**
 * Eligibility verdict for splitting a step that follows earlier steps in its
 * working tree into observed per-package steps.
 *
 * @category models
 * @since 1.0.0
 */
export type PostInstallCheck =
  | { readonly eligible: true; readonly installers: ReadonlyArray<string> }
  | {
    readonly eligible: false
    readonly code: PostInstallCode
    readonly message: string
    readonly blockingStep?: string
  }

interface FlagSpec {
  readonly flags: ReadonlySet<string>
  readonly valued: ReadonlySet<string>
}

const installFlags: Readonly<Record<Manager, FlagSpec>> = {
  pnpm: {
    flags: new Set([
      "--frozen-lockfile",
      "--no-frozen-lockfile",
      "--offline",
      "--prefer-offline",
      "--ignore-scripts",
      "--prod",
      "--dev",
      "--no-optional",
      "--strict-peer-dependencies",
      "--no-strict-peer-dependencies",
      "--shamefully-hoist",
      "--silent",
      "-s",
      "--color",
      "--no-color"
    ]),
    valued: new Set(["--store-dir", "--reporter", "--loglevel", "--child-concurrency", "--network-concurrency"])
  },
  npm: {
    flags: new Set([
      "--ignore-scripts",
      "--no-audit",
      "--audit",
      "--no-fund",
      "--fund",
      "--prefer-offline",
      "--offline",
      "--legacy-peer-deps",
      "--silent",
      "-s",
      "--no-progress",
      "--foreground-scripts"
    ]),
    valued: new Set(["--omit", "--include", "--loglevel", "--cache"])
  },
  bun: {
    flags: new Set([
      "--frozen-lockfile",
      "--no-save",
      "--production",
      "--ignore-scripts",
      "--silent",
      "--verbose",
      "--no-progress",
      "--yarn",
      "--no-cache"
    ]),
    valued: new Set(["--backend", "--linker", "--registry", "--cache-dir"])
  },
  yarn: {
    flags: new Set([
      "--frozen-lockfile",
      "--immutable",
      "--immutable-cache",
      "--check-cache",
      "--offline",
      "--prefer-offline",
      "--ignore-scripts",
      "--non-interactive",
      "--silent",
      "--inline-builds"
    ]),
    valued: new Set(["--mode", "--cache-folder"])
  },
  nub: {
    flags: new Set([
      "--frozen-lockfile",
      "--offline",
      "--prefer-offline",
      "--ignore-scripts",
      "--prod",
      "--dev",
      "--silent",
      "-s",
      "--color",
      "--no-color"
    ]),
    valued: new Set(["--store-dir", "--registry", "--cache-dir"])
  }
}

const shellSettings = /^[-+][A-Za-z]+$/
const exportName = /^[A-Za-z_][A-Za-z0-9_]*(?:=|$)/
const corepackManagers = new Set(["pnpm", "yarn"])
const versionFlags = new Set(["-v", "--version"])
const readOnlyVersionTools = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "nub",
  "corepack",
  "vp",
  "nx",
  "tsc",
  "git"
])
const readOnlyNoArgCommands = new Set(["pwd", "uname", "env", "printenv", "whoami", "id", "hostname", "date"])
const readOnlyInspectCommands = new Set(["ls", "cat", "head", "tail", "which"])
const readOnlyGitSubcommands = new Set(["status", "rev-parse", "log", "diff", "show", "branch", "describe"])
const cacheStorePrefix = "__store=$SMITHERS_CI_CACHE_STORE"
const lockfileFlags: Readonly<Record<Manager, ReadonlySet<string>>> = {
  pnpm: new Set(["--frozen-lockfile", "--offline"]),
  npm: new Set([]),
  bun: new Set(["--frozen-lockfile"]),
  yarn: new Set(["--frozen-lockfile", "--immutable", "--immutable-cache"]),
  nub: new Set(["--frozen-lockfile", "--offline"])
}
const managerLockfiles: Readonly<Record<Manager, ReadonlyArray<string>>> = {
  pnpm: ["pnpm-lock.yaml"],
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  bun: ["bun.lock", "bun.lockb"],
  yarn: ["yarn.lock"],
  nub: ["nub.lock", "pnpm-lock.yaml", "package-lock.json", "bun.lock"]
}
// Matches benign GitHub Actions output/env export lines such as
// `echo "pnpm_cache_dir=$(pnpm store path)" >> $GITHUB_OUTPUT` or
// `echo "TURBO_CACHE_DIR=${{ github.workspace }}/.turbo/cache" >> "$GITHUB_ENV"`.
const safeGithubFileAppend =
  /^(?:echo|printf)\s+["']?[A-Za-z_][A-Za-z0-9_]*=(?:[^`;&|<>()$]|\$\{\{[^}]+\}\}|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\((?:pnpm|npm|yarn|bun|nub)\s+(?:store\s+path(?:\s+--silent)?|config\s+get\s+[A-Za-z0-9_-]+)\))*["']?\s*>>\s*"?\$\{?GITHUB_(?:OUTPUT|ENV)\}?"?$/

const readOnlyTaskCore = new Set([
  "test",
  "tests",
  "lint",
  "typecheck",
  "type-check",
  "types",
  "check",
  "checks",
  "verify",
  "tsc",
  "eslint",
  "biome",
  "oxlint",
  "vitest",
  "jest",
  "mocha",
  "unit",
  "spec",
  "specs",
  "validate",
  "audit",
  "knip",
  "spell",
  "cspell",
  "size"
])
const mutatingTaskSegment =
  /(?:^|[:_-])(?:fix|write|build|compile|clean|gen|generate|codegen|publish|release|deploy|install|update|upgrade|sync|migrate|seed|bench|e2e|pack|bundle|dev|start|serve|watch)(?:$|[:_-])/
const readOnlyFormatCheck = /^(?:(?:format|fmt)[:_-]check|check[:_-](?:format|fmt))$/

const isRootCwd = (cwd: string): boolean =>
  !cwd.includes("${{") && !cwd.startsWith("/") && !cwd.startsWith("~") && join("", cwd) === ""

const isPlainCommand = (command: Command): boolean =>
  (command.joint === "first" || command.joint === ";" || command.joint === "&&") &&
  !command.piped &&
  !command.background &&
  !command.conditional &&
  command.words.every((word) => word.literal) &&
  command.assignments.every(([, value]) => value.literal)

const isInertSetup = (words: ReadonlyArray<string>): boolean => {
  const [head, ...rest] = words
  switch (head) {
    case undefined:
    case ":":
    case "true":
    case "echo":
    case "printf":
      return true
    case "set":
      return rest.every((word, index) => shellSettings.test(word) || /^[-+][A-Za-z]*o$/.test(rest[index - 1] ?? ""))
    case "export":
      return rest.every((word) => exportName.test(word))
    case "corepack":
      return rest[0] === "enable" && rest.slice(1).every((word) => corepackManagers.has(word))
    default:
      return false
  }
}

const isReadOnlyPrefixCommand = (words: ReadonlyArray<string>): boolean => {
  const [head, second, third] = words
  if (head === undefined || isInertSetup(words)) return true
  if (readOnlyNoArgCommands.has(head)) return true
  if (second !== undefined && words.length === 2 && readOnlyVersionTools.has(head) && versionFlags.has(second)) {
    return true
  }
  if (head === "command" && second === "-v" && words.length >= 3) return true
  if (readOnlyInspectCommands.has(head)) return true
  if (head === "pnpm" && second === "store" && third === "path" && words.length === 3) return true
  if (head === "pnpm" && second === "config" && third === "get" && words.length === 4) return true
  if (head === "git" && second !== undefined && readOnlyGitSubcommands.has(second)) return true
  if (head === "git" && second === "config" && third === "--global" && words.length === 5) return true
  return false
}

/**
 * True when a task name represents an independent read-only verification step
 * (`test`, `lint`, `typecheck`, `check`, `format:check`, etc.) whose
 * per-package post-install splits can safely fan out in parallel rather than
 * chaining serially with `inOrder: true`.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const isReadOnlyTask = (task: string): boolean => {
  const hash = task.indexOf("#")
  const name = (hash < 0 ? task : task.slice(hash + 1)).toLowerCase()
  if (name === "" || mutatingTaskSegment.test(name)) return false
  if (readOnlyTaskCore.has(name) || readOnlyFormatCheck.test(name)) return true
  const segments = name.split(/[:_-]+/).filter(Boolean)
  return segments.length > 1 && segments.some((segment) => readOnlyTaskCore.has(segment))
}

/**
 * True when a step is a generated `actions/cache` / `actions/setup-*` post
 * cache-save step (`Cache.vibe` `saveScript`), which only archives caches at
 * the end of a job and does not rely on workspace outputs of preceding tests.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const isCacheSaveStep = (step: Pick<Step, "command">): boolean =>
  step.command.includes(cacheStorePrefix) && step.command.includes("Cache saved with key:")

/**
 * True when a preceding step is a benign read-only / setup prefix that cannot
 * mutate workspace manifests or source code: `corepack enable`, `actions/cache`
 * restore steps, benign `$GITHUB_OUTPUT` / `$GITHUB_ENV` exports, or pure
 * read-only environment/version/inspection commands.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const isBenignPrefixStep = (step: Pick<Step, "command" | "cwd" | "env" | "runner">): boolean => {
  // actions/cache, actions/cache/restore, and actions/setup-* cache restore steps generated by Cache.vibe
  if (
    step.command.includes(cacheStorePrefix) &&
    !step.command.includes("Cache saved with key:") &&
    (step.command.includes("Cache restored from key:") ||
      Object.hasOwn(step.env, "SMITHERS_CI_CACHE_PATH") ||
      Object.hasOwn(step.env, "SMITHERS_CI_CACHE_KEY"))
  ) {
    return true
  }
  if (!isRootCwd(step.cwd)) return false
  if (step.command.includes(">")) {
    const lines = step.command.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
      line !== "" && !line.startsWith("#")
    )
    if (lines.length === 0) return false
    return lines.every((line) => {
      if (safeGithubFileAppend.test(line)) return true
      if (line.includes(">")) return false
      const parsed = commands(line)
      return parsed !== undefined && parsed.length > 0 &&
        parsed.every((command) => isPlainCommand(command) && isReadOnlyPrefixCommand(command.words.map((w) => w.text)))
    })
  }
  const parsed = commands(step.command)
  if (parsed === undefined || parsed.length === 0 || parsed.some((command) => !isPlainCommand(command))) return false
  return parsed.every((command) => isReadOnlyPrefixCommand(command.words.map((word) => word.text)))
}

type FlagCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "unknown-flag" | "positional-argument"; readonly detail: string }

const parseInstallFlags = (manager: Manager, args: ReadonlyArray<string>): FlagCheck => {
  const spec = installFlags[manager]
  for (let index = 0; index < args.length;) {
    const word = args[index]!
    if (!word.startsWith("-")) {
      return { ok: false, reason: "positional-argument", detail: word }
    }
    if (spec.flags.has(word)) {
      index += 1
      continue
    }
    const equals = word.indexOf("=")
    if (word.startsWith("--") && equals > 0 && spec.valued.has(word.slice(0, equals))) {
      index += 1
      continue
    }
    if (spec.valued.has(word) && args[index + 1] !== undefined) {
      index += 2
      continue
    }
    return { ok: false, reason: "unknown-flag", detail: word }
  }
  return { ok: true }
}

const matchInstallCommand = (
  words: ReadonlyArray<string>
):
  | { readonly manager: Manager; readonly subcommand: string | undefined; readonly args: ReadonlyArray<string> }
  | undefined =>
{
  const [head, second] = words
  if (head === "pnpm" && (second === "install" || second === "i" || second === "fetch")) {
    return { manager: "pnpm", subcommand: second, args: words.slice(2) }
  }
  if (head === "npm" && (second === "ci" || second === "install" || second === "i")) {
    return { manager: "npm", subcommand: second, args: words.slice(2) }
  }
  if (head === "bun" && (second === "install" || second === "i")) {
    return { manager: "bun", subcommand: second, args: words.slice(2) }
  }
  if (head === "yarn") {
    if (second === undefined || second.startsWith("-")) {
      return { manager: "yarn", subcommand: undefined, args: words.slice(1) }
    }
    if (second === "install") return { manager: "yarn", subcommand: "install", args: words.slice(2) }
  }
  if (head === "nub" && (second === "install" || second === "i")) {
    return { manager: "nub", subcommand: second, args: words.slice(2) }
  }
  return undefined
}

const isCommandLockfileVerified = (
  matched: { readonly manager: Manager; readonly subcommand: string | undefined; readonly args: ReadonlyArray<string> }
): boolean => {
  if (matched.manager === "npm" && matched.subcommand === "ci") return true
  if (matched.manager === "pnpm" && matched.subcommand === "fetch") return true
  const verified = lockfileFlags[matched.manager]
  return matched.args.some((arg) => verified.has(arg))
}

/**
 * True when a step is a verified root package-manager install whose every
 * install invocation is lockfile-verified (`pnpm install --frozen-lockfile`,
 * `pnpm fetch`, `npm ci`, `bun install --frozen-lockfile`, `yarn --immutable` /
 * `--frozen-lockfile`) or explicitly disables lifecycle scripts
 * (`--ignore-scripts`).
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const isLockfileVerifiedInstall = (step: Pick<Step, "command" | "cwd">): boolean => {
  if (!isRootCwd(step.cwd) || step.command.includes(">")) return false
  const parsed = commands(step.command)
  if (parsed === undefined || parsed.some((command) => !isPlainCommand(command))) return false
  let foundInstall = false
  for (const command of parsed) {
    const words = command.words.map((word) => word.text)
    if (isInertSetup(words)) continue
    const matched = matchInstallCommand(words)
    if (matched === undefined) return false
    if (!parseInstallFlags(matched.manager, matched.args).ok) return false
    if (!matched.args.includes("--ignore-scripts") && !isCommandLockfileVerified(matched)) return false
    foundInstall = true
  }
  return foundInstall
}

/**
 * True when a pure root install step has a matching root lockfile in `files`
 * (and does not explicitly pass `--no-frozen-lockfile`), allowing observed
 * post-install decomposition even when the CI workflow omitted
 * `--frozen-lockfile` (for example, `pnpm install` under `CI=true`).
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const hasMatchingLockfile = (
  step: Pick<Step, "command" | "cwd">,
  files: ReadonlySet<string>
): boolean => {
  const checked = inspectInstallStep(step)
  if (!checked.ok) return false
  if (/(?:^|\s)--no-frozen-lockfile(?:\s|$)/.test(step.command)) return false
  return checked.managers.every((manager) => managerLockfiles[manager].some((lockfile) => files.has(lockfile)))
}

/**
 * True when a preceding step is safe for automatic post-install workspace
 * splitting without requiring `options.postInstall: true`: either a benign
 * prefix (`corepack enable`, `actions/cache`, read-only inspection), a
 * lockfile-verified / `--ignore-scripts` package-manager install, or (when
 * repository `files` are supplied) a pure root install whose package manager
 * has a committed root lockfile.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const isSafeAutoPostInstallPrior = (
  step: Pick<Step, "command" | "cwd" | "env" | "runner">,
  files?: ReadonlySet<string>
): boolean =>
  isBenignPrefixStep(step) ||
  isLockfileVerifiedInstall(step) ||
  (files !== undefined && hasMatchingLockfile(step, files))

/**
 * Checks whether a single step is a pure root-level package-manager dependency
 * installation step (`pnpm install`, `npm ci`, `npm install`, `bun install`,
 * `yarn install`) with allowlisted flags and no redirections or extra work.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const inspectInstallStep = (step: Pick<Step, "command" | "cwd">, requireNoScripts = false): InstallCheck => {
  if (!isRootCwd(step.cwd)) {
    return { ok: false, reason: "cwd-not-root", detail: step.cwd }
  }
  if (step.command.includes(">")) {
    return { ok: false, reason: "shell-redirection", detail: "redirects output" }
  }
  const parsed = commands(step.command)
  if (parsed === undefined || parsed.some((command) => !isPlainCommand(command))) {
    return { ok: false, reason: "shell-syntax", detail: "contains unsupported shell syntax or dynamic expansion" }
  }
  const managers: Array<Manager> = []
  for (const command of parsed) {
    const words = command.words.map((word) => word.text)
    if (isInertSetup(words)) continue
    const matched = matchInstallCommand(words)
    if (matched === undefined) {
      return { ok: false, reason: "unsupported-command", detail: words.join(" ") }
    }
    const flags = parseInstallFlags(matched.manager, matched.args)
    if (!flags.ok) return flags
    if (requireNoScripts && !matched.args.includes("--ignore-scripts")) {
      return { ok: false, reason: "unsupported-command", detail: "install hooks can change workspace membership" }
    }
    if (!managers.includes(matched.manager)) managers.push(matched.manager)
  }
  if (managers.length === 0) {
    return { ok: false, reason: "no-install-command", detail: "runs no package-manager install command" }
  }
  return { ok: true, managers }
}

/**
 * Returns, for each step in `jobs`, the ordered steps that run before it in
 * the same working tree. GitHub Actions jobs start on separate machines, so
 * each step is preceded only by earlier steps of its own job. Jobs of other
 * sources share a working tree in `treeOrder` and through `needs`.
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const priorStepsOf = (jobs: ReadonlyArray<Job>): ReadonlyMap<Step, ReadonlyArray<Step>> => {
  const byId = new Map(jobs.map((job) => [job.id, job]))
  const earlierJobs = new Map<string, Array<Job>>()
  for (const order of treeOrder(jobs).values()) {
    const seen: Array<Job> = []
    for (const id of order) {
      earlierJobs.set(id, [...seen])
      // treeOrder emits only IDs from these jobs. It skips unresolved needs.
      const job = byId.get(id)!
      seen.push(job)
    }
  }
  const result = new Map<Step, ReadonlyArray<Step>>()
  for (const job of jobs) {
    if (job.steps.length === 0) continue
    const beforeJobs: Array<Job> = []
    const added = new Set<string>()
    if (job.source !== "github-actions") {
      for (const prior of earlierJobs.get(job.id)!) {
        added.add(prior.id)
        beforeJobs.push(prior)
      }
      for (const need of job.needs) {
        const needed = byId.get(need)
        if (needed !== undefined && !added.has(needed.id)) {
          added.add(needed.id)
          beforeJobs.push(needed)
        }
      }
    }
    const prefix = beforeJobs.flatMap((prior) => prior.steps)
    for (let index = 0; index < job.steps.length; index += 1) {
      const step = job.steps[index]!
      result.set(step, [...prefix, ...job.steps.slice(0, index)])
    }
  }
  return result
}

const startsJobState = (runner: string): boolean => /mkdir -p -- "\$__state"/.test(runner)

/**
 * Evaluates whether a preceded step is safe to split into observed per-package
 * steps (`inputs: undefined`, `inOrder: true`), or returns a specific
 * actionable diagnostic explaining why it must stay whole.
 *
 * @category checking
 * @since 1.0.0
 * @throws {never}
 */
export const checkPostInstall = (
  step: Pick<Step, "id" | "command" | "runner">,
  prior: ReadonlyArray<Step>,
  relied: boolean
): PostInstallCheck => {
  if (prior.length === 0) {
    return { eligible: false, code: "not-preceded", message: "step has no preceding steps in its working tree" }
  }
  if (relied) {
    return {
      eligible: false,
      code: "followed-by-later-step",
      message: "a later step in the same working tree relies on this step's outputs"
    }
  }
  if (/^__limit=/m.test(step.runner ?? "")) {
    return {
      eligible: false,
      code: "step-has-time-limit",
      message: "step has a timeout-minutes limit that applies to the whole step"
    }
  }
  if (step.runner !== undefined && startsJobState(step.runner)) {
    return {
      eligible: false,
      code: "runner-starts-job-state",
      message: "step initializes shared runner state for the job"
    }
  }
  if (step.command.includes(">")) {
    return {
      eligible: false,
      code: "step-redirects-output",
      message: "step redirects output, which split parts would overwrite"
    }
  }
  const installers: Array<string> = []
  for (const earlier of prior) {
    const checked = inspectInstallStep(earlier)
    if (checked.ok) {
      installers.push(earlier.id)
      continue
    }
    if (isBenignPrefixStep(earlier)) continue
    return {
      eligible: false,
      code: "preceded-by-non-install",
      blockingStep: earlier.id,
      message: `preceding step ${earlier.id} is not a verified install (${checked.reason}: ${checked.detail})`
    }
  }
  return { eligible: true, installers }
}
