import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import test from "node:test"
import { start } from "./site.fixture.mjs"
import { receiptKey } from "./receipt.ts"
import { receiveResend } from "./resend.ts"

const key = randomBytes(32)
const secret = "whsec_" + key.toString("base64")
const email = "observer@example.com"
const provider = "00000000-aaaa-4444-bbbb-000000000001"
const data = { email_id: provider, to: [email], subject: "Smithers CI · incident × 2" }
const delivered = { type: "email.delivered", data }

function signed(event, age = 0) {
  const body = JSON.stringify(event, null, 2)
  const timestamp = String(Math.floor(Date.now() / 1000) - age)
  const id = "msg_fixture"
  const mac = createHmac("sha256", key).update([id, timestamp, body].join(".")).digest("base64")
  return {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": "v1," + mac },
    body
  }
}

test("receipt callbacks are disabled without a signing secret", async t => {
  const { origin } = await start(t)
  assert.equal((await fetch(origin + "/api/resend", signed(delivered))).status, 404)
})

test("the Worker verifies the raw body and freshness and persists only opaque receipt facts", async t => {
  const { worker, origin } = await start(t, true, secret)
  const store = await worker.getKVNamespace("CI_STATUS")
  const url = origin + "/api/resend"
  const check = async (init, status) => {
    const response = await fetch(url, init)
    assert.equal(response.status, status)
    assert.equal(await response.text(), "")
  }
  await check({}, 405)
  await check({ method: "POST", body: "x".repeat(65537) }, 413)
  await check({ method: "POST", body: "{}" }, 401)
  await check({ ...signed(delivered), body: JSON.stringify(delivered) }, 401)
  await check(signed(delivered, 601), 401)
  await check(signed(delivered, -601), 401)
  await check(signed({ type: "email.sent", data }), 204)
  await check(signed({ type: "email.opened", data }), 204)
  await check(signed({ ...delivered, data: { ...data, subject: "Other subject" } }), 204)
  await check(signed({ ...delivered, data: { ...data, to: [email, email] } }), 400)
  await check(signed({ ...delivered, data: { ...data, email_id: "invalid" } }), 400)
  assert.equal((await store.list()).keys.length, 0)
  const request = signed(delivered)
  await check(request, 204)
  await check(request, 204)
  for (const kind of ["bounced", "complained", "suppressed", "failed"]) {
    await check(signed({ type: "email." + kind, data: { ...data, subject: "Smithers CI · recovery" } }), 204)
  }
  const prefix = await receiptKey(provider, email)
  const keys = (await store.list()).keys
  assert.deepEqual(keys.map(k => k.name).sort(), [prefix + ":delivered", prefix + ":failed"])
  for (const { name, expiration } of keys) {
    assert.match(name, /^resend:[a-f0-9]{64}:(delivered|failed)$/)
    assert.ok(expiration > Date.now() / 1000 && expiration <= Date.now() / 1000 + 172801)
    assert.equal(await store.get(name), "1")
  }
  assert.doesNotMatch(await (await fetch(origin + "/api/status")).text(), /resend:|example.com|00000000-aaaa/)
})

test("unavailable storage returns a retryable failure without a message body", async () => {
  for (const storage of [undefined, { put: async () => { throw Error("offline") } }]) {
    const response = await receiveResend(new Request("https://example.com", signed(delivered)), secret, storage)
    assert.equal(response.status, 503)
    assert.equal(await response.text(), "")
  }
})

