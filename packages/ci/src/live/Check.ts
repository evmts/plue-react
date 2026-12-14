/**
 * Node command host for the workspace's existing target graph.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"
import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs, promisify } from "node:util"
import { checkoutOf, nodeProgram, smthrsCommand } from "../cli/Install.ts"
import { type Environment, split } from "../cli/Restart.ts"
import { RunRecord } from "../contract/RunRecord.vibe"
import { publish } from "./GitHub.ts"
import { fingerprint, monitor } from "./Progress.ts"
import { type Observations, priority, readHistory, selected, verified } from "./Selection.ts"

const usage = "smithers-ci check [--base REF] [--jobs N] [--fast] [--remote POOL] [--no-cache] [--json]"
const parse = (args: ReadonlyArray<string>) =>
  parseArgs({
    args: [...args],
    options: {
      base: { type: "string" },
      jobs: { type: "string" },
      fast: { type: "boolean" },
      remote: { type: "string" },
      "no-cache": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" }
    }
  }).values

const shell = promisify(execFile)
const historyAt = (path: string): Observations => {
  try {
    return readHistory(JSON.parse(readFileSync(path, "utf8")))
  } catch {
    return []
  }
}

const save = (path: string, rows: Observations[number]) => {
  const file = join(path, "history.json")
  const staging = join(path, "history-" + crypto.randomUUID())
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try {
    const data = [
      ...historyAt(file).slice(-19),
      rows.map(({ label, status, durationMs }) => ({ label, status, durationMs }))
    ]
    writeFileSync(staging, JSON.stringify(data), { flag: "wx", mode: 0o600 })
    renameSync(staging, file)
  } finally {
    rmSync(staging, { force: true })
  }
}

/** Run from a trusted project only. Keep credentials out of the build and its descendants.
 * @since 1.0.0
 * @category commands
 */
export async function check(args: ReadonlyArray<string>, directory: string, environment: Environment): Promise<number> {
  const opts = parse(args)
  if (opts.help) {
    process.stdout.write(usage + "\n")
    return 0
  }
  if (opts.jobs !== undefined && !/^[1-9][0-9]{0,3}$/.test(opts.jobs)) throw new Error(usage)
  if (opts.remote !== undefined && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(opts.remote)) throw new Error(usage)
  const cwd = checkoutOf(directory)
  const env = split(environment, process.platform).short
  const git = (...params: Array<string>) =>
    execFileSync("git", params, {
      env,
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim()
  const revision = git("rev-parse", "--verify", "HEAD")
  const status = () =>
    execFileSync("git", ["status", "--porcelain=v1", "--no-renames", "-z", "-uall"], {
      env,
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024
    })
  const changes = status()
  const before = await fingerprint(cwd, changes)
  const state = join(git("rev-parse", "--absolute-git-dir"), "smithers-ci")
  const file = join(state, "history.json")
  const [exe, ...prefix] = smthrsCommand(undefined, nodeProgram(env.PATH, process.versions, process.execPath, cwd))
  const start = performance.now()
  const temp = mkdtempSync(join(tmpdir(), "smithers-live-"))
  const result = join(temp, "result.json")
  const run = (command: ReadonlyArray<string>) =>
    shell(exe, [...prefix, ...command], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const log = (message: string) => process.stderr.write("Smithers CI · " + message + "\n")
  try {
    let base: string | undefined
    if (opts.base !== undefined) {
      const ref = git("rev-parse", "--verify", "--end-of-options", opts.base + "^{commit}")
      base = git("merge-base", revision, ref)
    } else if (environment.GITHUB_EVENT_NAME === "pull_request") {
      try {
        // GitHub's synthetic merge has the base commit as its first parent.
        if (environment.GITHUB_SHA === revision && /^refs\/pull\/\d+\/merge$/.test(environment.GITHUB_REF ?? "")) {
          git("rev-parse", "--verify", "HEAD^2")
          base = git("rev-parse", "--verify", "HEAD^1")
        }
      } catch {
        log("Missing PR history. Running the full graph.")
      }
    } else if (!environment.CI && !environment.GITHUB_ACTIONS) {
      base = changes ? revision : undefined
    }
    const order = opts.fast ? priority(historyAt(file)) : []
    if (order.length && order.join("\n").length < 16000) {
      env.SMITHERS_CI_PRIORITY = order.join("\n")
      log("Fast · prioritizing recent failures. All required checks still run.")
    } else if (opts.fast) log("Fast · no strong failure signal. Using normal order.")
    const affected = base ? ["affected", "ci", "//...", "--base", base] : undefined
    const command = affected ?? ["ci", "//..."]
    let labels: Array<string> | undefined
    let execution = command
    if (affected) {
      const plan = await run([...affected, "--list", "--format", "json"])
      labels = selected(JSON.parse(plan.stdout))
      if (opts.remote) execution = ["ci", ...labels]
    }
    if (opts.remote) execution.push("--remote", opts.remote)
    if (opts.jobs) execution.push("--jobs", opts.jobs)
    if (opts["no-cache"]) execution.push("--no-cache")
    let firstFailureMs: number | undefined
    let code = 0
    let record: Pick<RunRecord, "ok" | "results"> = { ok: true, results: [] }
    if (labels?.length !== 0) {
      code = await monitor(
        exe,
        [...prefix, ...execution, "--ui", "plain", "--results-file", result],
        cwd,
        env,
        (label) => {
          firstFailureMs = Math.round(performance.now() - start)
          log(`Failed ${label} after ${firstFailureMs}ms · finishing verification. Retry with smthrs ci ${label}`)
        }
      )
      let receipt: RunRecord
      try {
        receipt = Schema.decodeUnknownSync(RunRecord)(JSON.parse(readFileSync(result, "utf8")))
      } catch {
        throw new Error("No valid check receipt. Verify your workspace, target definitions and worker pool.")
      }
      const counts = { ran: 0, hit: 0, failed: 0, skipped: 0 }
      for (const row of receipt.results) counts[row.status]++
      for (const status of ["ran", "hit", "failed", "skipped"] as const) {
        if (counts[status] !== receipt.counts[status]) throw new Error("Inconsistent check totals")
      }
      record = receipt
    }
    const stale = before !== await fingerprint(cwd, status()) || git("rev-parse", "--verify", "HEAD") !== revision
    const ok = !stale && verified(code, record, labels)
    if (stale) log("Checkout changed during verification. Rerun checks against the current files.")
    const summary = {
      schema: 1,
      kind: "check",
      revision,
      elapsedMs: Math.round(performance.now() - start),
      ok,
      stale,
      ...(firstFailureMs !== undefined && record.results.some((row) => row.status === "failed")
        ? { firstFailureMs }
        : {}),
      results: record.results.map(({ label, status, durationMs }) => ({ label, status, durationMs }))
    }
    try {
      if (!stale) save(state, record.results)
    } catch {
      log("Could not save local failure history.")
    }
    if (opts.json) process.stdout.write(JSON.stringify(summary) + "\n")
    else {
      for (const row of summary.results) {
        process.stdout.write("  " + row.status.padEnd(8) + " " + row.label.replace(/\p{Cc}/gu, "?") + "\n")
      }
      log(
        (ok ? summary.results.length ? "Passed" : "No affected checks" : "Failed or stale") +
          " · " + summary.results.length + " checks · " + summary.elapsedMs + "ms"
      )
    }
    if (!stale) await publish(summary, environment)
    if (stale) return 2
    return ok ? 0 : 1
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
