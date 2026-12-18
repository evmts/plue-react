// Run independently of collection. A stopped collector cannot report its own absence.
// Local desktop notices only. No notification provider, account config or recipient needed.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const fresh = (at, now) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at < 600000
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export function inspect(report, runs, previous, now) {
  const recent = fresh(report?.at, now) && report?.open && typeof report.open === "object" && !Array.isArray(report.open)
  const completed = runs?.find(r => r.status === "completed")
  const scheduled = fresh(Date.parse(completed?.createdAt), now)
  const issues = recent ? Object.keys(report.open).sort() : ["missing/collector"]
  if (!scheduled) issues.push("missing/scheduled-canary")
  else if (completed.conclusion !== "success") issues.push("scheduled-canary")
  const fingerprint = hash(issues)
  const worsened = recent && report.at !== previous?.at && report.worsened?.length > 0
  const changed = (previous ? previous.fingerprint !== fingerprint : issues.length > 0) || Boolean(worsened)
  // No remote text is placed into AppleScript or notifications.
  const notice = !recent ? "CI collector overdue. Review monitoring coverage." :
    !scheduled ? "Scheduled canary overdue. Review CI coverage and open findings." :
    issues.length ? "CI health changed. Review open findings and alert delivery." :
    "Current CI checks passed. Verify evidence before closing incidents."
  return { at: recent ? report.at : null, checkedAt: now, scheduled, issues: issues.length, fingerprint, changed, notice }
}

function readReport(dir) {
  let db
  try {
    db = new DatabaseSync(join(dir, "history.sqlite"), { readOnly: true })
    return JSON.parse(db.prepare("SELECT report FROM observations ORDER BY slot DESC LIMIT 1").get().report)
  } catch { return null } finally { db?.close() }
}

function scheduledRuns() {
  try {
    return JSON.parse(execFileSync("gh", ["run", "list", "--repo", "smithersai/smithers", "--workflow", "canary.yml",
      "--branch", "main", "--event", "schedule", "--limit", "5", "--json", "createdAt,status,conclusion"],
    { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] }))
  } catch { return [] }
}

if (import.meta.main) {
  process.umask(0o077)
  const dir = join(homedir(), ".smithers", "ci-health")
  const file = join(dir, "watch.json")
  let previous
  try { previous = JSON.parse(readFileSync(file, "utf8")) } catch { previous = null }
  const report = readReport(dir)
  const runs = scheduledRuns()
  const result = inspect(report, runs, previous, Date.now())
  if (result.changed && process.argv[2] === "--desktop") {
    execFileSync("/usr/bin/osascript", ["-e", 'display notification "' + result.notice + '" with title "Smithers CI"'],
      { timeout: 8000, stdio: "ignore" })
  }
  if (process.argv[2] === "--desktop") {
    const tmp = file + "." + process.pid
    writeFileSync(tmp, JSON.stringify(result), { flag: "wx", mode: 0o600 })
    renameSync(tmp, file)
  }
  console.log(JSON.stringify(result))
  if (result.issues) process.exitCode = 1
}
