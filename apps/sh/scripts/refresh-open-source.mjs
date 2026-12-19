// Explicit maintainer operation only. The build never needs network access.
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { setTimeout } from "node:timers/promises"
import data from "./open-source.json" with { type: "json" }

const pages = JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp", "orgs/smithersai/repos?type=public&per_page=100"], { maxBuffer: 16 * 1024 * 1024 }))
// Only refresh reviewed entries. Organization membership alone does not imply maintenance.
const repos = new Map(pages.flat().filter(r => !r.fork && !r.archived && r.visibility === "public").map(repo => [repo.name, repo]))
for (const row of data.rows.filter(row => !row.path.includes("/"))) {
  const repo = repos.get(row.path)
  if (!repo) throw new Error("Review missing repository " + row.path)
  row.stars = repo.stargazers_count
  row.branch = repo.default_branch
}

const downloads = {}
const names = [...new Set(data.rows.flatMap(row => row.npm ? [row.npm] : []))].sort()
const asOf = new Date().toISOString().slice(0, 10)
let start, end
for (const name of names) {
  await setTimeout(1500)
  const url = "https://api.npmjs.org/downloads/point/last-week/" + name.replace("/", "%2F")
  let response = await fetch(url)
  if (response.status === 429) {
    await response.body?.cancel()
    await setTimeout(Math.max(60, Number(response.headers.get("retry-after")) || 0) * 1000)
    response = await fetch(url)
  }
  if (!response.ok) throw new Error("npm returned " + response.status + " for " + name)
  const metric = await response.json()
  start ??= metric.start
  end ??= metric.end
  if (metric.start !== start || metric.end !== end || metric.package !== name || !Number.isSafeInteger(metric.downloads) || metric.downloads < 0) {
    throw new Error("Inconsistent npm data for " + name)
  }
  downloads[name] = metric.downloads
}
if (!start || !end || Date.parse(end) - Date.parse(start) !== 6 * 86400000) throw new Error("No npm measurements")
writeFileSync(new URL("./open-source.json", import.meta.url), JSON.stringify({ asOf, start, end, downloads, rows: data.rows }, null, 2) + "\n")
