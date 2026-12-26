/**
 * The detached Node entry for local benchmarks. The command opens only its
 * own private state, never writes into the checkout, and passes no shell
 * fragments, saved arguments or credentials to a worker. Only the worker
 * handles cancellation. A stale PID can never receive a signal from stop.
 *
 * @since 1.0.0
 */

import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { gitArguments } from "../replay/GitArguments.ts"
import { checkoutOf } from "./Install.ts"
import {
  boundDiagnostic,
  decodeLocalPlan,
  type LocalRunCounts,
  type LocalRunFailure,
  type LocalRunner,
  type LocalRunPlan,
  type LocalRunReport,
  type LocalRunTarget,
  redactLocalText,
  sanitizeLocalReport
} from "./LocalReport.ts"
import type { Environment } from "./Restart.ts"
import type * as SavedFlow from "./SavedFlow.vibe"
import type * as SavedProgram from "./SavedProgram.vibe"
import { type Listen, listenTo } from "./Signals.ts"

const errorLine = (text: string) => process.stderr.write(text + "\n")

/**
 * Resolve the same runtime modules for loading, fingerprinting and launching
 * the worker, both from a checkout and from the installed JavaScript.
 *
 * @since 1.0.0
 * @private
 */
export const workerLayout = (url: string) => {
  const here = fileURLToPath(url)
  const source = here.endsWith(".ts")
  return {
    here,
    file: (name: string) => new URL(name + (source ? name === "Saved" ? ".ts" : ".vibe" : ".js"), url),
    // Resolve here because the child starts in the benchmarked checkout.
    preload: () => source ? ["--import", import.meta.resolve("vibelang/register")] : []
  }
}
const layout = workerLayout(import.meta.url)
const api = async (): Promise<typeof SavedFlow> => import(layout.file("SavedFlow").href)
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message)
}

const privateDir = (path: string) => {
  const entry = lstatSync(path)
  if (!entry.isDirectory() || (entry.mode & 0o077) !== 0 || entry.uid !== process.getuid?.()) {
    refuse("Expected a private directory owned by the current user.")
  }
  return path
}
const read = (file: string, tail = false) => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      return refuse("Saved file is not private.")
    }
    if (!tail) return readFileSync(fd, "utf8")
    const bytes = Buffer.alloc(Math.min(4096, stat.size))
    readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length)
    return bytes.toString()
  } finally {
    closeSync(fd)
  }
}
const save = (file: string, value: unknown) => {
  const part = file + "." + randomUUID()
  writeFileSync(part, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true })
  renameSync(part, file)
}

const store = (root: string, env: Environment, create: boolean) => {
  const base = normalize(env["XDG_STATE_HOME"] || join(env["HOME"] || homedir(), ".local", "state"))
  if (!isAbsolute(base)) return refuse("Use an absolute state directory.")
  let above = base
  while (!existsSync(above)) above = dirname(above)
  const resolved = realpathSync(above)
  if (resolved === root || resolved.startsWith(root + sep)) return refuse("Keep saved runs outside the repository.")
  if (create) mkdirSync(base, { mode: 0o700, recursive: true })
  let at = base
  for (const name of ["smithers-ci", "runs", digest(root)]) {
    at = join(at, name)
    if (create && !existsSync(at)) mkdirSync(at, { mode: 0o700, recursive: true })
    if (existsSync(at)) {
      privateDir(at)
      if (realpathSync(at) === root) return refuse("Keep saved runs outside the repository.")
    }
  }
  return at
}

const live = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}
// The kernel releases this per-run write lock on process death. An old PID
// or delayed worker cannot claim the next generation. The file is separate
// from the journal so status and cancellation remain available throughout.
const lease = (dir: string, probe: boolean) => {
  const path = join(dir, "lease.sqlite")
  // Exclusive creation is the existence check even if another worker just arrived.
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    return refuse("Saved lease is not private.")
  }
  const db = new DatabaseSync(path)
  try {
    db.exec(probe ? "BEGIN IMMEDIATE" : "PRAGMA busy_timeout=250; BEGIN IMMEDIATE")
    return db
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === 5) return refuse("Benchmark is already running.")
    throw error
  }
}

/**
 * Platform operations that require Node file descriptor flags, a kernel
 * transaction, signal hooks, or a detached child with redirected descriptors.
 *
 * @since 1.0.0
 * @private
 */
