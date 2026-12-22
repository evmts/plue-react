import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { previewRelease } from "../../../packages/ci/scripts/site/preview.ts"
import { monitor, packages, queueCanary } from "./monitor.ts"

const { version: previewVersion, command: previewCommand } = previewRelease()
const day = 86400000
const minute = 60000
const now = Date.parse("2026-12-17T12:00:00Z")
function cloudResponse(url) {
  if (url === "https://smithers.sh/api/health") return Response.json({ ok: true, service: "smithers-sh" })
  if (url === "https://api.smithers.sh/api/health") return Response.json({ ok: true })
  if (url === "https://build.smithers.sh/healthz") return Response.json({ ok: true }, { headers: { "smithers-cache-contract": "result-only-v1" } })
  if (url === "https://smithers.sh/api/cloud" || url === "https://smithers.sh/api/billing/account")
    return Response.json({ detail: "sensitive" }, { status: 401 })
}

function fixture(t) {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const sql = {
    exec(text, ...args) {
      const rows = db.prepare(text).all(...args)
      return { toArray: () => rows }
    }
  }
  const keys = []
  const emails = new Map()
  const stream = new Map()
  const env = {
    ALERT_EMAIL_API_KEY: "fixture",
    ALERT_EMAIL_FROM: "observer@example.com",
    ALERT_EMAIL_TO: "oncall@example.com",
    INQUIRIES: {
      async list() {
        return { keys, list_complete: true }
      }
    },
    BUGS: {
      async list() {
        return { keys: [], list_complete: true }
      }
    },
    CI_STATUS: { async put() {} },
    STREAM: {
      async put(k, v) {
        stream.set(k, JSON.parse(v))
      }
    },
    FUNNEL_DB: {
      getByName() {
        return {
          failures: async () => [],
          summary: async () => ({ visitors: 18, stages: { docs: { visitors: 13, events: 28 } } })
        }
      }
    }
  }
  const send = async (message) => {
    const previous = emails.get(message.id)
    if (previous) assert.deepEqual(previous, message)
    emails.set(message.id, message)
    return "accepted"
  }
  const offline = async () => {
    throw Error("offline")
  }
  const tick = (time, transport = send, request = offline) => monitor(sql, env, transport, time, request)
  return { db, sql, keys, emails, stream, env, tick, send }
}

test("1,000 inquiry receipts survive duplicate visibility, a missing sender, and ambiguous acceptance", async (t) => {
  const { tick, keys, db, emails, send, stream } = fixture(t)
  const start = performance.now()
  for (let i = 0; i < 1000; i++) keys.push({ name: "inquiry:" + i.toString(16).padStart(64, "0") })
  let seed = 42
  for (let i = 0; i < 2000; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    keys.push(keys[seed % 1000])
  }
  keys.push({ name: "inquiry:PRIVATE-CONTENT" }, { name: "other:metadata" })
  const first = tick(now, async () => "unconfigured")
  await first.intake()
  assert.equal(await first.delivery(), "pending")
  assert.equal(emails.size, 0)
  await tick(now + minute).intake()
  let lost = 0
  for (let i = 1; i <= 110; i++) {
    await tick(now + 5 * minute + i * minute, async (message) => {
      await send(message)
      if (lost++ % 7 === 0) throw Error("response lost")
      return "accepted"
    }).delivery()
  }
  assert.equal(db.prepare("SELECT count(*) n FROM ci_events").get().n, 1000)
  assert.equal(stream.size, 1001)
  assert.equal(emails.size, 100)
  const ids = [...emails.values()].flatMap((v) => v.text.match(/inquiry:[a-f0-9]{64}/g))
  assert.equal(ids.length, 1000)
  assert.equal(new Set(ids).size, 1000)
  assert.doesNotMatch(JSON.stringify([...emails.values()]), /PRIVATE-CONTENT/)
  assert.equal(stream.get("heartbeat").queued, 0)
  const ms = performance.now() - start
  t.diagnostic("1000 distinct inquiries with 2000 duplicates in " + ms.toFixed(0) + " ms, local SQLite and provider fixture")
  assert.ok(ms < 10000)
})

