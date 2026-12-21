import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { assess, canary, deployment, heartbeatRead, live, metrics, probes, record, latest, providerRead } from "./cloud-health.mjs"

const start = Date.parse("2026-12-18T05:00Z")
const step = 300_000
const roles = ["web", "hub", "dispatch", "cache", "site", "observer"]
const id = "9b45e3b4-5fe4-4adc-b5a4-680a529ec481"
const checks = [
  "homepage and pinned CLI", "default npm executable", "npm preview executables", "quickstart",
  "contact form", "inquiry validation", "bug intake", "measurement", "registry scan",
  "workspace hub", "cloud API", "build cache", "session sign-in required", "billing sign-in required",
  "bug inbox", "inquiry inbox", "write error counters"
].map(name => ({ name, ok: 1, ms: 40 }))

function receipt(at = start, ok = true) {
  return { at, ok, sha: "a".repeat(40), checkoutSha: "a".repeat(40), steps: ["build", "test"], completedSteps: ["build", "test"],
    verdict: ok ? "success" : "failure", github: { sha: "a".repeat(40), verdict: ok ? "success" : "failure" } }
}

function sample(i = 0) {
  const at = start + i * step
  const reply = { at, checks, overall: "passing", mailMode: "live", queued: 0, review: 0, unmirrored: 0, statuses: [], sender: { configured: true, held: false, verified: true, attempted: 1, accepted: 1,
    lastAttemptAt: at, lastAcceptedAt: at, oldestOutstandingAt: null },
    waitlist: { observed: 0, batches: 0, accepted: 0, delivered: 0, failed: 0, oldestUnconfirmedAt: null },
    alertReceipts: { tracked: 0, delivered: 0, failed: 0, unconfirmed: 0,
      oldestUnconfirmedAt: null, lastDeliveryObservedAt: null, readDenied: false },
    writeErrors: { at, routes: ["inquiry", "invitation", "measurement"].map(route => ({ route, count: 0, lastFailureAt: null })) } }
  return {
    at, source: { head: "a".repeat(40) }, hosted: canary(receipt(at), at),
    checks: {
      public: probes(reply, at), cloudApi: { ok: true, ms: 120 }, hub: { ok: true, ms: 110 }, sessions: { ok: true, ms: 60 }, billing: { ok: true, ms: 65 }, cache: { ok: true, ms: 250 }
    },
    provider: {
      observer: probes(reply, at, true),
      deployments: Object.fromEntries(roles.map(role => [role, { at: start, id }])),
      totals: Object.fromEntries(roles.map(role => [role, { requests: 40, errors: 0, http5xx: 0, httpUnknown: 0 }]))
    }
  }
}

function memory(t) {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  return db
}

test("heartbeat access failures retain only their HTTP status and never imply delivery", async () => {
  const data = { at: start, checks, privateText: "do-not-retain" }
  for (const status of [401, 403, 404, 429, 503, "401", 600, -1]) {
    const read = async () => [401, 403, 404, 429, 503].includes(status)
      ? Response.json(data, { status }) : { status, data }
    const value = await heartbeatRead(read, () => start)
    assert.deepEqual(value, { observerStatus: [401, 403, 404, 429, 503].includes(status) ? status : null, observer: null })
  }
  assert.deepEqual(await heartbeatRead(async () => { throw Error("do-not-retain") }), {
    observerStatus: null, observer: null
  })
  for (const body of [null, "", "{broken", "x".repeat(512_001)]) {
    assert.deepEqual(await heartbeatRead(async () => new Response(body)), { observerStatus: 200, observer: null })
  }
  const read = async () => new Response(JSON.stringify(data))
  assert.deepEqual(await heartbeatRead(read, () => start + step), { observerStatus: 200, observer: null })
  const current = await heartbeatRead(read, () => start)
  assert.equal(current.observerStatus, 200)
  assert.equal(current.observer.at, start)
  assert.doesNotMatch(JSON.stringify(current), /do-not-retain/)
})

test("an HTTP success cannot hide stale, future, partial or duplicate samples", () => {
  for (const at of [start - step, start + 1, null, "today"]) assert.equal(probes({ at, checks }, start), null)
  const report = probes({ at: start, checks: [...checks, checks[0], { name: "private", ok: 1, ms: 9 }] }, start)
  assert.equal(report.checks[checks[0].name], null)
  assert.equal(Object.keys(report.checks).length, 14)
  assert.equal(report.overall, null)
  const partial = probes({ at: start - step + 1, checks: [{ name: "measurement", ok: "1", ms: -1 }] }, start)
  assert.equal(partial.checks.measurement, null)
  assert.equal(canary({ at: start, ok: "true" }, start), null)
  assert.equal(canary({ at: start - 2 * step, ok: true }, start), null)
  assert.deepEqual(canary({ ...receipt(start, false), text: "private" }, start), receipt(start, false))
})