export const nodeHost = {
  api,
  store,
  privateDir,
  read,
  save,
  live,
  digest,
  exists: existsSync,
  list: (dir: string) => readdirSync(dir),
  mkdir: (dir: string) => mkdirSync(dir, { mode: 0o700 }),
  started: (dir: string) => lstatSync(dir).birthtimeMs,
  modified: (file: string) => lstatSync(file).mtimeMs,
  checkout: (cwd: string) => realpathSync(checkoutOf(cwd)),
  id: () => randomUUID().replaceAll("-", ""),
  platform: process.platform,
  pid: process.pid,
  root: () => process.cwd(),
  revision: (cwd: string, env: Environment) =>
    execFileSync("git", gitArguments(["--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"]), {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      killSignal: "SIGKILL"
    }).trim(),
  runtime: () => [
    process.version,
    process.platform,
    process.arch,
    ...["Saved", "SavedProgram", "SavedFlow", "Cli", "../replay/Replay", "../native/Replay"].map((name) =>
      digest(readFileSync(layout.file(name), "utf8"))
    )
  ],
  refusal: (cause: unknown) => cause instanceof Refusal ? cause.message : undefined,
  acquire: (dir: string, probe = false) => {
    const lock = lease(dir, probe)
    return () => lock.close()
  },
  output: (path: string) => openSync(path, "wx", 0o600),
  close: closeSync,
  detach: async (cwd: string, env: Environment, args: ReadonlyArray<string>, out: number, err: number) => {
    const child = spawn(process.execPath, [...layout.preload(), layout.here, ...args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", out, err]
    })
    await once(child, "spawn")
    child.unref()
  },
  listen: (stop: string): Listen => (event, listener) => {
    const remove = listenTo(process)(event, listener)
    if (event !== "SIGTERM") return remove
    const poll = setInterval(() => {
      if (existsSync(stop)) listener()
    }, 150).unref()
    return () => {
      clearInterval(poll)
      remove()
    }
  }
}

/**
 * Node primitives required by the saved-run controller.
 * @category models
 * @since 1.0.0
 */
export type SavedHost = typeof nodeHost

const load = async (): Promise<typeof SavedProgram> => import(layout.file("SavedProgram").href)

const maxLocalRuns = 50
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const idPattern = /^[a-f0-9]{32}$/

const saveText = (file: string, bytes: string) => {
  const part = file + "." + randomUUID()
  writeFileSync(part, bytes, { mode: 0o600, flag: "wx", flush: true })
  renameSync(part, file)
}

// Read the checkout once. A missing Git executable or a failed status is
// neither a clean working tree nor proof that the branch has no commits.
const unknownGit = { head: null, branch: null, dirty: undefined }

const gitContext = (root: string, env: Environment) => {
  try {
    const status = execFileSync(
      "git",
      gitArguments([
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind"
      ]),
      {
        cwd: root,
        env: {
          ...env,
          GIT_DIR: join(root, ".git"),
          GIT_WORK_TREE: root,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
        killSignal: "SIGKILL"
      }
    )
    const oid = /^# branch\.oid (.+)$/m.exec(status)?.[1]
    const ref = /^# branch\.head (.+)$/m.exec(status)?.[1]
    if (!oid || !ref || (oid !== "(initial)" && !commitPattern.test(oid))) return unknownGit
    return {
      head: oid === "(initial)" ? null : oid,
      branch: ref === "(detached)" ? null : ref,
      dirty: status.split(/\r?\n/).some((line) => line !== "" && !line.startsWith("# "))
    }
  } catch {
    return unknownGit
  }
}

const countsOf = (targets: ReadonlyArray<LocalRunTarget>): LocalRunCounts => {
  let hit = 0
  let ran = 0
  let failed = 0
  let skipped = 0
  let cancelled = 0
  let restored = 0
  for (const target of targets) {
    if (target.status === "hit") hit++
    else if (target.status === "ran") ran++
    else if (target.status === "failed") failed++
    else if (target.status === "skipped") skipped++
    else cancelled++
    if (target.restored) restored++
  }
  return {
    total: targets.length,
    hit,
    ran,
    failed,
    skipped,
    ...(cancelled > 0 ? { cancelled } : {}),
    ...(restored > 0 ? { restored } : {})
  }
}

const pruneLocalRuns = (base: string, keep = maxLocalRuns) => {
  const runs: Array<{ readonly id: string; readonly startedAt: number }> = []
  for (const entry of readdirSync(base)) {
    if (!idPattern.test(entry)) continue
    try {
      const dir = privateDir(join(base, entry))
      const plan = decodeLocalPlan(read(join(dir, "plan.json")))
      if (plan !== undefined) runs.push({ id: entry, startedAt: plan.startedAt })
    } catch {
      // Never delete unreadable or non-local entries during pruning.
    }
  }
  if (runs.length <= keep) return
  runs.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))
  for (const old of runs.slice(keep)) {
    rmSync(join(base, old.id), { recursive: true, force: true })
  }
}