test("pagination, late visibility, malformed keys and incident transitions", async (t) => {
  const { env, tick, db, stream } = fixture(t)
  const id = "inquiry:" + "0".repeat(64)
  env.INQUIRIES.list = async ({ cursor }) =>
    cursor ? { keys: [{ name: id }], list_complete: true } : { keys: [], list_complete: false, cursor: "page-2" }
  for (let i = 0; i < 4; i++) {
    const run = tick(now + i * minute)
    await run.intake()
    await run.health()
    await run.delivery()
  }
  assert.equal(db.prepare("SELECT count(*) n FROM ci_events WHERE kind='inquiry'").get().n, 1)
  assert.equal(stream.get("heartbeat").failed.length, 12)
  const ok = async (url) => {
    const response = cloudResponse(url)
    if (response) return response
    return url.endsWith("/api/inquiries")
      ? new Response(null, { status: 400 })
      : Response.json({
        name: decodeURIComponent(new URL(url).pathname.split("/")[1]),
        version: previewVersion,
        dependencies: { "@smthrs/cli": previewVersion },
        bin: { "smithers-ci": "bin", smthrs: "bin" },
        page: previewCommand + " /api/inquiries"
      })
  }
  await tick(now + 4 * minute, undefined, ok).health()
  assert.equal(db.prepare("SELECT count(*) n FROM ci_events WHERE kind='recovery'").get().n, 12)
})

test("Hub and cache responses cannot clear Cloud API failures", async t => {
  const { tick, stream } = fixture(t)
  const hub = "https://smithers.sh/api/health"
  const cache = "https://build.smithers.sh/healthz"
  const api = "https://api.smithers.sh/api/health"
  for (const [index, [apiRoute, cacheRoute]] of [[hub, api], [cache, hub], [api, cache]].entries()) {
    const run = tick(now + index * minute, undefined, async url =>
      cloudResponse(url === api ? apiRoute : url === cache ? cacheRoute : url) ?? new Response(null, { status: 503 }))
    await run.health()
    await run.delivery()
    const { checks } = stream.get("heartbeat")
    const result = name => checks.find(c => c.name === name).ok
    assert.equal(result("workspace hub"), 1)
    assert.equal(result("cloud API"), Number(apiRoute === api))
    assert.equal(result("build cache"), Number(cacheRoute === cache))
  }
})

test("billing isolation, failures and recovery are distinct from session availability", async t => {
  const { tick, db, stream } = fixture(t)
  for (const [index, status] of [401, 200, 502, 302, 401].entries()) {
    const run = tick(now + index * minute, undefined, async (url, options) => {
      if (url === "https://smithers.sh/api/billing/account") {
        assert.equal(options.redirect, "manual")
        assert.equal(options.headers, undefined)
        return Response.json({ detail: "sensitive" }, { status })
      }
      return cloudResponse(url) ?? new Response(null, { status: 503 })
    })
    await run.health()
    await run.delivery()
    const { checks } = stream.get("heartbeat")
    assert.equal(checks.find(c => c.name === "billing sign-in required").ok, Number(status === 401))
    assert.equal(checks.find(c => c.name === "session sign-in required").ok, 1)
    assert.doesNotMatch(JSON.stringify([...stream.values()]), /sensitive/)
  }
  assert.deepEqual(db.prepare("SELECT kind FROM ci_events WHERE detail LIKE 'billing %' ORDER BY at").all().map(r => r.kind),
    ["incident", "recovery"])
})

test("new versions trigger one grouped notice, excluding historic, invalid and repeated registry records", async (t) => {
  const { tick, db, emails, env } = fixture(t)
  env.EXTRA_PACKAGES = "a-new-package,smithers-ci,https://invalid"
  assert.equal(packages(env.EXTRA_PACKAGES).length, 55)
  tick(now)
  const fake = async (url) => {
    const name = decodeURIComponent(url.split("/").pop())
    const time = {
      "1.0.0": new Date(now - day).toISOString(),
      "1.0.1": new Date(now + minute).toISOString(),
      "x\nsubject": new Date(now + minute).toISOString()
    }
    return Response.json({ name, time, versions: Object.fromEntries(Object.keys(time).map((v) => [v, {}])) })
  }
  for (let i = 1; i <= 7; i++) {
    const run = tick(now + i * minute, undefined, fake)
    await run.releases()
    await run.delivery()
  }
  assert.equal(db.prepare("SELECT count(*) n FROM ci_events WHERE kind='npm'").get().n, 55)
  assert.equal(emails.size, 6)
  for (const e of emails.values()) assert.doesNotMatch(e.text, /subject|1\.0\.0/)
})

test("a one-day gap is backfilled, missing metrics are unknown, and delivered content stays stable", async (t) => {
  const { tick, env, emails, stream } = fixture(t)
  const reportTime = now + day + 4 * 3600000
  const first = tick(now)
  assert.equal(await first.digest(), "not-due")
  const report = tick(reportTime)
  assert.equal(await report.digest(), "ok")
  assert.equal(await report.digest(), "not-due")
  await report.delivery()
  const heartbeat = stream.get("heartbeat")
  assert.match(heartbeat.lastReport.detail, /Browser measurement disabled/)
  assert.doesNotMatch(heartbeat.lastReport.detail, /docs 13|Daily anonymous browsers/)
  assert.equal(heartbeat.current, null)
  env.FUNNEL_DB.getByName = () => {
    throw Error("missing")
  }
  const late = tick(reportTime + 2 * day)
  assert.equal(await late.digest(), "partial")
  await late.delivery()
  assert.match(stream.get("heartbeat").lastReport.detail, /2026-12-18 UTC.*[\s\S]*Site metrics unavailable/)
  assert.equal(emails.size, 2)
})

