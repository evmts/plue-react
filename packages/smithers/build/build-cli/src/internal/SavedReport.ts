/**
 * Persists a bounded, redacted local CI run report into the canonical private
 * per-checkout state store (`$XDG_STATE_HOME/smithers-ci/runs/<checkout-hash>/<id>/`)
 * so `smithers-ci report` and the read-only MCP server immediately see local
 * `smthrs` runs.
 *
 * @since 1.0.0
 */

import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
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
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path"
import type * as Executor from "../Executor.ts"
import * as OutputStream from "../OutputStream.ts"

const maxLocalRuns = 50
const maxTargets = 500
const maxFailures = 50
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const idPattern = /^[a-f0-9]{32}$/

const digest = (text: string): string => createHash("sha256").update(text).digest("hex")

const checkoutOf = (directory: string): string | undefined => {
  let at: string
  try {
    at = realpathSync(directory)
  } catch {
    return undefined
  }
  while (!existsSync(join(at, ".git"))) {
    const above = dirname(at)
    if (above === at) return undefined
    at = above
  }
  return at
}

const privateDir = (path: string): string | undefined => {
  const entry = lstatSync(path)
  if (!entry.isDirectory() || (entry.mode & 0o077) !== 0 || entry.uid !== process.getuid?.()) {
    return undefined
  }
  return path
}

const readPrivateFile = (file: string): string | undefined => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      return undefined
    }
    return readFileSync(fd, "utf8")
  } finally {
    closeSync(fd)
  }
}

const storeDir = (
  root: string,
  env: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const xdg = env["XDG_STATE_HOME"]
  const home = env["HOME"]
  if (!xdg && !home) return undefined
  const base = normalize(xdg || join(home!, ".local", "state"))
  if (!isAbsolute(base)) return undefined
  let above = base
  while (!existsSync(above)) above = dirname(above)
  const resolved = realpathSync(above)
  if (resolved === root || resolved.startsWith(root + sep)) return undefined
  mkdirSync(base, { mode: 0o700, recursive: true })
  let at = base
  for (const name of ["smithers-ci", "runs", digest(root)]) {
    at = join(at, name)
    if (!existsSync(at)) mkdirSync(at, { mode: 0o700, recursive: true })
    if (privateDir(at) === undefined) return undefined
    if (realpathSync(at) === root) return undefined
  }
  return at
}

const saveAtomic = (file: string, bytes: string): void => {
  const part = `${file}.${randomUUID()}`
  writeFileSync(part, bytes, { mode: 0o600, flag: "wx", flush: true })
  renameSync(part, file)
}

const gitLine = (
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>
): string | undefined => {
  try {
    return execFileSync("git", ["--no-pager", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000
    }).trim()
  } catch {
    return undefined
  }
}

const boundText = (redact: (text: string) => string, text: string, limit: number): string => {
  const clean = redact(text).trim()
  if (clean.length <= limit) return clean
  const tail = clean.slice(-limit)
  const lineBreak = tail.indexOf("\n")
  return lineBreak === -1 ? tail : tail.slice(lineBreak + 1).trimStart()
}

const pruneLocalRuns = (base: string, keep = maxLocalRuns): void => {
  const runs: Array<{ readonly id: string; readonly startedAt: number }> = []
  for (const entry of readdirSync(base)) {
    if (!idPattern.test(entry)) continue
    try {
      const dir = privateDir(join(base, entry))
      if (dir === undefined) continue
      const raw = readPrivateFile(join(dir, "plan.json"))
      if (raw === undefined) continue
      const parsed: unknown = JSON.parse(raw)
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        (parsed as { readonly kind?: unknown }).kind === "ci" &&
        typeof (parsed as { readonly startedAt?: unknown }).startedAt === "number"
      ) {
        runs.push({ id: entry, startedAt: (parsed as { readonly startedAt: number }).startedAt })
      }
    } catch {
      // Never touch unreadable or non-local entries during pruning.
    }
  }
  if (runs.length <= keep) return
  runs.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))
  for (const old of runs.slice(keep)) {
    rmSync(join(base, old.id), { recursive: true, force: true })
  }
}

/**
 * Persist a completed `build-cli` execution summary into the private saved-runs
 * store. Fails closed and never throws or alters command exit codes.
 *
 * @category persistence
 * @since 1.0.0
 */