/**
 * Input required to persist one completed local CI run report.
 *
 * @category models
 * @since 1.0.0
 */
export interface LocalRunInput {
  readonly runner: LocalRunner
  readonly command: string
  readonly ok: boolean
  readonly startedAt: number
  readonly finishedAt: number
  readonly durationMs?: number | undefined
  readonly workspaceName?: string | undefined
  readonly head?: string | null | undefined
  readonly branch?: string | null | undefined
  readonly dirty?: boolean | undefined
  readonly targets: ReadonlyArray<LocalRunTarget>
  readonly failures?: ReadonlyArray<LocalRunFailure> | undefined
  readonly maxRuns?: number | undefined
}

/**
 * Persist a bounded, redacted local CI run report into the canonical private
 * per-checkout store read by `smithers-ci report` and the MCP server.
 *
 * Returns the generated 32-hex run ID, or `undefined` when suppressed, outside
 * a Git checkout, or when the state directory fails path/privacy checks.
 *
 * @throws {never}
 * @category persistence
 * @since 1.0.0
 */
export function saveLocalRunReport(
  cwd: string,
  env: Environment,
  input: LocalRunInput
): string | undefined {
  if (
    env["SMITHERS_CI_SUPPRESS_SAVED_REPORT"] === "1" ||
    env["SMITHERS_CI_SAVE_REPORT"] === "0" ||
    (!env["XDG_STATE_HOME"] && !env["HOME"])
  ) {
    return undefined
  }
  try {
    const root = realpathSync(checkoutOf(cwd))
    if (!existsSync(join(root, ".git"))) return undefined
    const base = store(root, env, true)
    const context = input.head === undefined
      ? gitContext(root, env)
      : input.head !== null && !commitPattern.test(input.head)
      ? unknownGit
      : { head: input.head, branch: input.branch ?? null, dirty: input.dirty }
    const id = randomUUID().replaceAll("-", "")
    const startedAt = Math.max(0, Math.round(input.startedAt))
    const finishedAt = Math.max(startedAt, Math.round(input.finishedAt))
    const durationMs = Math.max(0, Math.round(input.durationMs ?? finishedAt - startedAt))
    const workspaceName = redactLocalText(input.workspaceName ?? basename(root), env)
    const targets: Array<LocalRunTarget> = input.targets.slice(0, 500).map((target) => ({
      label: redactLocalText(target.label, env),
      status: target.status,
      durationMs: Math.max(0, Math.round(target.durationMs)),
      ...(target.restored === undefined ? {} : { restored: target.restored }),
      ...(target.key === undefined ? {} : { key: redactLocalText(target.key, env) }),
      ...(target.blockedBy === undefined ? {} : { blockedBy: redactLocalText(target.blockedBy, env) }),
      ...(target.notReused === undefined ? {} : { notReused: boundDiagnostic(target.notReused, env, 1024) }),
      ...(target.notStored === undefined ? {} : { notStored: boundDiagnostic(target.notStored, env, 1024) }),
      ...(target.exitCode === undefined ? {} : { exitCode: target.exitCode }),
      ...(target.error === undefined ? {} : { error: boundDiagnostic(target.error, env, 4096) }),
      ...(target.fix === undefined ? {} : { fix: boundDiagnostic(target.fix, env, 1024) })
    }))
    // Limit target details and failure diagnostics independently of the full run counts.
    const rawFailures = input.failures?.slice(0, 50) ?? input.targets
      .filter((target) => target.status === "failed")
      .slice(0, 50)
      .map((target): LocalRunFailure => ({
        label: target.label,
        durationMs: target.durationMs,
        ...(target.exitCode === undefined ? {} : { exitCode: target.exitCode }),
        error: target.error || `${target.label} failed`,
        ...(target.fix === undefined ? {} : { fix: target.fix })
      }))
    const failures: Array<LocalRunFailure> = rawFailures.map((failure) => ({
      label: redactLocalText(failure.label, env),
      durationMs: Math.max(0, Math.round(failure.durationMs)),
      ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
      error: boundDiagnostic(failure.error, env, 4096) || "Target failed.",
      ...(failure.fix === undefined ? {} : { fix: boundDiagnostic(failure.fix, env, 1024) })
    }))
    const plan: LocalRunPlan = {
      kind: "ci",
      schema: 1,
      head: context.head,
      branch: context.branch,
      ...(context.dirty === undefined ? {} : { dirty: context.dirty }),
      workspace: workspaceName,
      runner: input.runner,
      command: redactLocalText(input.command, env),
      startedAt
    }
    const report: LocalRunReport = sanitizeLocalReport({
      schema: 1,
      kind: "ci",
      id,
      runner: input.runner,
      command: plan.command,
      ok: input.ok,
      startedAt,
      finishedAt,
      durationMs,
      workspace: {
        name: workspaceName,
        commit: context.head,
        branch: context.branch,
        ...(context.dirty === undefined ? {} : { dirty: context.dirty })
      },
      counts: countsOf(input.targets),
      targets,
      failures
    })
    const dir = join(base, id)
    const folder = join(dir, "1")
    mkdirSync(dir, { mode: 0o700 })
    mkdirSync(folder, { mode: 0o700 })
    const reportBytes = JSON.stringify(report)
    save(join(dir, "plan.json"), plan)
    saveText(join(folder, "report.json"), reportBytes)
    save(join(folder, "done.json"), {
      state: report.ok ? "complete" : "failed",
      code: report.ok ? 0 : 1,
      at: finishedAt,
      checksum: digest(reportBytes)
    })
    pruneLocalRuns(base, input.maxRuns ?? maxLocalRuns)
    return id
  } catch {
    return undefined
  }
}