test("ambiguous sends are parked before the 24-hour idempotency window expires", async (t) => {
  const { tick, stream, keys, emails } = fixture(t)
  keys.push({ name: "inquiry:" + "e".repeat(64) })
  const first = tick(now, async () => {
    throw Error("uncertain")
  })
  await first.intake()
  await first.delivery()
  await tick(now + day).delivery()
  assert.equal(stream.get("heartbeat").review, 1)
  assert.equal(emails.size, 0)
})

test("a broken stream cannot suppress an email, and old heartbeat output is stale", async (t) => {
  const { render } = await import("./stream.mjs")
  const { tick, keys, emails, env, stream } = fixture(t)
  keys.push({ name: "inquiry:" + "b".repeat(64) })
  const first = tick(now)
  const store = env.STREAM
  env.STREAM = {
    async put() {
      throw Error("KV unavailable")
    }
  }
  await first.intake()
  await assert.rejects(first.delivery(), /KV unavailable/)
  assert.equal(emails.size, 1)
  env.STREAM = store
  await tick(now + minute).delivery()
  assert.equal(emails.size, 1)
  assert.equal(render(stream.get("heartbeat"), now + minute).stale, false)
  assert.match(render(stream.get("heartbeat"), now + 6 * minute).text, /STALE/)
})

test("only fresh bug-worker receipts appear, without private report text or historic backlog", async (t) => {
  const { newBugId } = await import("../../bug-worker/src/newBugId.ts")
  const { env, tick, emails } = fixture(t)
  const fresh = "bug:" + newBugId(now)
  const keys = [fresh, fresh, "bug:" + newBugId(now - day), "bug:" + newBugId(now + day), "bug:private"].map((name) => ({
    name
  }))
  env.BUGS.list = async () => ({ keys, list_complete: true })
  for (const at of [now, now + minute, now + 92 * day, now + 93 * day]) {
    const run = tick(at)
    await run.intake()
    await run.delivery()
  }
  assert.equal(emails.size, 1)
  assert.deepEqual([...emails.keys()], ["ci/" + fresh])
})

test("the built homepage probes the executable from the actual ten-commit command, ignoring sentence punctuation", async (t) => {
  const { readFileSync } = await import("node:fs")
  const page = readFileSync(new URL("../../../packages/ci/docs/splash/index.html", import.meta.url), "utf8")
  const pin = page.match(/smithers-ci@(\S+) --commits 10/)[1]
  const { tick, stream } = fixture(t)
  const lookups = []
  const request = async (url) => {
    if (url.endsWith("/api/inquiries")) return new Response(null, { status: 400 })
    const response = cloudResponse(url)
    if (response) return response
    if (url.startsWith("https://registry.npmjs.org/smithers-ci/")) {
      lookups.push(url.split("/").pop())
      return Response.json(url.endsWith("/" + pin) ? { name: "smithers-ci", version: pin, bin: { "smithers-ci": "bin" } } : {})
    }
    if (url.endsWith("/contact")) return new Response("/api/inquiries")
    return new Response(page)
  }
  const run = tick(now, undefined, request)
  await run.health()
  await run.delivery()
  assert.deepEqual(lookups.sort(), [pin, "latest", "next"].sort())
  const { checks } = stream.get("heartbeat")
  assert.deepEqual(
    checks.filter((c) => !c.ok).map((c) => c.name),
    ["default npm executable", "npm preview executables"]
  )
})

test("a passing heartbeat must verify the advertised command and each registry identity", async (t) => {
  const version = previewCommand.match(/smithers-ci@(\S+)/)[1]
  const manifest = { name: "smithers-ci", version, bin: { "smithers-ci": "bin/ci" } }
  for (const [label, change, advertised, pinned, latest] of [
    ["matching manifest", {}, previewCommand, 1, 1],
    ["different package", { name: "other" }, previewCommand, 0, 0],
    ["single command shorthand", { bin: "bin/ci" }, previewCommand, 1, 1],
    ["another valid release", { version: "0.1.0" }, previewCommand, 0, 1],
    ["malformed version", { version: "next" }, previewCommand, 0, 0],
    ["blank path", { bin: { "smithers-ci": " " } }, previewCommand, 0, 0],
    ["non-string path", { bin: { "smithers-ci": true } }, previewCommand, 0, 0],
    ["homepage drift", { version: "0.1.0" }, previewCommand.replace(version, "0.1.0"), 0, 1]
  ]) {
    const { tick, stream } = fixture(t)
    for (const at of [now, now + minute]) {
      const run = tick(at, undefined, async url => url === "https://ci.smithers.sh/"
        ? new Response(advertised)
        : Response.json({ ...manifest, ...change }))
      await run.health()
      await run.delivery()
      const { checks, failed } = stream.get("heartbeat")
      assert.equal(failed.includes("homepage and pinned CLI"), at !== now && !pinned, label)
      assert.equal(failed.includes("default npm executable"), at !== now && !latest, label)
      assert.equal(checks.find(c => c.name === "homepage and pinned CLI").ok, pinned, label)
      assert.equal(checks.find(c => c.name === "default npm executable").ok, latest, label)
    }
  }
})

