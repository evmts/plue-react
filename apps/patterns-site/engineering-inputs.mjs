// Explicit local read adapter for run-catalog.mjs. The browser receives evidence,
// never a credential or an instruction to launch a process.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execute = promisify(execFile)
const github = async path => {
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", path], {
    timeout: 25000, maxBuffer: 16 * 1024 * 1024
  })
  return JSON.parse(stdout)
}
const repository = name => {
  if (typeof name !== "string" || !/^[\w-]+\/[\w.-]+$/.test(name) || /\/\.{1,2}$/.test(name)) {
    throw Error("Supply an owner/repository name.")
  }
  return "repos/" + name
}
const state = run => {
  if (run.status !== "completed") return "pending"
  if (run.conclusion === "success") return run.run_attempt === 1 ? "passed" : "pending"
  return ["skipped", "cancelled"].includes(run.conclusion) ? run.conclusion : "failed"
}

export async function collectGitHub(id, spec, get = github, now = Date.now()) {
  if (id === "launch-readiness") {
    const base = repository(spec.repo)
    if (!/^[a-f0-9]{40}$/.test(spec.revision) || typeof spec.workflow !== "string" ||
        !/^[\w-]+\.ya?ml$/.test(spec.workflow)) throw Error("Pin the full commit and CI workflow filename.")
    const result = await get(base + "/actions/workflows/" + spec.workflow + "/runs?event=push&head_sha=" + spec.revision + "&per_page=100")
    if (result.total_count !== result.workflow_runs.length) throw Error("Incomplete CI history. Narrow the run selection.")
    const matching = result.workflow_runs.filter(run => run.event === "push" && run.head_sha === spec.revision)
    const checks = matching.map(run => ({ name: "ci", revision: run.head_sha, url: run.html_url, state: state(run),
      detail: run.run_attempt > 1 ? "Inspect prior attempts" : "GitHub Actions" }))
    if (!checks.length) checks.push({ name: "ci", revision: spec.revision, state: "pending", detail: "No matching push run" })
    return { ...spec, checks: [...checks, ...(spec.checks ?? []).filter(c => c.name !== "ci")] }
  }
  if (id === "active-projects") {
    if (!Array.isArray(spec.repositories) || spec.repositories.length < 1 || spec.repositories.length > 20) {
      throw Error("Select 1–20 repositories per batch.")
    }
    const projects = []
    for (const item of spec.repositories) {
      const base = repository(item.repo)
      const repo = await get(base)
      const commits = repo.archived || !repo.size ? [] : await get(base + "/commits?per_page=50")
      const last = commits.find(r => r.author?.type === "User" && !/\[bot\]$/i.test(r.author.login))
      const stamp = Date.parse(last?.commit?.author?.date)
      const humanDays = Number.isFinite(stamp) && stamp <= now ? Math.floor((now - stamp) / 86400000) : undefined
      projects.push({ id: String(repo.id), repo: repo.full_name, owner: repo.owner.login, fork: repo.fork,
        archived: repo.archived, supported: item.supported, override: item.override, previous: item.previous, humanDays })
    }
    return { days: spec.days ?? 90, projects }
  }
  if (id === "work-overlap") {
    const base = repository(spec.current.repo)
    const pulls = await get(base + "/pulls?state=open&sort=updated&direction=desc&per_page=11")
    const work = [...(spec.work ?? [])]
    let incomplete = spec.incomplete === true || pulls.length > 10
    for (const pr of pulls.slice(0, 10)) {
      if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw Error("Invalid pull request number.")
      const files = await get(base + "/pulls/" + pr.number + "/files?per_page=100")
      const common = files.flatMap(f => [f.filename, f.previous_filename]).filter(f => f && spec.current.files?.includes(f))
      incomplete ||= files.length === 100
      work.push({ repo: spec.current.repo, id: pr.html_url, owner: pr.user.login, stage: "active", goal: pr.title,
        files: common })
    }
    return { ...spec, incomplete, work }
  }
  throw Error("This program consumes paired results directly. Omit --github.")
}
