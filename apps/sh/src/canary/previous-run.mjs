// GitHub lists completed runs newest first. Only full main runs own the outbox.
// Refuse to infer first use if older results have been truncated.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

export function previousRun(page, repo) {
  const runs = page.workflow_runs
  if (!repo || !Array.isArray(runs) || !Number.isSafeInteger(page.total_count) || page.total_count < runs.length) {
    throw Error("Invalid canary run history")
  }
  const prior = runs.find(run => run.head_repository?.full_name === repo && run.head_branch === "main" &&
    (run.event === "schedule" || (run.event === "workflow_dispatch" && run.display_title !== "Canary diagnostics")))
  if (!prior) {
    if (page.total_count > runs.length) throw Error("Canary run history incomplete")
    return null
  }
  if (!Number.isSafeInteger(prior.id) || prior.id <= 0) throw Error("Invalid canary run ID")
  return prior.id
}

// A cancelled run may have already sent alerts. Only bypass a queue cancellation
// with no jobs or a restore failure that provably never entered the suite.
function neverRanSuite(run, page) {
  if (!Array.isArray(page.jobs) || page.total_count !== page.jobs.length) throw Error("Incomplete canary job history")
  if (run.conclusion === "cancelled") return page.total_count === 0
  if (page.total_count !== 1) return false
  const [job] = page.jobs
  if (job.name !== "always-on canary (external vantage)" || job.run_id !== run.id || job.run_attempt !== 1 || job.status !== "completed" ||
      job.conclusion !== "failure" || !Array.isArray(job.steps)) return false
  const expected = [
    ["Restore durable state from trusted main run", "failure"],
    ["Run shared canary suite", "skipped"],
    ["Preserve durable outbox even on probe or delivery failure", "skipped"]
  ]
  const steps = job.steps.filter(step => expected.some(([name]) => step.name === name))
  return steps.length === expected.length && expected.every(([name, conclusion], i) =>
    steps[i].name === name && steps[i].conclusion === conclusion)
}

export function stateOwner(page, repo, jobsFor) {
  const newest = previousRun(page, repo)
  let id = newest
  while (id !== null) {
    const index = page.workflow_runs.findIndex(run => run.id === id)
    const run = page.workflow_runs[index]
    if (run.status !== "completed" || run.run_attempt !== 1 ||
        !["cancelled", "failure"].includes(run.conclusion) || !neverRanSuite(run, jobsFor(id))) return id
    console.error(`Canary run ${id} never ran the suite. Checking the preceding state owner.`)
    page = { total_count: page.total_count - index - 1, workflow_runs: page.workflow_runs.slice(index + 1) }
    id = previousRun(page, repo)
  }
  // Skipping a run must never turn a missing artifact into automatic first use.
  return newest
}

if (import.meta.main) {
  const repo = process.env.GH_REPO
  const id = stateOwner(JSON.parse(readFileSync(0, "utf8")), repo, run => {
    const path = `repos/${repo}/actions/runs/${run}/jobs?filter=all&per_page=100`
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }))
  })
  if (id !== null) console.log(id)
}
