// One read-only observation for the external operator agent. No scheduler,
// model credentials, remediation or customer data in the product Worker.
import { execFile } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"

const execute = promisify(execFile)
const interval = 300_000
const roles = ["web", "hub", "dispatch", "cache", "site", "observer"]
const publicChecks = [
  "homepage and pinned CLI", "default npm executable", "npm preview executables",
  "quickstart", "contact form", "inquiry validation", "bug intake", "measurement", "registry scan",
  "workspace hub", "cloud API", "build cache", "session sign-in required", "billing sign-in required"
]
const privateChecks = [...publicChecks, "bug inbox", "inquiry inbox", "write error counters"]
const endpoints = {
  hub: "https://smithers.sh/api/health",
  cloudApi: "https://api.smithers.sh/api/health",
  sessions: "https://smithers.sh/api/cloud",
  billing: "https://smithers.sh/api/billing/account",
  cache: "https://build.smithers.sh/healthz",
  public: "https://ci.smithers.sh/api/status"
}
const count = n => Number.isSafeInteger(n) && n >= 0
const fresh = (at, now, limit = interval) => count(at) && at <= now && now - at < limit
const optional = async fn => {
  try { return await fn() } catch { return null }
}

// Keep remote text, exception messages, commands, authors and event details
// out of both the agent prompt and its persistent history.
export function probes(raw, now, internal = false) {
  if (!fresh(raw?.at, now) || !Array.isArray(raw.checks)) return null
  const checks = {}
  for (const name of internal ? privateChecks : publicChecks) {
    const matches = raw.checks.filter(row => row?.name === name)
    const row = matches[0]
    checks[name] = matches.length === 1 && [0, 1].includes(row.ok) && count(row.ms) && row.ms < interval
      ? { ok: row.ok === 1, ms: row.ms } : null
  }
  const report = { at: raw.at, checks }
  if (!internal) return { ...report, overall: ["passing", "degraded"].includes(raw.overall) ? raw.overall : null }
  const { queued, review, unmirrored, mailMode, sender } = raw
  const rejectedRows = Array.isArray(raw.statuses) ? raw.statuses.filter(row => ["rejected", "unauthorized"].includes(row?.status)) : []
  const rejected = rejectedRows.every(row => count(row.n)) ? rejectedRows.reduce((n, row) => n + row.n, 0) : null
  if ([queued, review, unmirrored, rejected].every(count) && review + rejected <= queued &&
      Array.isArray(raw.statuses) && new Set(rejectedRows.map(row => row.status)).size === rejectedRows.length && typeof mailMode === "string") {
    const validSender = sender && [sender.configured, sender.held, sender.verified].every(v => typeof v === "boolean") &&
      [sender.attempted, sender.accepted].every(count) && sender.accepted <= sender.attempted &&
      [sender.lastAttemptAt, sender.lastAcceptedAt, sender.oldestOutstandingAt].every(v => v === null || count(v) && v <= now)
    const r = raw.alertReceipts
    const validReceipts = r && validSender && [r.tracked, r.delivered, r.failed, r.unconfirmed].every(count) &&
      r.tracked === r.delivered + r.failed + r.unconfirmed && r.tracked <= sender.accepted &&
      typeof r.readDenied === "boolean" &&
      (r.unconfirmed ? count(r.oldestUnconfirmedAt) && r.oldestUnconfirmedAt <= raw.at : r.oldestUnconfirmedAt === null) &&
      (r.delivered ? count(r.lastDeliveryObservedAt) && r.lastDeliveryObservedAt <= raw.at : r.lastDeliveryObservedAt === null)
    const w = raw.waitlist
    const validWaitlist = w && [w.observed, w.batches, w.accepted, w.delivered, w.failed].every(count) &&
      w.batches <= w.observed && w.accepted <= w.observed && w.delivered + w.failed <= w.accepted &&
      (!w.accepted || w.batches > 0) &&
      (w.observed > w.delivered + w.failed
        ? count(w.oldestUnconfirmedAt) && w.oldestUnconfirmedAt <= raw.at : w.oldestUnconfirmedAt === null)
    // Older observers lack eligibility data. Preserve their outcomes without inventing a deadline.
    const unresolved = validWaitlist ? w.accepted - w.delivered - w.failed : 0
    const eligible = validWaitlist && validReceipts && r.source === "webhook" &&
      count(w.unverifiable) && w.unverifiable < unresolved && count(w.oldestTrackableAt) &&
      w.oldestTrackableAt >= w.oldestUnconfirmedAt && w.oldestTrackableAt <= raw.at &&
      raw.at - w.oldestTrackableAt < 86400000
    report.mail = { queued, review, rejected, unmirrored,
      waitlist: validWaitlist ? { observed: w.observed, batches: w.batches, accepted: w.accepted, delivered: w.delivered,
        firstObservedAt: w.observed && count(w.firstObservedAt) && w.firstObservedAt <= raw.at ? w.firstObservedAt : null,
        failed: w.failed, oldestUnconfirmedAt: w.oldestUnconfirmedAt, unverifiable: eligible ? w.unverifiable : unresolved,
        oldestTrackableAt: eligible ? w.oldestTrackableAt : null } : null,
      alertReceipts: validReceipts ? { source: ["api", "webhook"].includes(r.source) ? r.source : "unknown",
        tracked: r.tracked, delivered: r.delivered, failed: r.failed, unconfirmed: r.unconfirmed,
        oldestUnconfirmedAt: r.oldestUnconfirmedAt, lastDeliveryObservedAt: r.lastDeliveryObservedAt, readDenied: r.readDenied } : null,
      live: Boolean(validSender && sender.configured && !sender.held && sender.verified && sender.accepted > 0 && sender.lastAcceptedAt !== null),
      sender: validSender ? { configured: sender.configured, held: sender.held, verified: sender.verified,
        attempted: sender.attempted, accepted: sender.accepted, lastAttemptAt: sender.lastAttemptAt,
        lastAcceptedAt: sender.lastAcceptedAt, oldestOutstandingAt: sender.oldestOutstandingAt } : null }
  }
  const writes = raw.writeErrors
  const routeNames = ["inquiry", "invitation", "measurement"]
  if (fresh(writes?.at, now) && Array.isArray(writes.routes) && writes.routes.length === routeNames.length &&
      routeNames.every(route => writes.routes.filter(row => row?.route === route).length === 1) &&
      writes.routes.every(row => count(row.count) && (row.lastFailureAt === null && row.count === 0 ||
        count(row.lastFailureAt) && row.lastFailureAt <= now))) {
    const total = writes.routes.reduce((n, row) => n + row.count, 0)
    if (count(total)) {
      report.writeErrors = total
      report.writeRoutes = writes.routes.map(({ route, count, lastFailureAt }) => ({ route, count, lastFailureAt }))
    }
  }
  return report
}