test("only closed aggregates and deployment traffic weights survive projection", () => {
  const raw = {
    at: start, queued: 5, review: 2, unmirrored: 1, mailMode: "held", checks, current: "secret",
    writeErrors: { at: start, routes: ["inquiry", "invitation", "measurement"].map((route, i) => ({ route, count: i === 0 ? 1 : 0, lastFailureAt: i === 0 ? start : null })) },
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
  const sums = [{ dimensions: { scriptName: "web", httpResponseStatus: 503 }, sum: { requests: 4, errors: 1, secret: 4 } }]
  const query = { data: { viewer: { accounts: [{ workersInvocationsAdaptive: sums }] } } }
  const totals = metrics(query, { web: "web" })
  assert.deepEqual(totals.web, { requests: 4, errors: 1, http5xx: 4, httpUnknown: 0 })
  assert.equal(totals.hub, null)
  assert.equal(metrics({ ...query, errors: [{}] }, {}), null)
})

test("real SQLite keeps incidents across a blind interval and only recovers on a positive sample", t => {
  const db = memory(t)
  const bad = sample()
  bad.hosted = receipt(bad.at, false)
  bad.provider.totals.hub.errors = 1
  assert.deepEqual(record(db, bad).opened.sort(), ["errors/hub", "hosted"])
  assert.equal(record(db, sample()).skipped, "duplicate")
  assert.equal(record(db, sample(-1)).skipped, "out-of-order")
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
  assert.equal(assess(current, past)["slow/cache"], undefined)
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


test("flat slow reads never recover and two healthy reads close the incident", t => {
  const db = memory(t)
  for (let i = 0; i < 12; i++) record(db, sample(i))
  for (let i = 12; i < 30; i++) {
    const next = sample(i)
    next.checks.hub.ms = 4000
    const report = record(db, next)
    if (i > 12) assert.ok(report.open["slow/hub"])
    assert.ok(!report.recovered.some(row => row.key === "slow/hub"))
  }
  assert.ok(record(db, sample(30)).open["slow/hub"])
  assert.ok(!record(db, sample(31)).open["slow/hub"])
})

test("UTC gaps, duplicate verdicts and stale latest reads remain actionable", t => {
  const db = memory(t)
  const first = sample()
  first.at += 30_000
  first.checks.hub.ok = false
  record(db, first)
  const duplicate = record(db, sample())
  assert.equal(duplicate.skipped, "duplicate")
  assert.ok(duplicate.open.hub)
  const gap = record(db, sample(2))
  assert.equal(gap.missedSlots, 1)
  assert.ok(gap.open["missing/collector"])
  assert.equal(latest(db, sample(2).at).stale, false)
  assert.ok(latest(db, sample(4).at).open["missing/collector"])
  assert.ok(latest(db, sample(1).at).open["missing/collector"])
})

test("hosted evidence requires terminal steps, exact SHA and matching publication", () => {
  for (const change of [{ sha: "bad" }, { checkoutSha: "b".repeat(40) }, { completedSteps: ["build"] }, { github: { sha: "b".repeat(40), verdict: "success" } },
    { verdict: "pending" }, { ok: false }, { at: start + 1 }, { at: start - 2 * step }]) {
    assert.equal(canary({ ...receipt(), ...change }, start), null)
  }
  assert.equal(canary({ at: start, ok: true }, start), null)
  const current = sample()
  current.hosted = receipt(start - 2 * step)
  assert.equal(assess(current)["missing/hosted"], true)
})

test("mail needs sender evidence and new rejections remain visible in an open finding", t => {
  const db = memory(t)
  const first = sample()
  first.provider.observer.mail.rejected = 1
  first.provider.observer.mail.queued = 1
  record(db, first)
  const next = sample(1)
  next.provider.observer.mail.rejected = 2
  next.provider.observer.mail.queued = 2
  const report = record(db, next)
  assert.deepEqual(report.worsened, ["mail/rejected"])
  assert.equal(report.open["mail/rejected"], start)
  const raw = { at: start, checks, queued: 0, review: 0, unmirrored: 0, statuses: [], mailMode: "standard" }
  assert.equal(probes(raw, start, true).mail.live, false)
  assert.equal(probes(raw, start, true).mail.sender, null)
  for (const change of [{ configured: false }, { verified: false }, { held: true }, { lastAcceptedAt: start + 1 }]) {
    const sender = { ...sample().provider.observer.mail.sender, ...change }
    assert.equal(probes({ ...raw, sender }, start, true).mail.live, false)
  }
})

test("write totals survive event bursts while stale and malformed counters stay unknown", () => {
  const raw = { at: start, checks, recent: Array.from({ length: 50 }, () => ({ kind: "receipt" })),
    writeErrors: { at: start, routes: ["inquiry", "invitation", "measurement"].map(route => ({ route, count: 21, lastFailureAt: start })) } }
  assert.equal(probes(raw, start, true).writeErrors, 63)
  for (const change of [{ at: start - step }, { at: start + 1 }, { routes: [] }]) {
    assert.equal(probes({ ...raw, writeErrors: { ...raw.writeErrors, ...change } }, start, true).writeErrors, undefined)
  }
  assert.equal(probes({ at: start, checks, recent: [] }, start, true).writeErrors, undefined)
})

test("HTTP 5xx, invocation failures and unknown HTTP outcomes stay separate bounded totals", () => {
  const rows = [200, 503, 0].map(httpResponseStatus => ({ dimensions: { scriptName: "web", httpResponseStatus },
    sum: { requests: 3, errors: httpResponseStatus === 0 ? 1 : 0 } }))
  const raw = rows => ({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } })
  const totals = metrics(raw(rows), { web: "web" })
  assert.deepEqual(totals.web, { requests: 9, errors: 1, http5xx: 3, httpUnknown: 3 })
  assert.equal(metrics(raw([...rows, rows[0]]), { web: "web" }).web, null)
  assert.equal(metrics(raw([{ ...rows[0], dimensions: { scriptName: "web", httpResponseStatus: 999 } }]), { web: "web" }).web, null)
  assert.equal(metrics(raw(Array(5000).fill(rows[0])), { web: "web" }), null)
  const current = sample()
  current.provider.totals.web = totals.web
  const flags = assess(current)
  for (const key of ["errors/web", "http5xx/web", "http-outcome/web"]) assert.equal(flags[key], true)
})


test("malformed mail status collections stay unknown and old unauthorized rows count as refusal", () => {
  const base = { at: start, checks, queued: 2, review: 0, unmirrored: 0, mailMode: "standard" }
  assert.equal(probes({ ...base, statuses: {} }, start, true).mail, undefined)
  assert.equal(probes({ ...base, statuses: [{ status: "unauthorized", n: 2 }] }, start, true).mail.rejected, 2)
  assert.equal(probes({ ...base, statuses: [{ status: "rejected", n: 1 }, { status: "rejected", n: 1 }] }, start, true).mail, undefined)
})

test("the live reader checks the actual cache header without returning it", async t => {
  let contract = "result-only-v1"
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "error")
    return Response.json({ ok: true }, {
      headers: contract ? { "Smithers-Cache-Contract": contract } : {}
    })
  })
  for (const [value, api, cache] of [["result-only-v1", false, true], ["private-fragment", false, false], ["", true, false]]) {
    contract = value
    for (const [key, expected] of [["cloudApi", api], ["cache", cache]]) {
      const result = await live(key)
      assert.equal(result.ok, expected)
      assert.deepEqual(Object.keys(result).sort(), ["ms", "ok", "status"])
    }
  }
})