export const saveExecutionSummary = (options: {
  readonly workspaceRoot: string
  readonly workspaceName?: string | undefined
  readonly summary: Executor.Summary
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly finishedAt?: number | undefined
  readonly maxRuns?: number | undefined
}): string | undefined => {
  const { environment, summary } = options
  if (environment["SMITHERS_CI_SUPPRESS_SAVED_REPORT"] === "1" || environment["SMITHERS_CI_SAVE_REPORT"] === "0") {
    return undefined
  }
  try {
    const root = checkoutOf(options.workspaceRoot)
    if (root === undefined) return undefined
    const base = storeDir(root, environment)
    if (base === undefined) return undefined

    const redact = OutputStream.redactor(environment)
    const finishedAt = Math.max(0, Math.round(options.finishedAt ?? Date.now()))
    const durationMs = Math.max(0, Math.round(summary.durationMs))
    const startedAt = Math.max(0, finishedAt - durationMs)
    const rawHead = gitLine(root, environment, ["rev-parse", "--verify", "HEAD^{commit}"])
    const head = rawHead !== undefined && commitPattern.test(rawHead) ? rawHead : null
    const branch = gitLine(root, environment, ["symbolic-ref", "--short", "HEAD"]) || null
    const statusOutput = gitLine(root, environment, ["status", "--porcelain"])
    const dirty = statusOutput !== undefined && statusOutput.length > 0
    const workspaceName = redact(options.workspaceName || basename(root))
    const command = redact(summary.verb || "ci")
    const id = randomUUID().replaceAll("-", "")

    const savedTarget = (row: Executor.TargetReport) => ({
      label: redact(row.label),
      status: row.status,
      durationMs: Math.max(0, Math.round(row.durationMs)),
      ...(row.key === "" ? {} : { key: redact(row.key) }),
      ...(row.blockedBy === undefined ? {} : { blockedBy: redact(row.blockedBy) }),
      ...(row.notReused === undefined ? {} : { notReused: boundText(redact, row.notReused, 1024) }),
      ...(row.notStored === undefined ? {} : { notStored: boundText(redact, row.notStored, 1024) }),
      ...(row.error === undefined ? {} : { error: boundText(redact, row.error, 4096) }),
      ...(row.status === "failed" ? { fix: `Retry with smthrs ci ${redact(row.label)}` } : {})
    })

    // A failed target can fall outside the first page of target details.
    const targets = summary.results.slice(0, maxTargets).map(savedTarget)
    const failures = summary.results
      .filter((row) => row.status === "failed")
      .slice(0, maxFailures)
      .map(savedTarget)
      .map((row) => ({
        label: row.label,
        durationMs: row.durationMs,
        error: row.error || `${row.label} failed`,
        ...(row.fix === undefined ? {} : { fix: row.fix })
      }))

    const counts = {
      total: summary.results.length,
      hit: summary.counts.hit,
      ran: summary.counts.ran,
      failed: summary.counts.failed,
      skipped: summary.counts.skipped,
      ...(summary.counts.cancelled !== undefined && summary.counts.cancelled > 0
        ? { cancelled: summary.counts.cancelled }
        : {})
    }

    const plan = {
      kind: "ci" as const,
      schema: 1 as const,
      head,
      branch,
      dirty,
      workspace: workspaceName,
      runner: "build-cli" as const,
      command,
      startedAt
    }

    const report = {
      schema: 1 as const,
      kind: "ci" as const,
      id,
      runner: "build-cli" as const,
      command,
      ok: summary.ok,
      startedAt,
      finishedAt,
      durationMs,
      workspace: {
        name: workspaceName,
        commit: head,
        branch,
        dirty
      },
      counts,
      targets,
      failures
    }

    const dir = join(base, id)
    const folder = join(dir, "1")
    mkdirSync(dir, { mode: 0o700 })
    mkdirSync(folder, { mode: 0o700 })
    const reportBytes = JSON.stringify(report)
    saveAtomic(join(dir, "plan.json"), JSON.stringify(plan))
    saveAtomic(join(folder, "report.json"), reportBytes)
    saveAtomic(
      join(folder, "done.json"),
      JSON.stringify({
        state: summary.ok ? "complete" : "failed",
        code: summary.ok ? 0 : 1,
        at: finishedAt,
        checksum: digest(reportBytes)
      })
    )
    pruneLocalRuns(base, options.maxRuns ?? maxLocalRuns)
    return id
  } catch {
    return undefined
  }
}
