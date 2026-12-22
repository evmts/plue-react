import { previewRelease } from "../../../packages/ci/scripts/site/preview.ts"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { bundle } from "./build.mjs"
const { version: previewVersion, command: previewCommand } = previewRelease()
const { Miniflare } = createRequire(new URL("../../sh/package.json", import.meta.url))("miniflare")

test("the production Smithers flow records one private event after a duplicate cron tick", { timeout: 90000 }, (t) =>
  runObserver(t, false)
)

test("sender verification sends only the synthetic check through the real adapter", { timeout: 90000 }, (t) =>
  runObserver(t, true)
)

async function runObserver(t, verify) {
  const messages = []
  const lookups = []
  const receipt = (n) => "aabbccdd-1234-4321-8888-" + String(n).padStart(12, "0")
  let broken = false
  // The real notification adapter talks only to this test transport.
  const worker = new Miniflare({
    workers: [
      {
        dev: {
          outboundService: {
            type: "fetcher",
            handler: async (request) => {
              const url = new URL(request.url)
              if (url.hostname === "api.resend.com") {
                if (request.method === "GET") {
                  const id = url.pathname.slice("/emails/".length)
                  lookups.push(id)
                  return Response.json({ id, to: ["oncall@example.com"], last_event: "delivered", text: "private-body" })
                }
                messages.push({ id: request.headers.get("Idempotency-Key"), body: await request.json() })
                return Response.json({ id: receipt(messages.length) })
              }
              if (url.hostname === "api.smithers.sh" && url.pathname === "/api/health") return Response.json({ ok: true })
              if (url.pathname === "/api/health") return Response.json({ ok: true, service: "smithers-sh" })
              if (url.hostname === "build.smithers.sh")
                return Response.json({ ok: true }, { headers: { "smithers-cache-contract": "result-only-v1" } })
              if (url.hostname === "smithers.sh") return Response.json({ private: "must-not-appear" }, { status: 401 })
              if (url.pathname === "/api/inquiries") return new Response(null, { status: 400 })
              if (broken && url.pathname === "/smithers-ci/latest") return Response.json({})
              if (url.hostname === "registry.npmjs.org")
                return Response.json({
                  name: decodeURIComponent(url.pathname.split("/")[1]),
                  version: previewVersion,
                  dependencies: { "@smthrs/cli": previewVersion },
                  versions: {},
                  time: {},
                  bin: { "smithers-ci": "bin", smthrs: "bin" }
                })
              return new Response(previewCommand + " /api/inquiries")
            }
          }
        },
        config: {
          name: "observe",
          compatibilityDate: "2026-10-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: await bundle("harness.ts") } }
          },
          env: {
            ...(verify ? { ALERT_EMAIL_MODE: { type: "text", value: "verify:alpha-01" } } : {}),
            ALERT_EMAIL_TO: { type: "text", value: "oncall@example.com" },
            ALERT_EMAIL_FROM: { type: "text", value: "observer@example.com" },
            ALERT_EMAIL_API_KEY: { type: "text", value: "fixture" },
            OBSERVER: { type: "durable-object", worker: "observe", exportName: "Observer" },
            FUNNEL_DB: { type: "durable-object", worker: "observe", exportName: "FunnelStore" },
            CI_STATUS: { type: "kv", id: "status" },
            INQUIRIES: { type: "kv", id: "inquiries" },
            BUGS: { type: "kv", id: "bugs" },
            STREAM: { type: "kv", id: "stream" }
          },
          exports: {
            Observer: { type: "durable-object", storage: "sqlite" },
            FunnelStore: { type: "durable-object", storage: "sqlite" }
          }
        }
      }
    ]
  })
  t.after(() => worker.dispose())
  await worker.ready
  const input = await worker.getKVNamespace("INQUIRIES")
  const output = await worker.getKVNamespace("STREAM")
  await input.put("inquiry:" + "e".repeat(64), "must-not-appear")
  const started = Date.now()
  const at = Date.now()
  const tick = async () => {
    const response = await worker.dispatchFetch("https://observe/" + at)
    assert.equal(await response.text(), "complete")
  }
  await Promise.all([tick(), tick()])
  await worker.dispatchFetch("https://observe/" + (at - 60000))
  const events = (await output.list({ prefix: "event:" })).keys.filter((x) => x.name.includes("inquiry:"))
  assert.equal(events.length, 1)
  assert.doesNotMatch(await output.get(events[0].name), /must-not-appear/)
  const heartbeat = await output.get("heartbeat", "json")
  const health = await (await worker.getKVNamespace("CI_STATUS")).get("health", "json")
  assert.equal(health.checks.length, 14)
  assert.doesNotMatch(JSON.stringify(health), /inbox|inquiry:|@example|must-not-appear|queued|recent/)
  assert.equal(heartbeat.at, at)
  if (verify) {
    await worker.dispatchFetch("https://observe/" + (at + 60000))
    assert.equal(heartbeat.queued, 1)
    assert.equal(heartbeat.mailMode, "accepted")
    assert.equal(messages.length, 1)
    assert.equal(messages[0].id, "ci/check/alpha-01")
    assert.deepEqual(messages[0].body.to, ["oncall@example.com"])
    assert.doesNotMatch(JSON.stringify(messages[0]), /inquiry:|must-not-appear/)
    assert.doesNotMatch(JSON.stringify(health), /mailMode|alpha-01|oncall/)
    t.diagnostic("One synthetic request in " + (Date.now() - started) + " ms")
    assert.ok(Date.now() - started < 5000)
    return
  }
  assert.equal(heartbeat.queued, 0)
  assert.equal(heartbeat.scan.unavailable, 0)
  assert.ok(
    heartbeat.checks.every((c) => c.ok),
    JSON.stringify(heartbeat.checks)
  )
  assert.equal(messages.length, 1)
  assert.deepEqual(messages[0].body.to, ["oncall@example.com"])
  assert.doesNotMatch(messages[0].body.text, /must-not-appear/)
  assert.equal(messages[0].id, "ci/inquiry:" + "e".repeat(64))
  const elapsed = Date.now() - started
  t.diagnostic("Receipt to intercepted provider plus duplicate delivery in " + elapsed + " ms")
  assert.ok(elapsed < 5000)

  const beforeFailure = Date.now()
  for (let i = 0; i < 3; i++) {
    const response = await worker.dispatchFetch("https://observe/api/inquiries", {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({
        name: "Private",
        email: "private@example.com",
        service: "consulting",
        message: "must-not-appear"
      })
    })
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { received: false })
  }
  for (const n of [1, 2]) await worker.dispatchFetch("https://observe/" + (at + 60000 * n))
  const alerts = messages.filter((m) => m.body.text.includes("inquiry returned HTTP 503"))
  assert.equal(alerts.length, 1)
  assert.doesNotMatch(JSON.stringify(alerts), /must-not-appear|private@example.com|missing storage/)
  assert.doesNotMatch(await (await worker.getKVNamespace("CI_STATUS")).get("health"), /HTTP 503|write error/)
  const failureMs = Date.now() - beforeFailure
  t.diagnostic("Failed inquiry to one intercepted incident across retries in " + failureMs + " ms")
  assert.ok(failureMs < 5000)

  broken = true
  for (const n of [3, 4, 4, 5, 6]) {
    if (n === 5) broken = false
    await worker.dispatchFetch("https://observe/" + (at + 60000 * n))
  }
  const transitions = messages.filter(m => m.body.text.includes("default npm executable"))
  assert.equal(transitions.length, 2)
  assert.match(transitions[0].body.text, /failed two checks/)
  assert.match(transitions[1].body.text, /recovered/)
  assert.notEqual(transitions[0].id, transitions[1].id)
  await worker.dispatchFetch("https://observe/" + (at + 60000 * 7))
  const result = await output.get("heartbeat", "json")
  assert.equal(result.alertReceipts.delivered, 3)
  assert.equal(result.alertReceipts.unconfirmed, 0)
  assert.deepEqual(lookups, [receipt(2), receipt(3), receipt(4)])
  assert.doesNotMatch(JSON.stringify(result), /aabbccdd|private-body|oncall@example/)
  for (const m of transitions) assert.match(m.id, /^ci\/batch\/[a-f0-9]{64}$/)
}