test("preview needs all three next executables and matching CLI pins independently of latest", async (t) => {
  const version = previewVersion
  for (const [change, expected] of [
    [() => {}, 1],
    [(packages) => delete packages["smithers-ci"], 0],
    [(packages) => { packages.smthrs.bin.smthrs = " " }, 0],
    [(packages) => {
      for (const pkg of Object.values(packages)) {
        pkg.version = "0.1.0"
        pkg.dependencies["@smthrs/cli"] = "0.1.0"
      }
    }, 0],
    [(packages) => delete packages["@smthrs/cli"].bin.smthrs, 0],
    [(packages) => { packages.smthrs.version = "1.0.0-rc.16" }, 0],
    [(packages) => { packages["smithers-ci"].dependencies["@smthrs/cli"] = "next" }, 0]
  ]) {
    const packages = Object.fromEntries(["smithers-ci", "@smthrs/cli", "smthrs"].map(name => [name, {
      name, version, bin: { [name === "smithers-ci" ? name : "smthrs"]: "bin" },
      dependencies: { "@smthrs/cli": version }
    }]))
    change(packages)
    const { tick, stream } = fixture(t)
    const run = tick(now, undefined, async url => {
      if (!url.endsWith("/next")) return Response.json(packages.smthrs)
      const pkg = packages[decodeURIComponent(new URL(url).pathname.slice(1, -5))]
      return pkg ? Response.json(pkg) : new Response(null, { status: 404 })
    })
    await run.health()
    await run.delivery()
    const checks = stream.get("heartbeat").checks
    assert.equal(checks.find(row => row.name === "npm preview executables").ok, expected)
    assert.equal(checks.find(row => row.name === "default npm executable").ok, 0)
  }
})

test("a failed save is actionable without a receipt and digest counts exclude the next UTC day", async (t) => {
  const { env, tick, stream, emails } = fixture(t)
  const store = env.FUNNEL_DB.getByName()
  env.FUNNEL_DB.getByName = () => ({
    ...store,
    failures: async (since) =>
      [
        { bucket: now, route: "inquiry", count: 3 },
        { bucket: now, route: "measurement", count: 1 },
        { bucket: now + day, route: "inquiry", count: 30 }
      ].filter((r) => r.bucket >= since && r.bucket <= observed)
  })
  let observed = now
  const run = tick(now)
  await run.health()
  await run.delivery()
  assert.equal(emails.size, 1)
  assert.match([...emails.values()][0].text, /inquiry returned HTTP 503/)
  assert.match([...emails.values()][0].text, /measurement returned HTTP 503/)
  observed = now + day + 4 * 3600000
  const daily = tick(observed)
  await daily.digest()
  await daily.delivery()
  const digest = stream.get("heartbeat").lastReport.detail
  assert.match(digest, /inquiry HTTP 503 responses 3\nmeasurement HTTP 503 responses 1\n/)
})

test("one internal check holds alerts until receipt confirmation and preserves human requests", async (t) => {
  const { db, env, stream, tick, keys, emails } = fixture(t)
  const start = performance.now()
  const phase = tick(now, async () => "unconfigured")
  keys.push({ name: "inquiry:" + "d".repeat(64) })
  await phase.intake()
  const insert = db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,?,?)")
  for (const kind of ["incident","recovery","npm"]) insert.run(kind, now, kind, "history")
  await phase.delivery()
  env.ALERT_EMAIL_MODE = "live:alpha-01"
  await tick(now + minute).delivery()
  assert.equal(emails.size, 0)
  env.ALERT_EMAIL_MODE = "verify:alpha-01"
  await tick(now + 2 * minute).delivery()
  await tick(now + 3 * minute).delivery()
  assert.deepEqual([...emails.keys()], ["ci/check/alpha-01"])
  assert.doesNotMatch([...emails.values()][0].text, /history|inquiry:/)
  assert.equal(stream.get("heartbeat").mailMode, "accepted")
  assert.equal(stream.get("heartbeat").queued, 4)
  delete env.ALERT_EMAIL_MODE
  await tick(now + 6 * minute).delivery()
  assert.equal(stream.get("heartbeat").mailMode, "held")
  env.ALERT_EMAIL_MODE = "live:alpha-02"
  await tick(now + 7 * minute).delivery()
  assert.equal(emails.size, 1)
  env.ALERT_EMAIL_MODE = "live:alpha-01"
  await tick(now + 8 * minute).delivery()
  assert.equal(emails.size, 3)
  assert.ok(emails.has("ci/npm") && emails.has("ci/" + keys[0].name))
  assert.equal(stream.get("heartbeat").review, 2)
  insert.run("later", now + 9 * minute, "incident", "new failure")
  await tick(now + 10 * minute).delivery()
  assert.ok(emails.has("ci/later"))
  assert.ok(performance.now() - start < 2000)
})

