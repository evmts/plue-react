import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { affected, type Job, type Stack } from "./delivery.ts"
import { checkout, command } from "./production.ts"
import { assertHistory, candidate, git, repo, version } from "./source.ts"

export const manifest = ".smithers/deployment.json"
export const branch = (base: string) => "smithers/deploy-" + base
export type Proposal = { base: string; source: string; targets: Array<Stack>; npm: string | null }

export function nextCandidate(current: string, tags: string) {
  if (!candidate.test(current)) throw new Error("Expected the 1.0.0 RC line")
  const used = tags.split("\n").map((line) => line.split("refs/tags/v")[1] ?? "").filter((v) => candidate.test(v))
  const number = (v: string) => Number(v.split(".").at(-1))
  return "1.0.0-rc." + Math.max(number(current), ...used.map((v) => number(v) + 1))
}

function changes(root: string, base: string, source: string) {
  assertHistory(root, base, source)
  const paths = git(root, "diff", "--name-only", "--no-renames", "-z", base, source).split("\0")
  return { targets: affected(paths), packages: paths.some((path) => path.startsWith("packages/")) }
}

export function propose(root: string, base: string, source: string): Proposal | undefined {
  const { targets, packages } = changes(root, base, source)
  if (!targets.length && !packages) return
  const npm = packages
    ? nextCandidate(
      version(root, source),
      git(root, "ls-remote", "--tags", "--refs", "origin", "refs/tags/v1.0.0-rc.*")
    )
    : null
  return { base, source, targets, npm }
}

type Pull = {
  merged_at: string | null
  merge_commit_sha: string
  head: { ref: string; sha: string; repo: { full_name: string } | null }
  base: { ref: string; repo: { full_name: string } }
}

function api(path: string, ...flags: Array<string>) {
  return JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", "repos/" + repo + "/" + path, ...flags], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }))
}

// No webhook payload, branch name or edited JSON can independently authorize deployment.
// The merged PR's entire tree must match the landed revision and its base must still be current.
export function approved(
  root: string,
  base: string,
  tip: string,
  pulls: (sha: string) => Array<Pull> = (sha) => api("commits/" + sha + "/pulls")
) {
  assertHistory(root, base, tip)
  const commits = git(root, "rev-list", "--first-parent", "--reverse", base + ".." + tip, "--", manifest)
  for (const sha of commits.split("\n").filter(Boolean)) {
    const pr = pulls(sha).find((row) =>
      row.merged_at && row.merge_commit_sha === sha && row.base.ref === "main" &&
      row.base.repo.full_name === repo && row.head.repo?.full_name === repo && row.head.ref === branch(base)
    )
    if (!pr) continue
    const source = git(root, "rev-parse", sha + "^1")
    const recorded: Proposal = JSON.parse(git(root, "show", sha + ":" + manifest))
    if (recorded.base !== base || recorded.source !== source) continue
    git(root, "fetch", "--no-tags", "origin", pr.head.sha)
    if (git(root, "rev-parse", pr.head.sha + "^{tree}") !== git(root, "rev-parse", sha + "^{tree}")) continue
    const { targets, packages } = changes(root, base, source)
    if (JSON.stringify(recorded.targets) !== JSON.stringify(targets)) continue
    const jobs: Array<Job> = targets.map((target) => ({ target, sha, version: "" }))
    if (packages) {
      if (!recorded.npm || !candidate.test(recorded.npm) || recorded.npm !== version(root, sha)) continue
      jobs.push({ target: "npm", sha, version: recorded.npm })
    } else if (recorded.npm !== null) continue
    if (jobs.length) return { sha, jobs }
  }
}

export async function prepareCandidate(cwd: string, plan: Proposal, draftOnly: boolean, run = command) {
  if (!plan.npm || !candidate.test(plan.npm)) throw new Error("Expected an RC")
  await run(cwd, ["pnpm", "install", "--frozen-lockfile"])
  const release = ".smithers/flows/release/"
  if (draftOnly && version(cwd, plan.source) === plan.npm) {
    // A manual version preparation may already be on main. Cutting it again
    // rewrites the Bun workspace table even when no versions changed.
    await run(cwd, ["node", release + "set-release-version.mjs", "--check", plan.npm])
    await run(cwd, ["bun", "install", "--lockfile-only", "--frozen-lockfile", "--ignore-scripts"])
    await run(cwd, ["node", release + "generate-changelog.mjs", "--version", plan.npm])
    await run(cwd, ["node", release + "generate-changelog.mjs", "--check", "--version", plan.npm])
    const changes = git(cwd, "diff", "--name-only", "HEAD", "--")
    if (changes && changes !== "CHANGELOG.md") throw new Error("Unexpected change to a prepared RC")
    return
  }
  // Only the post-merge publisher can create a tag.
  await run(cwd, ["node", release + "cut-release.mjs", plan.npm])
}

