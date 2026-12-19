import { execFileSync } from "node:child_process"
import type { Job } from "./delivery.ts"

export const repo = "smithersai/smithers"
export const main = "refs/remotes/origin/main"
export const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
    .trimEnd()

export function fetchMain(root: string) {
  for (const flag of [[], ["--push"]]) {
    const url = git(root, "remote", "get-url", ...flag, "--all", "origin")
    if (![`https://github.com/${repo}`, `git@github.com:${repo}`].includes(url.replace(/\.git$/, ""))) {
      throw new Error("Expected a single canonical GitHub origin")
    }
  }
  git(root, "fetch", "--no-tags", "origin", `refs/heads/main:${main}`)
  return git(root, "rev-parse", main)
}

export function version(root: string, ref: string): string {
  const value = JSON.parse(git(root, "show", ref + ":packages/ci/package.json")).version
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(value)) throw new Error("Invalid release version")
  return value
}

export const candidate = /^1\.0\.0-rc\.(0|[1-9]\d*)$/

export function assertHistory(root: string, from: string, tip: string) {
  if (![from, tip].every((ref) => /^[a-f0-9]{40}$/.test(ref))) throw new Error("Expected full commit ids")
  if (from === tip) return
  const first = git(root, "rev-list", "--first-parent", "--reverse", from + ".." + tip).split("\n")[0]
  if (!first || git(root, "rev-parse", first + "^1") !== from) throw new Error("Main history diverged")
}

export interface Publisher {
  lookup(tag: string): string | undefined
  cut(tag: string): Promise<void>
  published(tag: string): "verified" | "pending"
}

export async function publish(job: Job, publisher: Publisher) {
  if (job.target !== "npm" || !candidate.test(job.version)) throw new Error("Only release candidates can publish")
  const tag = "v" + job.version
  const current = publisher.lookup(tag)
  if (!current) await publisher.cut(tag)
  if (publisher.lookup(tag) !== job.sha) throw new Error("Release tag does not identify this main commit")
  return publisher.published(tag)
}

type Run = { id: number; head_branch: string; head_sha: string; event: string; conclusion: string | null }

export function publication(sha: string, tag: string, read: (path: string) => unknown) {
  const data = read(`actions/workflows/release.yml/runs?head_sha=${sha}&per_page=100`) as { workflow_runs: Array<Run> }
  const runs = data.workflow_runs.filter((r) =>
    r.head_branch === tag && r.head_sha === sha && ["push", "workflow_dispatch"].includes(r.event)
  )
  for (const run of runs) {
    if (run.conclusion !== "success") continue
    // An archived candidate resume dispatched on the tag is also valid, but a
    // successful dry run has no publication receipt.
    const data = read(`actions/runs/${run.id}/artifacts`) as { artifacts: Array<{ name: string }> }
    if (data.artifacts.some((item) => item.name === "release-publish-receipt-" + run.id)) return "verified"
  }
  if (runs[0]?.conclusion) throw new Error("Missing successful Release receipt, inspect the archived candidate")
  return "pending"
}

export function github(root: string, sha: string, cut: Publisher["cut"]): Publisher {
  return {
    lookup(tag) {
      const ref = "refs/tags/" + tag
      const lines = git(root, "ls-remote", "--tags", "origin", ref, ref + "^{}")
      return lines ? lines.split("\n").at(-1)?.split("\t")[0] : undefined
    },
    cut,
    published: (tag) =>
      publication(
        sha,
        tag,
        (path) =>
          JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", `repos/${repo}/${path}`], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"]
          }))
      )
  }
}