test("Cloud checks match the canary contract and reject sign-in redirects or HTML errors", async () => {
  const probe = (name, response) => live(name, async () => response)
  const plain = { status: 200, data: { ok: true } }
  assert.equal((await probe("cloudApi", plain)).ok, true)
  assert.equal((await probe("cloudApi", { ...plain, status: 502 })).ok, false)
  const hub = { ...plain, data: { ok: true, service: "smithers-sh" } }
  const cache = { ...plain, cacheContract: "result-only-v1" }
  assert.equal((await probe("cloudApi", hub)).ok, false)
  assert.equal((await probe("cloudApi", cache)).ok, false)
  assert.equal((await probe("cache", plain)).ok, false)
  assert.equal((await probe("cache", hub)).ok, false)
  assert.equal((await probe("cache", { ...cache, cacheContract: "other" })).ok, false)
  assert.equal((await probe("cache", cache)).ok, true)
  assert.equal((await probe("hub", plain)).ok, false)
  assert.equal((await probe("hub", { status: 200, data: { ok: true, service: "smithers-sh" } })).ok, true)
  for (const name of ["billing", "sessions"]) {
    for (const status of [200, 302, 401, 403, 502]) {
      for (const json of [true, false]) {
        assert.equal((await probe(name, { status, json })).ok, status === 401 && json)
      }
    }
  }
})

