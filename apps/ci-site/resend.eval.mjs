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