export function deployment(raw, now) {
  const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
  const newest = raw?.result?.deployments?.[0]
  const at = Date.parse(newest?.created_on)
  if (!count(at) || at > now || !id.test(newest.id) || !Array.isArray(newest.versions)) return null
  const versions = []
  for (const v of newest.versions) {
    if (!id.test(v?.version_id) || !Number.isFinite(v.percentage) || v.percentage < 0 || v.percentage > 100) return null
    versions.push({ id: v.version_id, percent: v.percentage })
  }
  return Math.abs(versions.reduce((n, v) => n + v.percent, 0) - 100) < 0.001
    ? { id: newest.id, at, versions } : null
}

export function metrics(raw, workers) {
  if (raw?.errors?.length) return null
  const rows = raw?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
  if (!Array.isArray(rows) || rows.length >= 5000) return null
  return Object.fromEntries(roles.map(role => {
    const found = rows.filter(r => r?.dimensions?.scriptName === workers[role])
    const statuses = new Set()
    const total = { requests: 0, errors: 0, http5xx: 0, httpUnknown: 0 }
    for (const row of found) {
      const status = row.dimensions.httpResponseStatus
      const sum = row.sum
      if (!Number.isInteger(status) || !(status === 0 || status >= 100 && status <= 599) || statuses.has(status) ||
          !count(sum?.requests) || !count(sum.errors) || sum.errors > sum.requests) return [role, null]
      statuses.add(status)
      total.requests += sum.requests
      total.errors += sum.errors
      if (status >= 500) total.http5xx += sum.requests
      if (status === 0) total.httpUnknown += sum.requests
    }
    return [role, found.length && Object.values(total).every(count) ? total : null]
  }))
}