test("a healthy Hub cannot mask the API and cron ticks do not have HTTP responses", () => {
  const current = sample()
  current.checks.billing = { ok: false, status: 503, ms: 120 }
  current.checks.cloudApi = { ok: false, status: 502, ms: 88 }
  current.provider.totals.observer.httpUnknown = 40
  const flags = assess(current)
  assert.equal(flags.cloudApi, true)
  assert.equal(flags.billing, true)
  assert.equal(flags.sessions, false)
  assert.equal(flags.hub, false)
  assert.equal(flags["http-outcome/observer"], undefined)
  assert.equal(flags["errors/observer"], false)
})

test("hosted smoke publishes only matching checkout, passed steps and exact GitHub result", async t => {
  const { writeHostedReceipt } = await import("../../mvp/e2e/hosted-receipt.ts")
  const { mkdtempSync, readFileSync, rmSync, statSync, readdirSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "ci-proof-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const calls = ["lint", "test"].flatMap(job => ["checkout", "step", "step"].map(call =>
    ({ job, call, outcome: call === "checkout" ? "exact" : "passed", private: "must-never-appear" })))
  const sha = "a".repeat(40)
  const published = { sha, statuses: [{ context: "smithers/ci", state: "success", description: "Passed" }] }
  for (const invalid of [calls.slice(1), [...calls, calls[0]], calls.map((c,i) => i ? c : { ...c, outcome: "refused" }),
    calls.map((c,i) => i === 2 ? { ...c, outcome: "failed" } : c), calls.map(c => ({ ...c, job: "lint" }))])
    assert.throws(() => writeHostedReceipt(sha, invalid, published, dir))
  for (const invalid of [{ ...published, sha: "c".repeat(40) }, { sha, statuses: [] },
    { sha, statuses: [{ ...published.statuses[0], state: "pending" }] }])
    assert.throws(() => writeHostedReceipt(sha, calls, invalid, dir))
  assert.deepEqual(readdirSync(dir), [])
  writeHostedReceipt(sha, calls, published, dir)
  const path = join(dir, "hosted.json")
  const raw = readFileSync(path, "utf8")
  assert.doesNotMatch(raw, /must-never-appear/)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const result = canary(JSON.parse(raw), Date.now())
  assert.equal(result.ok, true)
  assert.equal(result.completedSteps.length, 4)
  assert.equal(canary(result, result.at + 600000), null)
})

test("unknown provider acceptance time does not label a verified active sender held", () => {
  const current = sample()
  current.provider.observer.mail.sender.lastAcceptedAt = null
  current.provider.observer.mail.live = false
  const flags = assess(current)
  assert.equal(flags["missing/acceptance"], true)
  assert.equal(flags["mail/held"], false)
  assert.equal(flags["mail/unverified"], false)
})

test("only provider startup exceptions retry once, without exposing credentials or masking failed probes", async () => {
  let attempts = 0
  let waits = 0
  const wait = async () => { waits++ }
  const partial = { observer: null, totals: { errors: 8 } }
  const retried = await providerRead(async () => {
    if (++attempts === 1) throw Error("private detail")
    return partial
  }, wait)
  assert.deepEqual(retried, { provider: partial, providerReadAttempts: 2 })
  assert.equal(waits, 1)
  assert.deepEqual(await providerRead(async () => partial, wait), { provider: partial, providerReadAttempts: 1 })
  assert.equal(waits, 1)
  const missing = await providerRead(async () => { attempts++; throw Error("private detail") }, wait)
  assert.deepEqual(missing, { provider: null, providerReadAttempts: 2 })
  assert.equal(attempts, 4)
  assert.equal(waits, 2)
})