export async function prepare(root: string, state: string, plan: Proposal, previous?: string, draftOnly = false) {
  const ref = "refs/heads/" + branch(plan.base)
  await checkout(root, state, { sha: plan.source, target: "proposal" }, async (cwd) => {
    if (plan.npm) {
      git(cwd, "fetch", "--tags", "origin", "refs/heads/main:refs/remotes/origin/main")
      await prepareCandidate(cwd, plan, draftOnly)
    }
    mkdirSync(join(cwd, ".smithers"), { recursive: true })
    writeFileSync(join(cwd, manifest), JSON.stringify(plan, null, 2) + "\n")
    git(cwd, "add", "-u")
    git(cwd, "add", "--", manifest)
    // Rebuild from the latest main tree. Make the previous bot tip a parent
    // so updating the review branch never requires a force push.
    const parents = ["-p", plan.source]
    if (previous) {
      git(cwd, "fetch", "--no-tags", "origin", ref)
      if (git(cwd, "rev-parse", "FETCH_HEAD") !== previous) throw new Error("Review branch changed")
      parents.push("-p", previous)
    }
    const head = git(cwd, "commit-tree", git(cwd, "write-tree"), ...parents, "-m", "🔖 release: prepare deployment")
    if (draftOnly && git(root, "ls-remote", "origin", "refs/heads/main").split("\t")[0] !== plan.source) {
      throw new Error("Main advanced while preparing this draft")
    }
    git(cwd, "push", "--no-follow-tags", "origin", head + ":" + ref)
  })
}

// The review host has repository access only. It never loads the private host,
// advances the deployment cursor, claims jobs, pushes tags or merges a PR.
export async function draft(root: string, state: string, base: string, tip: string, db: DatabaseSync, request = api) {
  if (approved(root, base, tip, (sha) => request("commits/" + sha + "/pulls"))) return "awaiting-delivery"
  const plan = propose(root, base, tip)
  if (!plan) return "unchanged"
  if (plan.npm && db.prepare("SELECT 1 FROM jobs WHERE target='npm' AND status<>'verified' LIMIT 1").get()) {
    return "awaiting-release"
  }
  return review(root, state, plan, request, true)
}

export async function review(root: string, state: string, plan: Proposal, request = api, draftOnly = false) {
  const name = branch(plan.base)
  const [last] = request("pulls?state=all&base=main&head=smithersai:" + name + "&per_page=1")
  const pr = last?.merged_at ? undefined : last
  // Closing without merging is an operator hold. Never silently reopen it.
  if (pr?.state === "closed" && !pr.merged_at) return "held"
  if (draftOnly && pr && !pr.draft) return "in-review"
  const previous = git(root, "ls-remote", "--heads", "origin", "refs/heads/" + name).split("\t")[0]
  if (pr && (!previous || (pr.head && pr.head.sha !== previous))) throw new Error("Deployment PR head changed")
  if (previous) {
    git(root, "fetch", "--no-tags", "origin", previous)
    const existing = JSON.parse(git(root, "show", previous + ":" + manifest))
    if (existing.base !== plan.base || git(root, "rev-parse", previous + "^1") !== existing.source) {
      throw new Error("Unexpected edits on the deployment branch")
    }
    if (JSON.stringify(existing) === JSON.stringify(plan) && pr?.body?.includes(plan.source)) return "current"
    if (JSON.stringify(existing) !== JSON.stringify(plan)) await prepare(root, state, plan, previous, draftOnly)
  } else {
    await prepare(root, state, plan, undefined, draftOnly)
  }
  const title = "🔖 release: deploy " + plan.targets.join(", ") + (plan.npm ? " and " + plan.npm : "")
  const body = [
    ...(draftOnly ? ["**Draft.** Keep this PR open until the production runner and release gates are ready."] : []),
    "Merging this deployment PR authorizes production delivery of the reviewed tree.",
    "[Review source changes](https://github.com/" + repo + "/compare/" + plan.base + "..." + plan.source + ")",
    "Source " + plan.source + " since " + plan.base + ".",
    "Targets in order — " + plan.targets.join(", ") + ". The mvp stack includes the docs.",
    plan.npm
      ? "Publish " + plan.npm + " to npm next after release gates. Keep latest unchanged."
      : "No npm publication.",
    "Use the generated release title when squash merging. Close without merging to pause."
  ].join("\n\n")
  const fields = ["-f", "title=" + title, "-f", "body=" + body]
  const response = pr
    ? request("pulls/" + pr.number, "-X", "PATCH", ...fields)
    : request(
      "pulls",
      "-X",
      "POST",
      "-f",
      "head=" + name,
      "-f",
      "base=main",
      ...fields,
      ...(draftOnly ? ["-F", "draft=true"] : [])
    )
  return { action: pr ? "updated" : "opened", number: response.number }
}
