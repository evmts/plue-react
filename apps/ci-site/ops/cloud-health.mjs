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
  "quickstart", "contact form", "inquiry validation", "bug intake", "measurement", "registry scan"
]
const privateChecks = [...publicChecks, "bug inbox", "inquiry inbox", "write error counters"]
const endpoints = {
  hub: "https://smithers.sh/api/health",
  sessions: "https://smithers.sh/api/cloud",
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
  const { queued, review, unmirrored, mailMode } = raw
  if ([queued, review, unmirrored].every(count) && review <= queued) {
    const rejected = raw.statuses?.find(row => row?.status === "rejected")?.n ?? 0
    if (count(rejected) && Array.isArray(raw.statuses) && typeof mailMode === "string") {
      report.mail = { queued, review, rejected, unmirrored, live: ["standard", "live"].includes(mailMode) }
    }
  }
  if (Array.isArray(raw.recent)) {
    report.writeErrors = raw.recent.filter(e => e?.kind === "incident" && typeof e.id === "string" &&
      e.id.startsWith("write:") && fresh(e.at, now, 3 * interval)).length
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
  if (!Array.isArray(rows)) return null
  return Object.fromEntries(roles.map(role => {
    const found = rows.filter(r => r?.dimensions?.scriptName === workers[role])
    const sum = found[0]?.sum
    return [role, found.length === 1 && count(sum?.requests) && count(sum.errors)
      ? { requests: sum.requests, errors: sum.errors } : null]
  }))
}

async function request(url, options = {}, kv = false) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" })
  if (res.status !== 200 || (!kv && !res.headers.get("content-type")?.includes("application/json"))) {
    await res.body?.cancel()
    return { status: res.status, data: null }
  }
  const body = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > 512_000) return { status: 200, data: null }
    body.push(chunk)
  }
  return { status: 200, data: JSON.parse(Buffer.concat(body).toString()) }
}

async function live(name) {
  const start = performance.now()
  const { status, data } = await request(endpoints[name])
  const ms = Math.round(performance.now() - start)
  if (name === "public") return probes(data, Date.now())
  const ok = name === "sessions" ? status === 401 :
    status === 200 && data?.ok === true && (name === "cache" || data.service === "smithers-sh")
  return { ok, status, ms }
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
  const api = async (path, query) => (await request("https://api.cloudflare.com/client/v4/" + path, {
    method: query ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: query ? JSON.stringify({ query }) : undefined
  }, path.endsWith("/values/heartbeat"))).data
  const root = "accounts/" + account + "/"
  const from = now - 2 * interval
  const query = `{viewer{accounts(filter:{accountTag:"${account}"}){
    workersInvocationsAdaptive(limit:100,filter:{datetime_geq:"${new Date(from).toISOString()}",
    datetime_lt:"${new Date(now).toISOString()}",scriptName_in:${JSON.stringify(roles.map(k => workers[k]))}}){
      dimensions{scriptName} sum{requests errors}
    }}}}`
  const [observer, totals, deployments] = await Promise.all([
    optional(async () => probes(await api(root + "storage/kv/namespaces/" + stream + "/values/heartbeat"), Date.now(), true)),
    optional(async () => metrics(await api("graphql", query), workers)),
    Promise.all(roles.map(async role => [role, await optional(async () =>
      deployment(await api(root + "workers/scripts/" + workers[role] + "/deployments"), Date.now()))]))
  ])
  return { observer, from, totals, deployments: Object.fromEntries(deployments) }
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
  if (!fresh(raw?.at, now, 2 * interval) || ![true, false].includes(raw.ok)) return null
  return { at: raw.at, ok: raw.ok }
}

export async function observe(dir) {
  const at = Date.now()
  const read = name => JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"))
  const [source, provider, checks, hosted] = await Promise.all([
    optional(commits), optional(() => cloud(read("config"), dir, at)),
    Promise.all(Object.keys(endpoints).map(async name => [name, await optional(() => live(name))])),
    optional(() => canary(read("hosted"), at))
  ])
  return { at, source, provider, checks: Object.fromEntries(checks), hosted }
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
  check("hosted", hosted?.ok)
  for (const name of ["hub", "sessions", "cache"]) {
    const row = checks[name]
    check(name, row?.ok)
    const history = previous.slice(0, 12).map(p => p.checks[name]).filter(p => p?.ok).map(p => p.ms).sort((a, b) => a - b)
    if (row?.ok && history.length >= 5) {
      const limit = Math.max(1000, history[Math.floor(history.length / 2)] * 3)
      flags["slow/" + name] = row.ms > limit && previous[0]?.checks[name]?.ms > limit
    }
  }
  for (const role of roles) {
    flags["missing/deployment/" + role] = !provider?.deployments[role]
    const total = provider?.totals?.[role]
    check("errors/" + role, total?.requests ? total.errors === 0 : null)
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
    flags["mail/held"] = !mail.live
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

export function record(db, sample) {
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS observations(slot INTEGER PRIMARY KEY, report TEXT); BEGIN IMMEDIATE")
  try {
    const slot = Math.floor(sample.at / interval)
    const last = db.prepare("SELECT slot,report FROM observations ORDER BY slot DESC LIMIT 13").all()
    if (last[0]?.slot >= slot) {
      db.exec("ROLLBACK")
      return { skipped: last[0].slot === slot ? "duplicate" : "out-of-order" }
    }
    const history = last.map(row => JSON.parse(row.report))
    const previous = history[0]
    const contiguous = []
    let at = sample.at
    for (const prior of history) {
      if (at - prior.at >= 2 * interval) break
      contiguous.push(prior)
      at = prior.at
    }
    const flags = assess(sample, contiguous)
    const open = { ...previous?.open }
    const opened = [], recovered = [], changed = []
    for (const [key, bad] of Object.entries(flags)) {
      if (bad && !open[key]) {
        open[key] = sample.at
        opened.push(key)
      } else if (!bad && open[key]) {
        recovered.push({ key, since: open[key] })
        delete open[key]
      }
    }
    const lastDeploy = { ...previous?.lastDeploy }
    for (const role of roles) {
      const next = sample.provider?.deployments[role]
      if (!next) continue
      if (lastDeploy[role] && lastDeploy[role].id !== next.id) changed.push({ role, before: lastDeploy[role], after: next })
      lastDeploy[role] = next
    }
    const gapMs = previous && sample.at - previous.at >= interval * 2 ? sample.at - previous.at : null
    const report = { ...sample, gapMs, open, opened, recovered, changed, lastDeploy }
    db.prepare("INSERT INTO observations VALUES (?,?)").run(slot, JSON.stringify(report))
    db.prepare("DELETE FROM observations WHERE slot <= ?").run(slot - 2016)
    db.exec("COMMIT")
    return report
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

if (import.meta.main) {
  process.umask(0o077)
  const dir = join(homedir(), ".smithers", "ci-health")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, "history.sqlite"))
  try {
    if (process.argv[2] === "--latest") {
      console.log(db.prepare("SELECT report FROM observations ORDER BY slot DESC LIMIT 1").get()?.report ?? "null")
    } else if (process.argv[2] === "--history") {
      const rows = db.prepare("SELECT report FROM observations ORDER BY slot DESC LIMIT 24").all()
      for (const row of rows) {
        const { at, source, open, recovered, changed, provider, checks, hosted } = JSON.parse(row.report)
        console.log(JSON.stringify({ at, head: source?.head, open, recovered, changed, totals: provider?.totals,
          mail: provider?.observer?.mail, hub: checks.hub, cache: checks.cache, hosted }))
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