test("alert receipts keep unknown reads open and expose fresh delivery failures without provider identifiers", t => {
  const db = memory(t)
  const r = { tracked: 1, delivered: 0, failed: 0, unconfirmed: 1, readDenied: true,
    oldestUnconfirmedAt: start, lastDeliveryObservedAt: null, provider: "private" }
  const raw = { at: start, checks, ...sample().provider.observer.mail, statuses: [], mailMode: "live", alertReceipts: r }
  assert.doesNotMatch(JSON.stringify(probes(raw, start, true).mail), /private/)
  for (const bad of [{ delivered: 1 }, { tracked: 0 }, { oldestUnconfirmedAt: start + 1 }, { readDenied: 1 }]) {
    assert.equal(probes({ ...raw, alertReceipts: { ...r, ...bad } }, start, true).mail.alertReceipts, null)
  }
  const current = sample(2)
  current.provider.observer.mail.alertReceipts = r
  assert.equal(assess(current)["mail/unconfirmed"], true)
  assert.equal(assess(current)["mail/read-denied"], true)
  for (const i of [1, 2]) {
    const next = sample(i)
    next.provider.observer.mail.alertReceipts = { ...r, failed: i, tracked: i, unconfirmed: 0, oldestUnconfirmedAt: null }
    record(db, next)
  }
  const blind = sample(3)
  assert.deepEqual(latest(db, sample(2).at).worsened, ["mail/delivery-failed"])
  blind.provider.observer.mail.alertReceipts = null
  const report = record(db, blind)
  assert.ok(report.open["missing/alert-receipts"])
  assert.ok(report.open["mail/delivery-failed"])
})

test("unknown, overdue and failed waitlist notices stay separate from the active receipt source", t => {
  const db = memory(t)
  const { mail } = sample().provider.observer
  const waitlist = { observed: 3, accepted: 3, batches: 2, delivered: 1, failed: 1, oldestUnconfirmedAt: start,
    firstObservedAt: start, unverifiable: 0, oldestTrackableAt: start }
  const raw = { at: start, checks, ...mail, mailMode: "live", statuses: [], waitlist: { ...waitlist, recipient: "never-copy" },
    alertReceipts: { ...mail.alertReceipts, source: "webhook", readDenied: true } }
  const read = (i, delta = {}) => {
    const value = sample(i)
    value.provider.observer = probes({ ...raw, at: value.at, ...delta }, value.at, true)
    return value
  }
  assert.doesNotMatch(JSON.stringify(read(0)), /never-copy/)
  assert.equal(assess(read(0))["mail/read-denied"], false)
  assert.equal(assess(read(0, { alertReceipts: { ...raw.alertReceipts, source: "api" } }))["mail/read-denied"], true)
  assert.equal(assess(read(0))["mail/waitlist-overdue"], false)
  assert.equal(assess(read(2))["mail/waitlist-overdue"], true)
  for (const delta of [{ observed: 1 }, { batches: 4 }, { accepted: 1 }, { delivered: 3 },
    { oldestUnconfirmedAt: null }, { oldestUnconfirmedAt: start + 1 }]) {
    assert.equal(read(0, { waitlist: { ...waitlist, ...delta } }).provider.observer.mail.waitlist, null)
  }
  record(db, read(2))
  const worse = record(db, read(3, { waitlist: { ...waitlist, delivered: 0, failed: 2 } }))
  assert.ok(worse.worsened.includes("mail/waitlist-failed"))
  const blind = record(db, read(4, { waitlist: null }))
  assert.ok(blind.open["mail/waitlist-failed"])
  assert.ok(blind.open["mail/waitlist-overdue"])
  assert.ok(blind.open["missing/waitlist-notices"])
})