function send(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" })
}

async function decode(res, kv = false) {
  if (res.status !== 200 || (!kv && !res.headers.get("content-type")?.includes("application/json"))) {
    await res.body?.cancel()
    return { status: res.status, data: null, json: res.headers.get("content-type")?.includes("application/json") === true }
  }
  const body = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > 512_000) return { status: 200, data: null }
    body.push(chunk)
  }
  return { status: 200, data: JSON.parse(Buffer.concat(body).toString()), cacheContract: res.headers.get("smithers-cache-contract") }
}

export async function live(name, read = async url => decode(await send(url))) {
  const start = performance.now()
  const { status, data, json, cacheContract } = await read(endpoints[name])
  const ms = Math.round(performance.now() - start)
  if (name === "public") return probes(data, Date.now())
  const hub = data?.service === "smithers-sh"
  const matches = name === "hub" ? hub :
    name === "cache" ? !hub && cacheContract === "result-only-v1" :
    name === "cloudApi" && !hub && cacheContract == null
  const ok = name === "sessions" || name === "billing" ? status === 401 && json === true :
    status === 200 && data?.ok === true && matches
  return { ok, status, ms }
}

// Retain only the status code when the private heartbeat cannot be read.
// A successful HTTP response can still contain an expired or incomplete sample.
export async function heartbeatRead(read, clock = Date.now) {
  const response = await optional(read)
  const code = response?.status
  const observerStatus = Number.isInteger(code) && code >= 100 && code <= 599 ? code : null
  const observer = response ? await optional(async () => {
    const { data } = await decode(response, true)
    return observerStatus === 200 ? probes(data, clock(), true) : null
  }) : null
  return { observerStatus, observer }
}

async function cloud(config, dir, now) {
  const { account, workers, stream, wrangler } = config
  if (![account, stream].every(v => /^[a-f0-9]{32}$/.test(v)) || !isAbsolute(wrangler) ||
      !roles.every(role => /^[a-z0-9-]{1,63}$/.test(workers[role]))) return null
  // Resolve the operator's current login in memory. Never pass it on argv,
  // to git or diagnostics, to another host, or across redirects.
  const login = await execute(process.execPath, [wrangler, "auth", "token", "--json"], {
    cwd: dir, timeout: 12_000, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }
  })
  const { token } = JSON.parse(login.stdout)
  if (!token || typeof token !== "string") return null
  const providerResponse = (path, query) => send("https://api.cloudflare.com/client/v4/" + path, {
    method: query ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: query ? JSON.stringify({ query }) : undefined
  })
  const api = async (path, query) => (await decode(await providerResponse(path, query))).data
  const root = "accounts/" + account + "/"
  const from = now - 2 * interval
  const query = `{viewer{accounts(filter:{accountTag:"${account}"}){
    workersInvocationsAdaptive(limit:5000,filter:{datetime_geq:"${new Date(from).toISOString()}",
    datetime_lt:"${new Date(now).toISOString()}",scriptName_in:${JSON.stringify(roles.map(k => workers[k]))}}){
      dimensions{scriptName httpResponseStatus} sum{requests errors}
    }}}}`
  const [heartbeat, totals, deployments] = await Promise.all([
    heartbeatRead(() => providerResponse(root + "storage/kv/namespaces/" + stream + "/values/heartbeat")),
    optional(async () => metrics(await api("graphql", query), workers)),
    Promise.all(roles.map(async role => [role, await optional(async () =>
      deployment(await api(root + "workers/scripts/" + workers[role] + "/deployments"), Date.now()))]))
  ])
  return { ...heartbeat, from, totals, deployments: Object.fromEntries(deployments) }
}