/**
 * Persist a completed foreground `smithers-ci replay` / `bench` report into the
 * canonical private store so MCP `report({ id: "list" })` immediately sees it.
 *
 * @throws {never}
 * @category persistence
 * @since 1.0.0
 */
export function saveForegroundReplayReport(
  cwd: string,
  env: Environment,
  reportBytes: string,
  report: { readonly commits: ReadonlyArray<{ readonly commit: string }>; readonly replayElapsedMs?: number },
  code: number
): string | undefined {
  // Both replay engines report oldest first. Pin the last replayed commit,
  // even if the checkout moved while the replay was running.
  const head = report.commits.at(-1)?.commit ?? ""
  const commits = report.commits.length
  if (
    env["SMITHERS_CI_SUPPRESS_SAVED_REPORT"] === "1" ||
    env["SMITHERS_CI_SAVE_REPORT"] === "0" ||
    (!env["XDG_STATE_HOME"] && !env["HOME"]) ||
    !commitPattern.test(head) ||
    !Number.isInteger(commits) || commits < 1 || commits > 100 ||
    (code !== 0 && code !== 1)
  ) {
    return undefined
  }
  try {
    const root = realpathSync(checkoutOf(cwd))
    if (!existsSync(join(root, ".git"))) return undefined
    const base = store(root, env, true)
    const id = randomUUID().replaceAll("-", "")
    const dir = join(base, id)
    const folder = join(dir, "1")
    mkdirSync(dir, { mode: 0o700 })
    mkdirSync(folder, { mode: 0o700 })
    save(join(dir, "plan.json"), {
      head,
      commits,
      plan: digest(JSON.stringify(["replay/foreground/v1", root, head, commits]))
    })
    saveText(join(folder, "report.json"), reportBytes)
    save(join(folder, "done.json"), {
      state: code === 0 ? "complete" : "mismatch",
      code,
      at: Date.now(),
      completedPairs: commits,
      elapsedMs: report.replayElapsedMs,
      checksum: digest(reportBytes)
    })
    return id
  } catch {
    return undefined
  }
}

/**
 * Start, inspect, stop or resume a local replay from its pinned plan.
 *
 * @throws {never}
 * @category running
 * @since 1.0.0
 */
export async function runSaved(argv: ReadonlyArray<string>, cwd: string, env: Environment): Promise<number> {
  return (await load()).command(nodeHost, argv, cwd, env)
}

/**
 * Start a detached benchmark only when Node executes this file directly.
 *
 * @since 1.0.0
 * @private
 */
export async function startWorker(argv: ReadonlyArray<string>, env: Environment): Promise<void> {
  if (argv[1] !== layout.here || argv[2] !== "--worker") return
  process.umask(0o077)
  try {
    process.exitCode = await (await load()).worker(nodeHost, argv.slice(3), env)
  } catch {
    errorLine("smithers-ci: saved benchmark failed.")
    process.exitCode = 4
  }
}

void startWorker(process.argv, process.env)