test("only an eligible webhook notice expires its deadline, with no false recovery on a source change", t => {
  const db = memory(t)
  const overdue = "mail/waitlist-overdue"
  const make = (i, source, changes = {}) => {
    const value = sample(i)
    const { mail } = value.provider.observer
    const waitlist = { observed: 4, batches: 3, accepted: 4, delivered: 1, failed: 1, firstObservedAt: start,
      oldestUnconfirmedAt: start, oldestTrackableAt: start + step, unverifiable: 1, ...changes }
    value.provider.observer = probes({ at: value.at, checks, ...mail, mailMode: "live", statuses: [], waitlist,
      alertReceipts: { ...mail.alertReceipts, source } }, value.at, true)
    return value
  }
  assert.equal(assess(make(2, "webhook"))[overdue], false)
  assert.equal(assess(make(3, "webhook"))[overdue], true)
  for (const sample of [make(3, "api"), make(3, "unknown"), make(3, "webhook", { unverifiable: 2, oldestTrackableAt: null }),
    make(3, "webhook", { unverifiable: undefined, oldestTrackableAt: undefined }),
    make(289, "webhook"), make(3, "webhook", { oldestTrackableAt: start + 4 * step })]) {
    const mail = sample.provider.observer.mail
    assert.equal(assess(sample)[overdue], false)
    assert.equal(assess(sample)["mail/waitlist-failed"], true)
    assert.equal(mail.waitlist.unverifiable, 2)
    assert.equal(mail.waitlist.oldestUnconfirmedAt, start)
    assert.equal(mail.waitlist.delivered, 1)
  }
  assert.ok(record(db, make(3, "webhook")).open[overdue])
  const api = record(db, make(4, "api"))
  assert.ok(api.open["mail/waitlist-failed"])
  assert.equal(api.open[overdue], undefined)
  assert.equal(api.recovered.some(item => item.key === overdue), false)
})

function mixedWaitlist(i, changes = {}, source = "webhook") {
  const value = sample(i)
  const { mail } = value.provider.observer
  const waitlist = { observed: 2, batches: 2, accepted: 2, delivered: 0, failed: 0,
    firstObservedAt: start, oldestUnconfirmedAt: start, oldestTrackableAt: start + step, unverifiable: 1, ...changes }
  value.provider.observer = probes({ at: value.at, checks, ...mail, mailMode: "live", statuses: [], waitlist,
    alertReceipts: { ...mail.alertReceipts, source } }, value.at, true)
  return value
}

test("an older unverifiable notice does not hide a separate webhook delivery recovery", t => {
  const db = memory(t)
  const overdue = "mail/waitlist-overdue"
  const gap = "missing/waitlist-receipts"
  const first = record(db, mixedWaitlist(3))
  const delivered = { delivered: 1, oldestTrackableAt: null }
  const next = record(db, mixedWaitlist(4, delivered))
  assert.deepEqual(next.recovered.filter(r => r.key === overdue), [{ key: overdue, since: first.at }])
  assert.equal(next.open[overdue], undefined)
  assert.equal(first.open[gap], first.at)
  assert.equal(next.open[gap], first.at)
  const stable = record(db, mixedWaitlist(5, delivered))
  assert.equal(stable.open[gap], first.at)
  assert.deepEqual([stable.opened, stable.recovered, stable.worsened], [[], [], []])
})

test("unverifiable receipts open one coverage gap and never turn expiry, source loss or failure into recovery", t => {
  const gap = "missing/waitlist-receipts"
  const overdue = "mail/waitlist-overdue"
  for (const next of [mixedWaitlist(289), mixedWaitlist(4, {}, "api"),
    mixedWaitlist(4, { oldestTrackableAt: null, unverifiable: undefined }),
    mixedWaitlist(4, { oldestTrackableAt: null, failed: 1 })]) {
    const db = memory(t)
    const first = record(db, mixedWaitlist(3, { unverifiable: 0, oldestTrackableAt: start }))
    assert.ok(first.open[overdue])
    assert.equal(first.open[gap], undefined)
    const result = record(db, next)
    assert.ok(result.opened.includes(gap))
    assert.equal(result.open[overdue], undefined)
    assert.equal(result.recovered.some(r => r.key === overdue), false)
    if (next.provider.observer.mail.waitlist.failed) assert.ok(result.open["mail/waitlist-failed"])
  }
})

test("a missing observer sample preserves both findings until signed delivery evidence returns", t => {
  const db = memory(t)
  const gap = "missing/waitlist-receipts"
  const overdue = "mail/waitlist-overdue"
  const first = record(db, mixedWaitlist(3))
  const absent = sample(4)
  absent.provider.observer = null
  const blind = record(db, absent)
  assert.equal(blind.open[gap], first.at)
  assert.equal(blind.open[overdue], first.at)
  const next = record(db, mixedWaitlist(5, { delivered: 1, oldestTrackableAt: null }))
  assert.equal(next.open[gap], first.at)
  assert.deepEqual(next.recovered.filter(r => r.key === overdue), [{ key: overdue, since: first.at }])
  const more = record(db, mixedWaitlist(6, { observed: 3, batches: 3, accepted: 3, delivered: 1,
    oldestTrackableAt: null, unverifiable: 2 }))
  assert.equal(more.open[gap], first.at)
  assert.deepEqual([more.opened, more.worsened], [[], []])
})
