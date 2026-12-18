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
export async function readWorker(dir, request = fetch) {
  try {
    const origin = readFileSync(join(dir, "canary-origin"), "utf8").trim()
    if (!/^https:\/\/smithers-canary\.[a-z0-9-]+\.workers\.dev$/.test(origin)) return null
    const token = readFileSync(join(dir, "canary-read"), "utf8").trim()
    if (!token) return null
    const signal = AbortSignal.timeout(10000)
    const [health, status, history] = await Promise.all(["/healthz", "/status", "/history?limit=1"].map(async path => {
      const res = await request(origin + path, {
        headers: path === "/healthz" ? {} : { authorization: "Bearer " + token },
        redirect: "error", cache: "no-store", signal,
      })
      if (!res.ok) throw Error("Canary unavailable")
      return res.json()
    }))
    return { health, status, history }
  } catch { return null }
}

function workerEvidence(worker, now) {
  const { health, status, history } = worker ?? {}
  const report = status?.report
  const probes = report?.probes
  if (health?.ok !== true || health.service !== "smithers-canary" || status?.evidence !== "current" ||
      !fresh(report?.timestampMs, now) || now - report.timestampMs >= 420000 ||
      report.schemaVersion !== 1 || report.vantage !== "cloudflare-worker" ||
      !Array.isArray(probes) || !probes.length ||
      !probes.every(p => typeof p?.id === "string" && p.id && typeof p.ok === "boolean" && typeof p.critical === "boolean") ||
      new Set(probes.map(p => p.id)).size !== probes.length) return null
  const failed = probes.filter(p => !p.ok)
  const critical = failed.filter(p => p.critical).length
  const counts = report.counts
  const verdict = critical ? "red" : "green"
  if (counts?.total !== probes.length || counts.failed !== failed.length ||
      counts.passed !== probes.length - failed.length || counts.criticalFailed !== critical ||
      status.overall !== verdict || report.overall !== verdict ||
      !Number.isSafeInteger(history?.pendingAlertCount) || history.pendingAlertCount < 0 ||
      !Number.isSafeInteger(history?.configuredChannelCount) || history.configuredChannelCount < 0) return null
  return { at: report.timestampMs, verdict: failed.length && !critical ? "degraded" : verdict,
    failed: failed.map(p => p.id).sort(), pending: history.pendingAlertCount, channels: history.configuredChannelCount }
}

export function inspect(report, runs, previous, now, worker) {
  const recent = fresh(report?.at, now) && report?.open && typeof report.open === "object" && !Array.isArray(report.open)
  const completed = Array.isArray(runs) ? runs.find(r => r?.status === "completed") : null
  const scheduled = fresh(Date.parse(completed?.createdAt), now)
  const issues = recent ? Object.keys(report.open).sort() : ["missing/collector"]
  if (!scheduled) issues.push("missing/scheduled-canary")
  else if (completed.conclusion !== "success") issues.push("scheduled-canary")
  const evidence = workerEvidence(worker, now)
  if (!evidence) issues.push("missing/cloudflare-canary")
  else {
    if (evidence.failed.length) issues.push("cloudflare-canary/" + evidence.verdict + "/" + hash(evidence.failed))
    if (!evidence.channels) issues.push("missing/canary-destination")
    if (evidence.pending) issues.push("canary-backlog/" + evidence.pending)
  }
  const fingerprint = hash(issues)
  const worsened = recent && report.at !== previous?.at && report.worsened?.length > 0
  const changed = (previous ? previous.fingerprint !== fingerprint : issues.length > 0) || Boolean(worsened)
  // No remote text is placed into AppleScript or notifications.
  const workerVerdict = evidence?.verdict ?? "unknown"
  const notice = issues.length
    ? "CI findings: " + issues.length + ". Collector " + (recent ? "current" : "overdue") +
      ". GitHub " + (!scheduled ? "overdue" : completed.conclusion === "success" ? "passed" : "failed") +
      ". Cloudflare " + workerVerdict + ". Check alert delivery."
    : "Current CI checks passed. Verify evidence before closing incidents."
  return { at: recent ? report.at : null, checkedAt: now, scheduled, scheduledSuccess: scheduled && completed.conclusion === "success",
    workerVerdict, workerAt: evidence?.at ?? null,
    failedProbes: evidence?.failed.length ?? null, pendingAlerts: evidence?.pending ?? null,
    channels: evidence?.channels ?? null, issues: issues.length, fingerprint, changed, notice }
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
  const worker = await readWorker(dir)
  const result = inspect(report, runs, previous, Date.now(), worker)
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
