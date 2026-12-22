import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  defaultConfig,
  type ExistingPr,
  groupUpdates,
  listOpenPrs,
  listOpenPrsFromHtml,
  type ManifestConfig,
  processGroups,
  scanManifests,
  summarizeResults,
  type UpdateConfig,
  type UpdateGroup
} from "./updates.ts"

function out(msg: string): void {
  process.stdout.write(msg + "\n")
}
function err(msg: string): void {
  process.stderr.write(msg + "\n")
}

const args = process.argv.slice(2)

if (args.includes("--write")) {
  err("ERROR: --write is not supported in scan mode")
  process.exit(1)
}

const cloudPreview = args.includes("--cloud-preview")
const repoIdx = args.indexOf("--repo")
const repoArg = repoIdx >= 0 ? args[repoIdx + 1] : undefined
const REPO_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/
if (!repoArg || !REPO_PATTERN.test(repoArg)) {
  err("Usage: node scan.ts --repo owner/name")
  err("  owner/name must be alphanumeric with hyphens, dots or underscores")
  process.exit(1)
}

const [owner, name] = repoArg.split("/") as [string, string]
const repo = { owner, name }

const manifests: ReadonlyArray<ManifestConfig> = [
  { kind: "npm", path: "package.json", maxBump: "minor", only: ["typescript"] },
  { kind: "runtime-pin", path: ".node-version", maxBump: "patch" }
]

const config: UpdateConfig = {
  repo,
  manifests,
  branchPrefix: defaultConfig.branchPrefix,
  maxConcurrentUpdates: defaultConfig.maxConcurrentUpdates,
  maxRetries: defaultConfig.maxRetries,
  groupPatchMinor: defaultConfig.groupPatchMinor
}

function readFile(path: string): string | undefined {
  try {
    return readFileSync(join(process.cwd(), path), "utf8")
  } catch {
    return undefined
  }
}

async function main() {
  out(`dependency-updates: scanning ${owner}/${name}${cloudPreview ? " (cloud-preview)" : ""}`)
  out(`manifests: ${manifests.map((m) => `${m.kind}:${m.path}`).join(", ")}`)

  const scanResult = await scanManifests(manifests, readFile, fetch, cloudPreview)

  for (const u of scanResult.unsupported) {
    out(`UNSUPPORTED: ${u.kind} ${u.manifest}`)
  }
  for (const e of scanResult.errors) {
    err(`ERROR: ${e.manifest}: ${e.error}`)
  }

  out(`found ${scanResult.updates.length} update candidate(s)`)
  for (const u of scanResult.updates) {
    out(
      `  ${u.packageName}: ${u.currentVersion} -> ${u.targetVersion} [${u.bump}${
        u.breaking ? "/breaking" : ""
      }] (${u.manifestPath})`
    )
  }

  const groups = groupUpdates(scanResult.updates, config.groupPatchMinor ?? true)
  out(`grouped into ${groups.length} group(s)`)

  let existingPrs: ReadonlyArray<ExistingPr>

  if (cloudPreview) {
    const discovery = await listOpenPrsFromHtml(repo, fetch)
    if (discovery.warning) {
      out(`PR DISCOVERY: ${discovery.warning}`)
    }
    existingPrs = discovery.prs.map((p) => ({
      number: p.number,
      title: p.title,
      headBranch: "",
      state: "open" as const,
      labels: []
    }))
    out(`found ${existingPrs.length} open PR(s) via HTML${discovery.complete ? "" : " (incomplete)"}`)
  } else {
    try {
      existingPrs = await listOpenPrs(repo, fetch)
      out(`found ${existingPrs.length} open PR(s)`)
    } catch (e) {
      err(`FAIL: cannot list open PRs: ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
  }

  const results = await processGroups(
    groups,
    config,
    existingPrs,
    async (group: UpdateGroup) => ({
      group,
      status: "skipped" as const,
      detail: "preview: write path not invoked from scan"
    })
  )

  const summary = {
    ...summarizeResults(results),
    scanErrors: scanResult.errors.length,
    scanUnsupported: scanResult.unsupported.length
  }
  out("\nresults:")
  for (const r of results) {
    out(`  [${r.status}] ${r.group.title}: ${r.detail}`)
  }
  out(`\nsummary: ${JSON.stringify(summary)}`)

  const hasErrors = scanResult.errors.length > 0 || summary.errors > 0
  if (hasErrors) {
    err("\ncompleted with errors")
    process.exit(1)
  }
  out("\ncompleted successfully")
}

main().catch((e) => {
  err(`fatal: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
