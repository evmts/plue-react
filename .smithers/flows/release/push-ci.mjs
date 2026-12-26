/**
 * The release workflow checks the push on the validated source commit.
 * It has no publish operation. Run from a clean checkout with GitHub CLI
 * read access to refresh a pending report without rebuilding the candidate.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"
import { workspaceShards, workspaceShardTimings } from "../../../packages/repo-targets/ci/shards.ts"
import { isMain, repoRoot } from "../../../packages/repo-targets/scripts/workspace-packages.mjs"
import { releaseGateCommand, releaseGates } from "./release-gates.mjs"

const workflow = ".github/workflows/ci.yml"
const shardExpression = "$" + "{{ matrix.shard }}"
const results = " --known-red '.github/ci-known-red.json' --results-file \"$RUNNER_TEMP/smthrs-results/$GITHUB_ACTION.json\" --verbose"
const positive = (n) => Number.isSafeInteger(n) && n > 0

// Require literal commands from the generated workflow. A passing job with a
// different selection, a policy exemption or a skipped step is not evidence.
export function pushChecks(source, knownRed) {
  if (!Array.isArray(knownRed?.entries) || knownRed.entries.length !== 0) {
    throw new Error("Push CI has exceptions. Review them before sharing release evidence.")
  }
  const { jobs } = parse(source)
  const expected = []
  for (const gate of releaseGates.filter((item) => !item.releaseOnly)) {
    const sharded = gate.ciCommands !== undefined
    const extra = sharded ? " --shard " + shardExpression + "/" + workspaceShards + " --timings '" + workspaceShardTimings + "'" : ""
    const command = sharded ? gate.ciCommands[0] : releaseGateCommand(gate)
    const run = command.replace(/ --verbose$/, () => extra + results)
    const matches = []
    for (const [key, job] of Object.entries(jobs)) {
      if (job["runs-on"] !== "ubuntu-latest" || job["continue-on-error"]) continue
      for (const step of job.steps ?? []) {
        if (step.run !== run || !step.name || step["continue-on-error"] || step.shell !== "bash") continue
        if (job.steps.filter((other) => other.name === step.name).length !== 1) continue
        matches.push({ key, job, step: step.name })
      }
    }
    if (matches.length !== 1) throw new Error("Expected one push CI owner for " + gate.name)
    const [{ key, job, step }] = matches
    if (!sharded) {
      if (!job.name || job.strategy || job.name.includes("$")) throw new Error("Unexpected matrix for " + gate.name)
      // One invocation may own several explicit checks. They share a step
      // verdict, but keep their labels in the receipt, including on failure.
      for (const target of [gate.target, ...(gate.additionalTargets ?? [])]) {
        expected.push({ gate: gate.name, job: job.name, step, target })
      }
      continue
    }
    const shards = Array.from({ length: workspaceShards }, (_, i) => i)
    if (key !== "test" || gate.ciCommands.length !== 1 || !job.name?.includes(shardExpression) ||
      JSON.stringify(job.strategy?.matrix) !== JSON.stringify({ shard: shards })) {
      throw new Error("Incomplete workspace matrix")
    }
    for (const shard of shards) expected.push({ gate: gate.name, job: job.name.replace(shardExpression, String(shard)), step })
  }
  if (!expected.length) throw new Error("No push checks found")
  return expected
}

export function inspectPush(repository, sha, checks, read) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid source identity")
  const api = "repos/" + repository + "/actions/"
  const list = read(api + "workflows/ci.yml/runs?event=push&branch=main&head_sha=" + sha + "&per_page=2")
  const run = list?.workflow_runs?.[0]
  if (list?.total_count !== 1 || list.workflow_runs?.length !== 1 || !positive(run?.id) || !positive(run.run_attempt) ||
    run.path !== workflow || run.head_sha !== sha || run.event !== "push" || run.head_branch !== "main" ||
    run.head_repository?.full_name !== repository || run.repository?.full_name !== repository) {
    throw new Error("Expected one main push CI run for " + sha)
  }
  const url = "https://github.com/" + repository + "/actions/runs/" + run.id
  const page = read(api + "runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100")
  if (!Array.isArray(page?.jobs) || page.jobs.length !== page.total_count || page.jobs.length > 100 ||
    new Set(page.jobs.map((job) => job.id)).size !== page.jobs.length ||
    page.jobs.some((job) => !positive(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
      job.head_sha !== sha)) throw new Error("Incomplete or mismatched job list for " + url)
  const queued = run.status !== "completed" && page.jobs.length === 0
  const observations = checks.map((base) => {
    const { job, step } = base
    const matches = page.jobs.filter((item) => item.name === job)
    if (matches.length !== 1) return { ...base, state: queued ? "pending" : "missing or ambiguous job" }
    const [item] = matches
    const linked = { ...base, url: url + "/job/" + item.id }
    if (item.status !== "completed") return { ...linked, state: "pending" }
    if (item.conclusion !== "success") return { ...linked, state: "job did not pass" }
    const steps = item.steps?.filter((s) => s.name === step)
    return { ...linked, state: steps?.length === 1 && steps[0].status === "completed" && steps[0].conclusion === "success"
      ? "passed" : "step unverified" }
  })
  const passed = observations.length > 0 && observations.every((o) => o.state === "passed") &&
    run.status === "completed" && run.conclusion === "success"
  const state = run.status !== "completed" ? "pending" : passed ? "verified" : "failed"
  return { sha, url: url + "/attempts/" + run.run_attempt, state, passed, observations }
}

/** Group unfinished work by job. The JSON receipt keeps every gate and step. */
export function summary(report) {
  const blocked = report.observations.filter((row) => row.state !== "passed")
  const groups = new Map()
  for (const row of blocked) {
    if (row.state === "pending") continue
    const key = [row.job, row.state, row.url ?? report.url].join(" · ")
    groups.set(key, (groups.get(key) ?? 0) + 1)
  }
  const count = report.observations.length
  return [
    "Push CI " + report.state + " · " + report.sha + " · " + (count - blocked.length) + "/" + count +
      " checks passed · " + report.url,
    ...Array.from(groups, ([key, n]) => key + (n === 1 ? "" : " (" + n + " checks)"))
  ].join("\n")
}

if (isMain(import.meta)) {
  const [, , sha, directory] = process.argv
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()
  if (head !== sha) throw new Error("Checked-out commit differs from the requested release source")
  const checks = pushChecks(readFileSync(join(repoRoot, workflow), "utf8"),
    JSON.parse(readFileSync(join(repoRoot, ".github/ci-known-red.json"), "utf8")))
  const report = inspectPush(process.env.GITHUB_REPOSITORY ?? "smithersai/smithers", sha, checks,
    (path) => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path],
      { encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })))
  if (directory) {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "push-ci.json"), JSON.stringify(report, null, 2) + "\n")
  }
  console.log(summary(report))
  if (!report.passed) process.exitCode = 1
}