test("a lost test response requires reconciliation even after a day", async (t) => {
  const { env, stream, tick } = fixture(t)
  env.ALERT_EMAIL_MODE = "verify:alpha-01"
  await tick(now, async () => "unconfigured").delivery()
  let attempts = 0
  for (const at of [now + minute,now + 2 * minute, now + 2 * day]) {
    await tick(at, async () => {
      attempts++
      throw Error("response lost")
    }).delivery()
    assert.equal(stream.get("heartbeat").mailMode, "review")
  }
  assert.equal(attempts, 1)
  env.ALERT_EMAIL_MODE = "live:alpha-01"
  await tick(now + 3 * day).delivery()
  assert.equal(stream.get("heartbeat").mailMode, "held")
})

test("local and provider refusals stay parked while transient failures retain their exact key", async (t) => {
  for (const code of ["invalid_message", "rejected", "unauthorized", "unavailable"]) {
    const { tick, db, stream } = fixture(t)
    const sent = []
    const send = async message => { sent.push(message); return code }
    const run = tick(now, send)
    db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,?,?)")
      .run("state:default npm executable:" + now, now, "incident", "test")
    await run.delivery()
    await tick(now + minute, send).delivery()
    assert.match(sent[0].id, /^ci\/batch\/[a-f0-9]{64}$/)
    assert.equal(stream.get("heartbeat").sender.oldestOutstandingAt, now)
    if (code === "unavailable") {
      assert.deepEqual(sent, [sent[0],sent[0]])
    } else {
      assert.equal(sent.length, 1)
      assert.equal(stream.get("heartbeat").sender.lastRefusal, code)
      assert.equal(stream.get("heartbeat").statuses[0].status, "rejected")
    }
  }
})

test("an empty outbox cannot certify sender configuration or verification", async (t) => {
  const { tick, env, stream } = fixture(t)
  delete env.ALERT_EMAIL_FROM
  await tick(now).delivery()
  const h = stream.get("heartbeat")
  assert.equal(h.mailMode, "unconfigured")
  assert.equal(h.sender.configured, false)
  assert.equal(h.sender.held, true)
  assert.equal(h.sender.verified, false)
  assert.equal(h.sender.lastAcceptedAt, null)
})

test("per-route counters survive a full receipt window and expire on a failed read", async (t) => {
  const { tick, stream, env, keys } = fixture(t)
  const store = env.FUNNEL_DB.getByName()
  const rows = [{ route: "inquiry", bucket: now, count: 21, lastFailureAt: now + 14 * minute },
    { route: "invitation", bucket: now + 15 * minute, count: 3, lastFailureAt: now + 15 * minute }]
  env.FUNNEL_DB.getByName = () => ({ ...store, failures: async () => rows })
  const first = tick(now + 15 * minute)
  await first.health()
  for (let i = 0; i < 50; i++) keys.push({ name: "inquiry:" + i.toString(16).padStart(64, "0") })
  const next = tick(now + 16 * minute)
  await next.intake()
  await next.health()
  await next.delivery()
  const h = stream.get("heartbeat")
  assert.equal(h.recent.length, 50)
  assert.deepEqual(h.writeErrors.routes.map(r => r.count), [21, 3, 0])
  assert.equal(h.writeErrors.routes[0].lastFailureAt, now + 14 * minute)
  env.FUNNEL_DB.getByName = () => { throw Error("missing") }
  const blind = tick(now + 17 * minute)
  await blind.health()
  await blind.delivery()
  assert.equal(stream.get("heartbeat").writeErrors, null)
})

