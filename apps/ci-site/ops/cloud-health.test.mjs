import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { assess, canary, deployment, metrics, probes, record } from "./cloud-health.mjs"

const start = Date.parse("2026-12-18T05:00Z")
const step = 300_000
const roles = ["web", "hub", "dispatch", "cache", "site", "observer"]
const id = "9b45e3b4-5fe4-4adc-b5a4-680a529ec481"
const checks = [
  "homepage and pinned CLI", "default npm executable", "npm preview executables", "quickstart",
  "contact form", "inquiry validation", "bug intake", "measurement", "registry scan",
  "bug inbox", "inquiry inbox", "write error counters"
].map(name => ({ name, ok: 1, ms: 40 }))

function sample(i = 0) {
  const at = start + i * step
  const reply = { at, checks, overall: "passing", mailMode: "live", queued: 0, review: 0, unmirrored: 0, statuses: [], recent: [] }
  return {
    at, source: { head: "a".repeat(40) }, hosted: canary({ at, ok: true }, at),
    checks: {
      public: probes(reply, at), hub: { ok: true, ms: 110 }, sessions: { ok: true, ms: 60 }, cache: { ok: true, ms: 250 }
    },
    provider: {
      observer: probes(reply, at, true),
      deployments: Object.fromEntries(roles.map(role => [role, { at: start, id }])),
      totals: Object.fromEntries(roles.map(role => [role, { requests: 40, errors: 0 }]))
    }
  }
}

function memory(t) {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  return db
}

test("an HTTP success cannot hide stale, future, partial or duplicate samples", () => {
  for (const at of [start - step, start + 1, null, "today"]) assert.equal(probes({ at, checks }, start), null)
  const report = probes({ at: start, checks: [...checks, checks[0], { name: "private", ok: 1, ms: 9 }] }, start)
  assert.equal(report.checks[checks[0].name], null)
  assert.equal(Object.keys(report.checks).length, 9)
  assert.equal(report.overall, null)
  const partial = probes({ at: start - step + 1, checks: [{ name: "measurement", ok: "1", ms: -1 }] }, start)
  assert.equal(partial.checks.measurement, null)
  assert.equal(canary({ at: start, ok: "true" }, start), null)
  assert.equal(canary({ at: start - 2 * step, ok: true }, start), null)
  assert.deepEqual(canary({ at: start, ok: false, text: "private" }, start), { at: start, ok: false })
})

test("only closed aggregates and deployment traffic weights survive projection", () => {
  const raw = {
    at: start, queued: 5, review: 2, unmirrored: 1, mailMode: "held", checks, current: "secret",
    statuses: [{ status: "rejected", n: 3 }], recent: [{ id: "write:secret", kind: "incident", at: start, detail: "secret" }]
  }
  const heartbeat = probes(raw, start, true)
  assert.equal(heartbeat.writeErrors, 1)
  assert.equal(heartbeat.mail.rejected, 3)
  assert.equal(heartbeat.mail.live, false)
  assert.doesNotMatch(JSON.stringify(heartbeat), /secret/)
  const row = { id, created_on: new Date(start).toISOString(), author_email: "secret", versions: [{ version_id: id, percentage: 100 }] }
  const data = { result: { deployments: [row] } }
  assert.deepEqual(deployment(data, start), { id, at: start, versions: [{ id, percent: 100 }] })
  assert.equal(deployment(data, start - 1), null)
  row.versions[0].percentage = 50
  assert.equal(deployment(data, start), null)
  row.versions.push({ version_id: "secret", percentage: 50 })
  assert.equal(deployment(data, start), null)
  const sums = [{ dimensions: { scriptName: "web" }, sum: { requests: 4, errors: 1, secret: 4 } }]
  const query = { data: { viewer: { accounts: [{ workersInvocationsAdaptive: sums }] } } }
  const totals = metrics(query, { web: "web" })
  assert.deepEqual(totals.web, { requests: 4, errors: 1 })
  assert.equal(totals.hub, null)
  assert.equal(metrics({ ...query, errors: [{}] }, {}), null)
})

test("real SQLite keeps incidents across a blind interval and only recovers on a positive sample", t => {
  const db = memory(t)
  const bad = sample()
  bad.hosted.ok = false
  bad.provider.totals.hub.errors = 1
  assert.deepEqual(record(db, bad).opened.sort(), ["errors/hub", "hosted"])
  assert.deepEqual(record(db, sample()), { skipped: "duplicate" })
  assert.deepEqual(record(db, sample(-1)), { skipped: "out-of-order" })
  const blind = record(db, { ...sample(2), hosted: null, provider: null, source: null })
  assert.equal(blind.gapMs, 2 * step)
  assert.equal(blind.lastDeploy.web.id, id)
  assert.equal(blind.open.hosted, start)
  assert.ok(blind.open["missing/main"])
  assert.deepEqual(blind.recovered, [])
  const after = sample(3)
  after.provider.deployments.cache.id = "new"
  const recovered = record(db, after)
  assert.ok(recovered.recovered.some(r => r.key === "errors/hub" && r.since === start))
  assert.equal(recovered.changed[0].role, "cache")
  assert.deepEqual(recovered.open, {})
  const next = record(db, sample(2019))
  assert.deepEqual(next.recovered, [])
  assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 1)
})

test("flag sustained latency, stalled delivery and gaps independently from Worker errors", () => {
  const past = Array.from({ length: 8 }, (_, i) => sample(-1 - i))
  const current = sample()
  current.checks.cache.ms = 2200
  assert.equal(assess(current, past)["slow/cache"], false)
  past[0].checks.cache.ms = 1900
  for (const s of [current, ...past]) s.provider.observer.mail.queued = 3
  current.provider.totals.hub.requests = 0
  current.provider.observer.mail.review = 1
  current.checks.public.checks.measurement.ok = false
  const flags = assess(current, past)
  for (const name of ["slow/cache", "missing/errors/hub", "mail/review", "mail/backlog",
    "public/measurement", "missing/public-verdict"]) assert.equal(flags[name], true, name)
  assert.equal(flags["errors/hub"], undefined)
  assert.equal(flags["errors/cache"], false)
})

test("an uninterrupted week keeps 2,016 observations and deduplicates repeat failures", t => {
  const db = memory(t)
  const began = performance.now()
  for (let i = 0; i <= 2016; i++) {
    const current = sample(i)
    current.checks.sessions.ok = false
    const report = record(db, current)
    assert.deepEqual(report.opened, i ? [] : ["sessions"])
    assert.equal(report.open.sessions, start)
  }
  assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 2016)
  t.diagnostic("2,017 synthetic reviews in local SQLite took " + Math.round(performance.now() - began) + " ms")
})
