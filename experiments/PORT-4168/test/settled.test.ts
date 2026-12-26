import { hasSmithersErrorShape, SmithersError } from "@smthrs/errors"
import { Connectors, Core } from "@smthrs/integrations"
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { start } from "../bench/provider.ts"
import { contracts } from "../src/contracts.ts"
import { toError } from "../src/settle.ts"
import { issue, open, truth } from "./open.ts"

let provider: Awaited<ReturnType<typeof start>>
let count = 0
const directory = mkdtempSync(join(tmpdir(), "port-4168-test-"))
const file = () => join(directory, `${count++}.db`)
before(async () => { provider = await start() })
after(() => provider.close())

/** Kills a process with SIGKILL while its write is unanswered, then settles from the file alone. */
const crash = async (job: string) => {
  const path = file()
  const child = fork(new URL("./crash-child.ts", import.meta.url).pathname, [provider.url, path, job], { stdio: "ignore" })
  const { ledger, settler } = await open(provider.url, path)
  while (ledger.get("k")?.attempt !== 1) await sleep(5)
  await sleep(50)
  const died = new Promise((done) => child.once("exit", (_code, signal) => done(signal)))
  child.kill("SIGKILL")
  assert.equal(await died, "SIGKILL")
  assert.deepEqual(ledger.unsettled(), ["k"])
  return settler.settle("k")
}

test("a killed process's write that landed is found, not repeated", async () => {
  const job = "[late:700] crash landed"
  const verdict = await crash(job)
  assert.equal(verdict.state, "landed")
  assert.equal(verdict.state === "landed" && verdict.via, "search")
  assert.equal((await truth(provider.url)).effects[job], 1)
})

test("a killed process's write that never landed is sent once more", async () => {
  const job = "[late:600000] crash lost"
  assert.equal((await crash(job)).state, "landed")
  assert.equal((await truth(provider.url)).effects[job], 1)
})

test("eight settlers over two connections send a lost write once more, not eight times", async () => {
  const job = "[drop-before] race"
  const path = file()
  const a = await open(provider.url, path)
  const b = await open(provider.url, path)
  const answers = await Promise.all(
    Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).settler.run("k", "jira-software", issue(job)))
  )
  assert.equal(new Set(answers.map((v) => JSON.stringify(v))).size, 1)
  assert.equal(a.ledger.get("k")!.attempt, 2)
  assert.equal((await truth(provider.url)).effects[job], 1)
})

test("one key never means two writes", async () => {
  const { settler } = await open(provider.url, file())
  await settler.run("k", "jira-software", issue("[ok] first"))
  assert.throws(() => settler.run("k", "jira-software", issue("[ok] second")), SmithersError)
  assert.equal((await truth(provider.url)).effects["[ok] second"], undefined)
})

test("a teammate's later move is reported, not undone", async () => {
  const { settler } = await open(provider.url, file())
  const verdict = await settler.run("k", "trello", { cardId: "[taken-over] card", listId: "done" })
  assert.equal(verdict.state, "undecided")
  const card = (await truth(provider.url)).cards["[taken-over] card"]
  assert.deepEqual([card.list, card.clobbered], ["teammate", false])
})

test("a provider callback settles a message that cannot be searched, even after the caller gave up", async () => {
  const { ledger, settler } = await open(provider.url, file(), { patienceMs: 300 })
  const sms = { accountSid: `AC${"0".repeat(32)}`, to: "+15005550006", from: "+15005550001", body: "[drop-after] sms" }
  assert.equal((await settler.run("k", "twilio", sms)).state, "undecided")
  assert.equal(settler.report("not-ours", { sid: "SM0" }), false)
  assert.equal(settler.report(ledger.get("k")!.identity, { sid: "SM1" }), true)
  assert.equal((await settler.settle("k")).state, "landed")
  assert.equal((await truth(provider.url)).effects["[drop-after] sms"], 1)
})

test("an unsearchable write is never repeated and says what to check", async () => {
  const { settler } = await open(provider.url, file())
  const verdict = await settler.run("k", "telegram", { chatId: 1, text: "[drop-after] hi" })
  assert.equal(verdict.state, "undecided")
  assert.equal((await truth(provider.url)).effects["[drop-after] hi"], 1)
})

test("a refusal is final after one request", async () => {
  const { ledger, settler } = await open(provider.url, file())
  assert.deepEqual(await settler.run("k", "jira-software", issue("[refuse] x")), { state: "not-applied", reason: "rejected" })
  assert.equal(ledger.get("k")!.attempt, 1)
})

test("control: trusting a miss at once duplicates a late write", async () => {
  const { settler } = await open(provider.url, file(), { settleMs: 0 })
  await settler.run("k", "jira-software", issue("[late:700] control"))
  await sleep(900)
  assert.equal((await truth(provider.url)).effects["[late:700] control"], 2)
})

test("known limit: a write that lands after the horizon is duplicated", async () => {
  const { settler } = await open(provider.url, file(), { settleMs: 500 })
  await settler.run("k", "jira-software", issue("[late:1200] limit"))
  await sleep(1400)
  assert.equal((await truth(provider.url)).effects["[late:1200] limit"], 2)
})

test("the failure keeps the shipped error shape; the shipped action boundary drops the key", () => {
  const error = toError("k", { state: "undecided", check: "look" })
  assert.ok(hasSmithersErrorShape(error))
  assert.deepEqual(error.details!["settlement"], { key: "k", state: "undecided", check: "look" })
  const shipped = Core.ActionFailure.fromIntegrationError(
    new Core.IntegrationError.IntegrationError("delivery-failed", "lost", { ...error.details })
  )
  assert.equal(shipped.outcomeUnknown, true)
  assert.equal("settlement" in shipped, false)
})

test("stamping adds only the identity to the catalog's own request", () => {
  const all = contracts({ settleMs: 1, callbackUrl: "http://127.0.0.1:9/" })
  for (const [service, strip] of [
    ["linear", (b: any) => { delete b.variables.input.id }],
    ["jira-software", (b: any) => { b.fields.labels.pop(); if (b.fields.labels.length === 0) delete b.fields.labels }],
    ["twilio", (b: any) => { delete b.StatusCallback }]
  ] as const) {
    const index = Connectors.operations.findIndex((o) => o.service === service && o.kind === "write")
    const plan = Connectors.operations[index]!.request(Connectors.examples[index]!.input)
    const contract = all[service]!
    assert.ok("stamp" in contract)
    const copy = structuredClone(contract.stamp(plan, "id"))
    strip(copy.body)
    assert.deepEqual(copy, structuredClone(plan), service)
  }
})