test("private canary mail requires the intended live sender and returns true only on provider acceptance", async t => {
  const { sql, db, env, tick, emails } = fixture(t)
  const recipientHash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.ALERT_EMAIL_TO))).toString("hex")
  const notice = { at: now, failed: ["status:ci-json"], recovered: [], recipientHash }
  const queued = (data = notice) => queueCanary(sql, env, data, now + minute)
  assert.equal(await queued(), false)
  env.ALERT_EMAIL_MODE = "live:alpha-01"
  assert.equal(await queued(), false)
  env.ALERT_EMAIL_MODE = "verify:alpha-01"
  await tick(now).delivery()
  env.ALERT_EMAIL_MODE = "live:alpha-01"
  await tick(now + minute).delivery()
  for (const bad of [{ recipientHash: "a".repeat(64) }, { at: now - day }, { at: now + 2 * minute },
    { failed: ["private message\nBcc: other"] }, { failed: [] }]) {
    assert.equal(await queued({ ...notice, ...bad }), false)
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM ci_events").get().n, 0)
  assert.equal(await queued(), false)
  assert.equal(await queued(), false)
  assert.equal(db.prepare("SELECT count(*) AS n FROM ci_events").get().n, 1)
  await tick(now + 2 * minute, async () => "timeout").delivery()
  assert.equal(await queued(), false)
  await tick(now + 4 * minute).delivery()
  assert.equal(await queued(), true)
  assert.equal(await queued({ ...notice, failed: ["other"] }), false)
  const mail = emails.get("ci/canary:" + now)
  assert.match(mail.text, /Failing: status:ci-json/)
  assert.ok(!JSON.stringify(mail).includes(recipientHash))
  const recovery = { ...notice, at: now + minute, recovered: notice.failed, failed: [] }
  assert.equal(await queued(recovery), false)
  await tick(now + 5 * minute).delivery()
  assert.equal(await queued(recovery), true)
  assert.equal(emails.size, 3)
  assert.match(emails.get("ci/canary:" + recovery.at).text, /Recovered: status:ci-json/)
})

test("a provider denial pauses receipt reads without retrying a send or exposing a reference", async t => {
  const { tick, db, stream } = fixture(t)
  const providerId = "00000000-aaaa-4444-bbbb-000000000001"
  let sends = 0, reads = 0
  const run = time => tick(time, async () => { sends++; return { providerId } }, async () => {
    reads++
    return new Response(null, { status: 403 })
  })
  run(now)
  db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,'incident','failure')").run("event", now)
  for (const i of [0, 1, 2, 20, 60]) await run(now + i * minute).delivery()
  assert.equal(sends, 1)
  assert.equal(reads, 1)
  assert.equal(db.prepare("SELECT provider FROM ci_alert_receipts").get().provider, providerId)
  assert.doesNotMatch(JSON.stringify([...stream.values()]), /00000000-aaaa|example.com/)
  const heartbeat = stream.get("heartbeat")
  assert.equal(heartbeat.sender.accepted, 1)
  assert.equal(heartbeat.alertReceipts.readDenied, true)
  assert.equal(heartbeat.alertReceipts.unconfirmed, 1)
  assert.equal(heartbeat.alertReceipts.delivered, 0)
  assert.equal(heartbeat.queued, 0)
})

test("only a matching provider receipt and recipient establish an alert outcome", async t => {
  const { tick, db, stream } = fixture(t)
  const providerId = "00000000-bbbb-4444-bbbb-000000000002"
  const sent = { id: providerId, to: ["oncall@example.com"], last_event: "delivered" }
  const replies = [null, { ...sent, id: "other" }, { ...sent, to: ["other@example.com"] },
    { ...sent, last_event: "opened" }, { ...sent, last_event: "bounced" }]
  const requests = []
  let sends = 0
  const run = time => tick(time, async () => { sends++; return { providerId } }, async (url, init) => {
    requests.push([url, init.redirect])
    const value = replies.shift()
    if (!value) throw Error("private failure")
    return Response.json(value)
  })
  run(now)
  db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,'recovery','recovered')").run("event", now)
  for (const i of [0, 1, 3, 5, 7, 9, 12]) {
    await run(now + i * minute).delivery()
    const r = stream.get("heartbeat").alertReceipts
    assert.equal(r.delivered, 0)
    assert.equal(r.failed, i >= 9 ? 1 : 0)
    assert.equal(r.unconfirmed, i >= 9 ? 0 : 1)
  }
  assert.equal(sends, 1)
  assert.deepEqual(requests, Array(5).fill(["https://api.resend.com/emails/" + providerId, "manual"]))
})

test("untrusted mail references never become URLs or appear in heartbeat data", async t => {
  const { tick, db, stream } = fixture(t)
  let reads = 0
  const run = time => tick(time, async () => ({ providerId: "../../private-message" }), async () => { reads++ })
  run(now)
  db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,'incident','failure')").run("event", now)
  await run(now).delivery()
  await run(now + minute).delivery()
  assert.equal(reads, 0)
  assert.equal(stream.get("heartbeat").alertReceipts.unconfirmed, 1)
  assert.doesNotMatch(JSON.stringify([...stream.values()]), /private-message/)
})