async function commits() {
  const git = async (...args) => (await execute("git", args, {
    timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  })).stdout.trim()
  if (!/^(https:\/\/github.com\/|git@github.com:)smithersai\/smithers(\.git)?$/.test(await git("remote", "get-url", "origin"))) return null
  await git("fetch", "--no-tags", "--no-write-fetch-head", "origin", "main:refs/remotes/origin/main")
  const head = await git("rev-parse", "origin/main")
  const paths = ["apps/sh", "apps/mvp/worker/ci", "apps/mvp/worker/flows", "apps/ci-site", "packages/ci", "packages/smithers/build"]
  const log = await git("log", "-12", "--format=%x00%H %ct", "--name-only", head, "--", ...paths)
  return { head, recent: log.split("\0").slice(1).map(entry => {
    const [line, ...files] = entry.split("\n")
    const [sha, time] = line.split(" ")
    const areas = paths.filter(path => files.some(file => file.startsWith(path + "/")))
    return { sha, at: Number(time) * 1000, areas }
  }) }
}

// A producer writes only its completed synthetic run, never a planned tick.
export function canary(raw, now) {
  if (!fresh(raw?.at, now, 2 * interval) || ![true, false].includes(raw.ok) ||
      typeof raw.sha !== "string" || !/^[0-9a-f]{40}$/.test(raw.sha) || raw.checkoutSha !== raw.sha ||
      !Array.isArray(raw.steps) || !raw.steps.length ||
      raw.steps.length > 32 || raw.steps.some(v => typeof v !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(v)) ||
      new Set(raw.steps).size !== raw.steps.length || !Array.isArray(raw.completedSteps) ||
      raw.completedSteps.length !== raw.steps.length || !raw.steps.every(v => raw.completedSteps.includes(v)) ||
      !["success", "failure", "cancelled"].includes(raw.verdict) || raw.github?.sha !== raw.sha ||
      raw.github?.verdict !== raw.verdict || raw.ok !== (raw.verdict === "success")) return null
  return { at: raw.at, ok: raw.ok, sha: raw.sha, checkoutSha: raw.sha, steps: raw.steps, completedSteps: [...raw.steps], verdict: raw.verdict,
    github: { sha: raw.sha, verdict: raw.verdict } }
}

// Retry a failed provider bootstrap once inside this slot. Never retry
// individual probes to replace a real failure with a passing observation.
export async function providerRead(read, wait = () => new Promise(resolve => setTimeout(resolve, 1500))) {
  try {
    return { provider: await read(), providerReadAttempts: 1 }
  } catch {
    await wait()
    return { provider: await optional(read), providerReadAttempts: 2 }
  }
}

export async function observe(dir) {
  const at = Date.now()
  const read = name => JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"))
  const [source, providerResult, checks, hosted] = await Promise.all([
    optional(commits), providerRead(() => cloud(read("config"), dir, at)),
    Promise.all(Object.keys(endpoints).map(async name => [name, await optional(() => live(name))])),
    optional(() => canary(read("hosted"), at))
  ])
  return { at, source, ...providerResult, checks: Object.fromEntries(checks), hosted }
}

