// GitHub lists completed runs newest first. Only full main runs own the outbox.
// Refuse to infer first use if older results have been truncated.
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

if (import.meta.main) {
  const id = previousRun(JSON.parse(readFileSync(0, "utf8")), process.env.GH_REPO)
  if (id !== null) console.log(id)
}