test("signed webhook facts match only accepted alerts for the configured recipient and never cause resends", async t => {
  const { receiptKey } = await import("../receipt.ts")
  const { tick, db, env, stream } = fixture(t)
  const provider = "00000000-aaaa-4444-bbbb-000000000001"
  const key = await receiptKey(provider, "ONCALL@example.com")
  const other = await receiptKey(provider, "other@example.com")
  const facts = new Map([[other + ":delivered", "1"]])
  env.ALERT_RECEIPT_SOURCE = "webhook"
  env.CI_STATUS.get = async name => facts.get(name) ?? null
  let sends = 0, reads = 0
  const run = time => tick(time, async () => { sends++; return { providerId: provider } }, async () => {
    reads++
    return new Response(null, { status: 403 })
  })
  run(now)
  db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,'incident','offline')").run("event", now)
  const receipts = () => stream.get("heartbeat").alertReceipts
  for (const i of [0, 1]) await run(now + i * minute).delivery()
  assert.equal(receipts().source, "webhook")
  assert.equal(receipts().unconfirmed, 1)
  facts.set(key + ":delivered", "1")
  await run(now + 3 * minute).delivery()
  assert.equal(receipts().delivered, 1)
  const observed = receipts().lastDeliveryObservedAt
  await run(now + 18 * minute).delivery()
  assert.equal(receipts().lastDeliveryObservedAt, observed)
  facts.set(key + ":failed", "1")
  await run(now + 33 * minute).delivery()
  await run(now + 48 * minute).delivery()
  assert.equal(receipts().failed, 1)
  assert.equal(receipts().delivered, 0)
  assert.equal(sends, 1)
  assert.equal(reads, 0)
  assert.doesNotMatch(JSON.stringify([...stream.values()]), /00000000-aaaa|example.com|resend:/)
})

test("waitlist evidence stays explicit across API mode, missing IDs, expiry and overlapping windows", async t => {
  const { render } = await import("./stream.mjs")
  const { tick, keys, stream, env } = fixture(t)
  let sends = 0, apiReads = 0, kvReads = 0
  const run = at => tick(at, async () => {
    sends++
    return { providerId: sends === 2 ? "invalid" : "00000000-aaaa-4444-bbbb-" + String(sends).padStart(12, "0") }
  }, async () => { apiReads++; throw Error("no inquiry polling") })
  env.CI_STATUS.get = async () => { kvReads++; return null }
  const add = async (at, key) => {
    keys.push({ name: "inquiry:" + key.repeat(64), metadata: { route: "invitation" } })
    await run(at).intake()
    await run(at).delivery()
  }
  const waitlist = () => stream.get("heartbeat").waitlist
  await add(now, "1")
  await run(now + 11 * minute).delivery()
  assert.equal(stream.get("heartbeat").alertReceipts.source, "api")
  assert.equal(waitlist().oldestUnconfirmedAt, now)
  assert.equal(waitlist().unverifiable, 1)
  assert.equal(waitlist().oldestTrackableAt, null)
  assert.equal(kvReads, 0)
  env.ALERT_RECEIPT_SOURCE = "webhook"
  await add(now + 12 * minute, "2")
  assert.ok(kvReads > 0)
  assert.equal(waitlist().oldestTrackableAt, now)
  assert.equal(waitlist().unverifiable, 1)
  const reads = kvReads
  await run(now + day).delivery()
  assert.equal(kvReads, reads)
  assert.equal(waitlist().unverifiable, 2)
  assert.equal(waitlist().oldestTrackableAt, null)
  await add(now + day + minute, "3")
  assert.equal(waitlist().firstObservedAt, now)
  assert.equal(waitlist().oldestUnconfirmedAt, now)
  assert.equal(waitlist().oldestTrackableAt, now + day + minute)
  assert.equal(waitlist().unverifiable, 2)
  const text = render(stream.get("heartbeat"), now + day + minute).text
  assert.ok(text.includes("3 retained tagged requests since " + new Date(now).toISOString()))
  assert.match(text, /3 unresolved, 2 unverifiable · untagged history excluded/)
  assert.equal(apiReads, 0)
  assert.equal(sends, 3)
})