test("duplicate local invitations and consulting share one notice but only waitlist receipts count", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { monitor } = await import("./ops/monitor.ts")
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const { origin, worker } = await start(t, true, secret)
  const store = await worker.getKVNamespace("CI_STATUS")
  const inquiries = await worker.getKVNamespace("INQUIRIES")
  const user = "waitlist-test@example.com"
  const submit = async (path, values) => {
    const res = await fetch(origin + path, {
      method: "POST", headers: { Accept: "application/json" },
      body: new URLSearchParams({ email: user, submissionId: "0".repeat(36), ...values })
    })
    assert.equal(res.status, 201)
  }
  await submit("/api/inquiries", { name: "Fixture", message: "private-marker", service: "consulting", route: "invitation" })
  for (let n = 0; n < 2; n++) await submit("/api/invitations", { repository: "https://github.com/fixture/private-project" })
  await submit("/api/invitations", { repository: "https://github.com/fixture/other-project" })
  const list = await inquiries.list()
  assert.equal(list.keys.length, 3)
  assert.equal(list.keys.filter(row => row.metadata?.route === "invitation").length, 2)
  assert.doesNotMatch(JSON.stringify(list), /private-project|private-marker|example.com/)
  const sql = { exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params)
    return { toArray: () => rows }
  } }
  let heartbeat
  const env = {
    ALERT_EMAIL_TO: email, ALERT_EMAIL_FROM: "sender@example.com", ALERT_EMAIL_API_KEY: "fixture",
    ALERT_RECEIPT_SOURCE: "webhook", CI_STATUS: store,
    INQUIRIES: { list: options => inquiries.list(options) },
    BUGS: { list: async () => ({ keys: [], list_complete: true }) },
    STREAM: { put: async (name, value) => { if (name === "heartbeat") heartbeat = JSON.parse(value) } }
  }
  const messages = []
  const now = Date.now()
  const tick = async minutes => {
    const phases = monitor(sql, env, async message => {
      messages.push(message)
      return { providerId: provider }
    }, now + minutes * 60000, async () => { throw Error("no network") })
    await phases.intake()
    await phases.delivery()
    return heartbeat.waitlist
  }
  const callback = async (subject, type, to = email) => {
    const response = await fetch(origin + "/api/resend", signed({ type, data: { ...data, to: [to], subject } }))
    assert.equal(response.status, 204)
  }
  const pending = { observed: 2, firstObservedAt: now, batches: 1, accepted: 2, delivered: 0, failed: 0,
    oldestUnconfirmedAt: now, oldestTrackableAt: now, unverifiable: 0 }
  assert.deepEqual(await tick(0), pending)
  assert.equal(messages[0].subject, "Smithers CI · inquiry × 3")
  assert.equal(messages[0].text.match(/inquiry:[a-f0-9]{64}/g).length, 3)
  await callback(data.subject, "email.delivered")
  await callback(messages[0].subject, "email.delivered", "another@example.com")
  assert.deepEqual(await tick(1), pending)
  await callback(messages[0].subject, "email.delivered")
  await callback(messages[0].subject, "email.delivered")
  assert.deepEqual(await tick(3), { ...pending, delivered: 2, oldestUnconfirmedAt: null, oldestTrackableAt: null })
  assert.equal(heartbeat.alertReceipts.tracked, 0)
  await callback(messages[0].subject, "email.bounced")
  await callback(messages[0].subject, "email.delivered")
  assert.deepEqual(await tick(18), { ...pending, failed: 2, oldestUnconfirmedAt: null, oldestTrackableAt: null })
  assert.equal(messages.length, 1)
  assert.doesNotMatch(JSON.stringify([messages, heartbeat]), /example.com|private-marker|private-project|00000000-aaaa|resend:/)
  assert.doesNotMatch(await (await fetch(origin + "/api/status")).text(), /waitlist|inquiry:|resend:/)
  await tick(92 * 1440)
  assert.equal(db.prepare("SELECT count(*) AS n FROM ci_waitlist_receipts").get().n, 0)
})

test("historical incident and recovery subjects still produce signed markers", async () => {
  for (const subject of ["Smithers CI · incident × 1", "Smithers CI · recovery × 11"]) {
    const keys = []
    const store = { put: async key => { keys.push(key) } }
    const callback = signed({ ...delivered, data: { ...data, subject } })
    const res = await receiveResend(new Request("https://example.com", callback), secret, store)
    assert.equal(res.status, 204)
    assert.deepEqual(keys, [await receiptKey(provider, email) + ":delivered"])
  }
})
