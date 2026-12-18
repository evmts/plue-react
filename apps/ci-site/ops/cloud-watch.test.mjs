import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect as inspectAll, readWorker } from "./cloud-watch.mjs"

const now = Date.now()
const healthy = {
  health: { ok: true, service: "smithers-canary" },
  status: { evidence: "current", overall: "green", report: {
    schemaVersion: 1, timestampMs: now, vantage: "cloudflare-worker", overall: "green",
    counts: { total: 1, passed: 1, failed: 0, criticalFailed: 0 },
    probes: [{ id: "private-probe", ok: true, critical: true }],
  } },
  history: { pendingAlertCount: 0, configuredChannelCount: 1 },
}
const inspect = (...args) => inspectAll(...args, healthy)
const report = { at: now, open: {} }
const run = { createdAt: new Date(now - 10000).toISOString(), status: "completed", conclusion: "success" }

test("absence of either independent heartbeat is actionable including clock skew", () => {
  for (const stale of [null, { ...report, at: now + 1 }, { ...report, at: now - 600000 }]) {
    assert.equal(inspect(stale, [run], null, now).issues, 1)
  }
  for (const runs of [[], [{ ...run, status: "in_progress" }], [{ ...run, conclusion: "failure" }],
    [{ ...run, createdAt: new Date(now - 600000).toISOString() }]]) {
    assert.equal(inspect(report, runs, null, now).issues, 1)
  }
  assert.equal(inspect(report, [{ ...run, status: "queued" }, run], null, now).issues, 0)
})

test("desktop handoff deduplicates stable outages, preserves worsening and never echoes findings", () => {
  const outage = { ...report, open: { "private-marker": now } }
  const first = inspect(outage, [run], null, now)
  assert.equal(first.changed, true)
  assert.ok(!JSON.stringify(first).includes("private-marker"))
  assert.equal(inspect(outage, [run], first, now).changed, false)
  const next = { ...outage, at: now + 1, worsened: ["mail/rejected"] }
  const worse = inspect(next, [run], first, now + 1)
  assert.equal(worse.changed, true)
  assert.equal(inspect(next, [run], worse, now + 2).changed, false)
  assert.equal(inspect(report, [run], worse, now + 2).changed, true)
})

test("missing, expired, malformed and internally inconsistent Worker reports cannot clear an incident", () => {
  for (const change of [
    w => { w.health.ok = false }, w => { w.status.report.timestampMs -= 420000 },
    w => { w.status.report.timestampMs++ }, w => { w.status.report.probes[0].ok = false },
    w => { w.status.report.counts.passed = 0 }, w => { w.status.overall = "red" },
    w => { w.status.evidence = "expired" }, w => { delete w.history.pendingAlertCount },
  ]) {
    const worker = structuredClone(healthy)
    change(worker)
    const outcome = inspectAll(report, [run], null, now, worker)
    assert.equal(outcome.workerVerdict, "unknown")
    assert.equal(outcome.issues, 1)
  }
  assert.equal(inspectAll(report, [run], null, now, null).issues, 1)
})

test("changes in red probes and unaccepted batches break through an existing schedule alert", () => {
  const worker = structuredClone(healthy)
  const last = inspectAll(report, [], null, now, worker)
  worker.status.report.probes[0].ok = false
  worker.status.report.counts = { total: 1, failed: 1, passed: 0, criticalFailed: 1 }
  worker.status.overall = worker.status.report.overall = "red"
  worker.history = { pendingAlertCount: 1, configuredChannelCount: 0 }
  const red = inspectAll(report, [], last, now, worker)
  assert.equal(red.issues, 4)
  assert.equal(red.workerVerdict, "red")
  assert.equal(red.changed, true)
  assert.equal(JSON.stringify(red).includes("private-probe"), false)
  assert.equal(inspectAll(report, [], red, now, worker).changed, false)
  worker.status.report.probes[0].id = "changed"
  const next = inspectAll(report, [], red, now, worker)
  assert.equal(next.changed, true)
  worker.history.pendingAlertCount++
  assert.equal(inspectAll(report, [], next, now, worker).changed, true)
  worker.status.report.probes[0].critical = false
  worker.status.report.counts.criticalFailed = 0
  worker.status.overall = worker.status.report.overall = "green"
  assert.equal(inspectAll(report, [], red, now, worker).workerVerdict, "degraded")
})

test("read token stays on the configured canary HTTPS origin with redirects disabled", async t => {
  const dir = mkdtempSync(join(tmpdir(), "canary-watch-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "canary-read"), "fixture")
  let calls = 0
  const request = async (url, options) => {
    calls++
    assert.equal(options.redirect, "error")
    const route = new URL(url).pathname
    assert.equal(options.headers.authorization, route === "/healthz" ? undefined : "Bearer fixture")
    return Response.json(healthy[route === "/healthz" ? "health" : route.substring(1)])
  }
  const origin = "https://smithers-canary.test.workers.dev"
  for (const bad of [origin + ".invalid", origin + "/@example.com", origin.replace("https:", "http:")]) {
    writeFileSync(join(dir, "canary-origin"), bad)
    assert.equal(await readWorker(dir, request), null)
  }
  assert.equal(calls, 0)
  writeFileSync(join(dir, "canary-origin"), origin)
  assert.deepEqual(await readWorker(dir, request), healthy)
  assert.equal(calls, 3)
  assert.equal(await readWorker(dir, async () => new Response("", { status: 401 })), null)
})