test("a concurrent incident and mixed inquiry batch keep independent receipts across source changes", async t => {
  const { receiptKey } = await import("../receipt.ts")
  const { tick, db, env, keys, stream } = fixture(t)
  const alert = "00000000-ffff-4444-aaaa-000000000001"
  const notice = "00000000-ffff-4444-aaaa-000000000002"
  const facts = new Set([
    await receiptKey(alert, env.ALERT_EMAIL_TO) + ":delivered",
    await receiptKey(notice, env.ALERT_EMAIL_TO, "inquiry") + ":failed"
  ])
  env.ALERT_RECEIPT_SOURCE = "webhook"
  env.CI_STATUS.get = async key => facts.has(key) ? "1" : null
  const sent = []
  let apiReads = 0
  const run = at => tick(at, async message => {
    sent.push(message.subject)
    return { providerId: message.subject.endsWith("incident") ? alert : notice }
  }, async () => { apiReads++; throw Error("offline") })
  keys.push({ name: "inquiry:" + "a".repeat(64), metadata: { route: "invitation" } },
    { name: "inquiry:" + "b".repeat(64) })
  await run(now).intake()
  db.prepare("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,'incident','offline')").run("event", now)
  await run(now).delivery()
  assert.deepEqual(sent, ["Smithers CI · incident", "Smithers CI · inquiry × 2"])
  assert.equal(db.prepare("SELECT count(DISTINCT batch) n FROM ci_events WHERE kind IN ('incident','inquiry')").get().n, 2)
  await run(now + minute).delivery()
  env.ALERT_RECEIPT_SOURCE = "api"
  await run(now + day).delivery()
  const { waitlist, alertReceipts } = stream.get("heartbeat")
  assert.equal(alertReceipts.source, "api")
  assert.equal(alertReceipts.delivered, 1)
  assert.equal(alertReceipts.failed, 0)
  assert.equal(waitlist.observed, 1)
  assert.equal(waitlist.failed, 1)
  assert.equal(waitlist.unverifiable, 0)
  assert.equal(waitlist.oldestUnconfirmedAt, null)
  assert.equal(apiReads, 0)
  assert.equal(sent.length, 2)
})

test("private review accounts for stale batches without disclosing payloads or retrying mail", async t => {
  const { tick, db, stream, emails } = fixture(t)
  const run = tick(10)
  const mail = db.prepare("INSERT INTO ci_mail(id,subject,body,status) VALUES(?,'hidden','hidden',?)")
  const event = db.prepare("INSERT INTO ci_events(id,at,kind,detail,mirrored,batch) VALUES(?,?,?,'hidden',1,?)")
  mail.run("private-old", "review")
  mail.run("private-mixed", "rejected")
  mail.run("private-new", "accepted")
  event.run("state:a:1", 1, "incident", "private-old")
  event.run("state:b:2", 2, "recovery", "private-old")
  event.run("secret", 3, "inquiry", "private-mixed")
  event.run("secret2", 4, "npm", "private-mixed")
  event.run("state:a:5", 5, "recovery", "private-new")
  db.prepare("INSERT INTO ci_alert_receipts VALUES('private-new','hidden',5,6,'delivered',7)").run()
  await run.delivery()
  await tick(10 + minute).delivery()
  const { parked, queued } = stream.get("heartbeat")
  assert.equal(queued, 2)
  assert.equal(parked.length, 2)
  assert.equal(parked[0].supersededByDelivery, 1)
  assert.equal(parked[0].mirrored, 2)
  assert.equal(parked[1].humanEvents, 1)
  assert.equal(parked[1].kind, "other")
  assert.doesNotMatch(JSON.stringify(parked), /private|hidden|secret/)
  assert.equal(emails.size, 0)
})

test("recovered alerts leave active review only with current evidence for every event", async t => {
  const { tick, db, stream, emails, env } = fixture(t)
  const put = env.STREAM.put
  env.STREAM.put = async (k, v) => {
    if (k.startsWith("event:")) throw Error("mirror unavailable")
    await put(k, v)
  }
  const run = tick(now)
  const mail = db.prepare("INSERT INTO ci_mail(id,status,started) VALUES(?,?,?)")
  const event = db.prepare("INSERT INTO ci_events(id,at,kind,detail,mirrored,batch) VALUES(?,?,?,'test',?,?)")
  for (const [i, kind] of ["incident","recovery","inquiry","bug","daily","npm","incident","incident","incident"].entries()) {
    const at = i === 7 ? now - minute : now - 2 * day + i
    mail.run(String(i), i === 0 || i === 8 ? "review" : "rejected", i === 8 ? at : 0)
    event.run("state:probe:" + at, at, kind, i === 6 ? 0 : 1, String(i))
  }
  event.run("state:other:1", 1, "incident", 1, "1")
  const sample = db.prepare("INSERT INTO ci_checks VALUES(?,?,?,1)")
  for (const offset of [2, 1, 0]) sample.run(now - minute * offset, "probe", 1)
  await run.delivery()
  assert.equal(stream.get("heartbeat").queued, 8)
  assert.equal(stream.get("heartbeat").review, 1)
  assert.equal(stream.get("heartbeat").statuses.find(s => s.status === "historical-review").n, 1)
  for (const offset of [2, 1, 0]) sample.run(now - minute * offset, "other", 1)
  await run.delivery()
  assert.equal(stream.get("heartbeat").queued, 7)
  assert.equal(stream.get("heartbeat").parked.length, 9)
  sample.run(now + minute, "probe", 0)
  await tick(now + minute).delivery()
  assert.equal(stream.get("heartbeat").queued, 9)
  assert.equal(emails.size, 0)
})