// Three-valued evidence. A failed probe stays open across missing samples.
// Loss of visibility is reported separately and never implies recovery.
export function assess(sample, previous = []) {
  const { provider, checks, hosted } = sample
  const flags = {}
  const check = (name, ok) => {
    flags["missing/" + name] = ok == null
    if (ok != null) flags[name] = !ok
  }
  flags["missing/main"] = !sample.source
  check("hosted", canary(hosted, sample.at)?.ok)
  for (const name of ["hub", "cloudApi", "sessions", "billing", "cache"]) {
    const row = checks[name]
    check(name, row?.ok)
    // An absolute objective cannot learn an outage into its baseline. Missing
    // or failed reads never establish either latency failure or recovery.
    const prior = previous[0]?.checks[name]
    if (row?.ok && prior?.ok) {
      if (row.ms > 1000 && prior.ms > 1000) flags["slow/" + name] = true
      else if (row.ms <= 1000 && prior.ms <= 1000) flags["slow/" + name] = false
    }
  }
  for (const role of roles) {
    flags["missing/deployment/" + role] = !provider?.deployments?.[role]
    const total = provider?.totals?.[role]
    check("errors/" + role, total?.requests ? total.errors === 0 : null)
    check("http5xx/" + role, total?.requests && count(total.http5xx) ? total.http5xx === 0 : null)
    // The observer has only a scheduled entry point, so status zero is expected.
    if (role !== "observer") check("http-outcome/" + role, total?.requests && count(total.httpUnknown) ? total.httpUnknown === 0 : null)
  }
  const observer = provider?.observer
  for (const [origin, report, names] of [["public", checks.public, publicChecks], ["private", observer, privateChecks]]) {
    flags["missing/" + origin] = !report
    if (!report) continue
    for (const name of names) check(origin + "/" + name, report.checks[name]?.ok)
  }
  const mail = observer?.mail
  flags["missing/mail"] = !mail
  if (mail) {
    flags["missing/sender"] = !mail.sender
    if (mail.sender) check("mail/oldest", mail.queued && mail.sender.oldestOutstandingAt == null
      ? null : !mail.queued || sample.at - mail.sender.oldestOutstandingAt < 2 * interval)
    if (mail.sender) {
      flags["mail/held"] = mail.sender.held || !mail.sender.configured
      flags["mail/unverified"] = !mail.sender.verified
      flags["missing/acceptance"] = mail.sender.accepted === 0 || mail.sender.lastAcceptedAt == null
    }
    const receipts = mail.alertReceipts
    flags["missing/alert-receipts"] = !receipts
    if (receipts) {
      flags["mail/delivery-failed"] = receipts.failed > 0
      // Preserve the API cooldown as history when signed events are the active source.
      flags["mail/read-denied"] = receipts.source !== "webhook" && receipts.readDenied
      flags["mail/unconfirmed"] = receipts.unconfirmed > 0 && sample.at - receipts.oldestUnconfirmedAt >= 2 * interval
    }
    const waitlist = mail.waitlist
    flags["missing/waitlist-notices"] = !waitlist
    if (waitlist) {
      flags["missing/waitlist-receipts"] = waitlist.unverifiable > 0
      flags["mail/waitlist-failed"] = waitlist.failed > 0
      flags["mail/waitlist-overdue"] = receipts?.source === "webhook" && count(waitlist.oldestTrackableAt) &&
        sample.at - waitlist.oldestTrackableAt >= 2 * interval
    }
    flags["mail/review"] = mail.review > 0
    flags["mail/rejected"] = mail.rejected > 0
    flags["mail/unmirrored"] = mail.unmirrored > 0
    if (mail.queued <= mail.review + mail.rejected) flags["mail/backlog"] = false
    else if (previous.length >= 2 && previous.slice(0, 2).every(p => {
      const prior = p.provider?.observer?.mail
      return prior && prior.queued > prior.review + prior.rejected
    })) flags["mail/backlog"] = true
  }
  check("write-errors", observer?.writeErrors == null ? null : observer.writeErrors === 0)
  if (checks.public) {
    const rows = Object.values(checks.public.checks)
    const expected = rows.some(row => row?.ok === false) ? "degraded" : "passing"
    flags["missing/public-verdict"] = checks.public.overall !== expected
  }
  return flags
}

// An older gap can coexist with a fresh signed delivery. Compare with the
// last usable sample so loss of telemetry or a terminal failure cannot close
// the deadline as a successful delivery.
function waitlistRecovered(mail, history) {
  if (mail?.alertReceipts?.source !== "webhook" || !mail.waitlist) return false
  const current = mail.waitlist
  for (const row of history) {
    const prior = row.provider?.observer?.mail?.waitlist
    if (!prior) continue
    return current.delivered > prior.delivered && current.failed <= prior.failed &&
      current.unverifiable <= prior.unverifiable
  }
  return false
}

export function record(db, sample) {
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS observations(slot INTEGER PRIMARY KEY, report TEXT); BEGIN IMMEDIATE")
  try {
    const slot = Math.floor(sample.at / interval)
    const last = db.prepare("SELECT slot,report FROM observations ORDER BY slot DESC LIMIT 13").all()
    if (last[0]?.slot >= slot) {
      db.exec("ROLLBACK")
      return { ...JSON.parse(last[0].report), skipped: last[0].slot === slot ? "duplicate" : "out-of-order" }
    }
    const history = last.map(row => JSON.parse(row.report))
    const previous = history[0]
    const contiguous = []
    let at = sample.at
    for (const prior of history) {
      if (Math.floor(at / interval) - Math.floor(prior.at / interval) !== 1) break
      contiguous.push(prior)
      at = prior.at
    }
    const flags = assess(sample, contiguous)
    const missedSlots = previous ? Math.max(0, slot - Math.floor(previous.at / interval) - 1) : 0
    flags["missing/collector"] = missedSlots > 0
    const open = { ...previous?.open }
    const opened = [], recovered = [], changed = []
    for (const [key, bad] of Object.entries(flags)) {
      if (bad && !open[key]) {
        open[key] = sample.at
        opened.push(key)
      } else if (!bad && open[key]) {
        if (key !== "mail/waitlist-overdue" || waitlistRecovered(sample.provider?.observer?.mail, history))
          recovered.push({ key, since: open[key] })
        delete open[key]
      }
    }
    const lastDeploy = { ...previous?.lastDeploy }
    for (const role of roles) {
      const next = sample.provider?.deployments?.[role]
      if (!next) continue
      if (lastDeploy[role] && lastDeploy[role].id !== next.id) changed.push({ role, before: lastDeploy[role], after: next })
      lastDeploy[role] = next
    }
    const gapMs = previous && sample.at - previous.at >= interval * 2 ? sample.at - previous.at : null
    // New failures within an already-open mail finding must remain actionable.
    const worsened = ["rejected", "review", "unmirrored"].filter(key => {
      const before = previous?.provider?.observer?.mail?.[key]
      return count(before) && sample.provider?.observer?.mail?.[key] > before
    }).map(key => "mail/" + key)
    const priorFailures = previous?.provider?.observer?.mail?.alertReceipts?.failed
    if (count(priorFailures) && sample.provider?.observer?.mail?.alertReceipts?.failed > priorFailures)
      worsened.push("mail/delivery-failed")
    const priorWaitlist = previous?.provider?.observer?.mail?.waitlist?.failed
    if (count(priorWaitlist) && sample.provider?.observer?.mail?.waitlist?.failed > priorWaitlist)
      worsened.push("mail/waitlist-failed")
    const report = { ...sample, gapMs, missedSlots, open, opened, recovered, worsened, changed, lastDeploy }
    db.prepare("INSERT INTO observations VALUES (?,?)").run(slot, JSON.stringify(report))
    db.prepare("DELETE FROM observations WHERE slot <= ?").run(slot - 2016)
    db.exec("COMMIT")
    return report
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

// Reading history must never present an old green report as current coverage.
export function latest(db, now = Date.now()) {
  const row = db.prepare("SELECT report FROM observations ORDER BY slot DESC LIMIT 1").get()
  if (!row) return { at: null, open: { "missing/collector": now }, stale: true }
  const report = JSON.parse(row.report)
  const stale = !fresh(report.at, now, 2 * interval)
  return { ...report, stale, open: { ...report.open, ...(stale ? { "missing/collector": report.at } : {}) } }
}

if (import.meta.main) {
  process.umask(0o077)
  const dir = join(homedir(), ".smithers", "ci-health")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, "history.sqlite"))
  try {
    if (process.argv[2] === "--latest") {
      db.exec("CREATE TABLE IF NOT EXISTS observations(slot INTEGER PRIMARY KEY, report TEXT)")
      const report = latest(db)
      console.log(JSON.stringify(report))
      if (Object.keys(report.open).length) process.exitCode = 1
    } else if (process.argv[2] === "--history") {
      const rows = db.prepare("SELECT report FROM observations ORDER BY slot DESC LIMIT 24").all()
      for (const row of rows) {
        const { at, source, open, recovered, changed, provider, checks, hosted, missedSlots, worsened, providerReadAttempts } = JSON.parse(row.report)
        console.log(JSON.stringify({ at, head: source?.head, open, recovered, changed, missedSlots, worsened, providerReadAttempts, totals: provider?.totals,
          observerStatus: provider?.observerStatus, mail: provider?.observer?.mail, hub: checks.hub, cloudApi: checks.cloudApi, sessions: checks.sessions, billing: checks.billing, cache: checks.cache, hosted }))
      }
    } else {
      const report = record(db, await observe(dir))
      console.log(JSON.stringify(report))
      if (report.skipped === "out-of-order") process.exitCode = 2
      else if (report.open && Object.keys(report.open).length) process.exitCode = 1
    }
  } finally {
    db.close()
  }
}
