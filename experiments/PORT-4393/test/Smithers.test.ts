/** Against the package as it is: what it cannot say today, and what must stay the same. */
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Requery } from "../baseline/Requery.ts"
import { Effect, next, Redacted, Schema, Triggers } from "../baseline/Smithers.ts"
import * as Today from "../baseline/Today.ts"
import { day, factory, generate, once, roughDelay, start, usual } from "../bench/Factory.ts"
import { backtest } from "../src/Engine.ts"
import { Host } from "../src/Host.ts"
import * as Situation from "../src/Situation.ts"
import { everyMs, history, random, situations } from "./Random.ts"
import { lines, reference } from "./Reference.ts"

const { Cron, Scheduler, Trigger, Webhook } = Triggers
const { hours, minutes } = Situation
const folder = mkdtempSync(join(tmpdir(), "situations-smithers-"))

describe("the limit today", () => {
  const row = (on: string) => ({ on, flow: "ops/rollback-plan", title: "Deploy stuck" })
  const decodes = (value: unknown): boolean =>
    Effect.runSync(Effect.exit(Schema.decodeUnknownEffect(Trigger.ManifestRow)(value)))._tag === "Success"
  test("a trigger row names one push, one pull request, a person or a clock, and nothing else", () => {
    for (const on of ["github.push", "github.pull_request", "manual"]) assert.ok(decodes(row(on)), on)
    assert.ok(decodes({ ...row("cron"), cron: "*/5 * * * *" }))
    for (const on of ["deploy.started", "absent", "count", "sequence", "run.settled"]) assert.ok(!decodes(row(on)), on)
  })
})

describe("one meaning, three implementations", () => {
  test("the SQL re-query agrees with the definitions on random histories", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = random(seed)
      const declared = situations(r, 0)
      const events = history(r, 4 + r.below(26), 50, 1).map((row) => row.event)
        .sort((a, b) => Situation.before(a, b) ? -1 : 1)
      const asked = new Requery(":memory:", declared, { next: everyMs, since: 0 })
      for (const event of events) asked.ingest([event], event.at)
      asked.tick(200)
      assert.deepEqual(
        lines(asked.starts()),
        lines(reference(declared, events, { since: 0, until: 200, next: everyMs })),
        `seed ${seed}`
      )
    }
  })

  const traffic = { ...usual, days: 7, repos: 2, delay: roughDelay }
  const { deliveries, happened } = generate(traffic)
  const until = start + 8 * day
  const truth = lines(reference(factory(0, 2), happened, { since: start, until, next }))
  test("a week of factory traffic, late and repeated: the matcher starts exactly what is true", () => {
    const allowance = minutes(15)
    const found = backtest(factory(allowance, 2), once(deliveries), { next, since: start, until: until + allowance })
    assert.ok(truth.length > 100, `${truth.length} starts`)
    assert.deepEqual(lines(found), truth)
  })
  test("control: answering on arrival from the same late deliveries is not exact", () => {
    const found = backtest(factory(0, 2), once(deliveries), { next, since: start, until })
    assert.notDeepEqual(lines(found), truth)
  })
  test("the polling flow finds the same starts, later, and mostly finds nothing", async () => {
    const some = factory(minutes(15), 2).slice(0, 6)
    const rows = once(deliveries).filter((row) => row.now < start + day)
    const until = start + day + hours(5)
    const polled = await Today.poll(some, rows, { cron: "*/5 * * * *", since: start, until, step: minutes(5) })
    const direct = backtest(some, rows, { next, since: start, until })
    assert.deepEqual(lines(polled.starts), lines(direct))
    assert.ok(polled.polls > 300 && polled.idle / polled.polls > 0.8, `${polled.idle} of ${polled.polls} idle`)
  })
  test("the webhook door starts one run for each event", async () => {
    const events = once(deliveries).slice(0, 50).map((row) => row.event)
    assert.equal(await Today.oneRunEach(events), 50)
  })
})

describe("what stays the package's", () => {
  test("an overdue boundary is the occurrence the scheduler would fire, across both clock changes", () => {
    for (const zone of ["America/New_York", "Europe/Berlin", "Australia/Lord_Howe", "UTC"]) {
      for (const [cron, within] of [["30 2 * * *", 20], ["15 */6 * * *", 45], ["0 9 * * 1-5", 30]] as const) {
        const since = Date.parse("2026-01-01T00:00:00.000Z")
        const until = Date.parse("2026-12-31T00:00:00.000Z")
        const declared = Situation.make({
          id: "watch",
          flowId: "f",
          when: Situation.overdue("never", cron, zone, minutes(within))
        })
        const parsed = Effect.runSync(Cron.parse(cron, zone))
        const boundaries: Array<Date> = []
        for (let from = since; from < until; from += 30 * day) {
          const to = Math.min(from + 30 * day, until)
          boundaries.push(...Effect.runSync(Cron.occurrencesBetween(parsed, new Date(from), new Date(to))))
        }
        assert.deepEqual(
          backtest([declared], [], { next, since, until: until + minutes(within) + 1 }).map((start) => start.id),
          boundaries.map((boundary) => Scheduler.idempotencyKey("watch", boundary.getTime())),
          `${cron} ${zone}`
        )
      }
    }
  })

  test("starts go through the package's Runner, and the door still verifies bytes first", async () => {
    let now = start
    const host = Host.open({ path: join(folder, "runner.db"), next, now: () => now, settle: 0 })
    host.register(factory(0)[0]!)
    // A key made up for this test.
    const sign = (body: Uint8Array) => createHmac("sha256", "test-only").update(body).digest("hex")
    const verify = Webhook.makeSignatureVerifier({
      header: "x-signature",
      expected: (body: Uint8Array) => Effect.succeed(new TextEncoder().encode(sign(body)))
    })
    const credential = Redacted.make({ id: "events", name: "events" })
    const deliver = async (event: Situation.Event, signature?: string): Promise<boolean> => {
      const body = new TextEncoder().encode(JSON.stringify(event))
      const headers = { "x-signature": signature ?? sign(body) }
      const checked = verify({ body, headers, idempotencyKey: event.id }, credential)
      const verified = await Effect.runPromise(Effect.exit(checked))
      if (verified._tag === "Failure") return false
      host.ingest([JSON.parse(new TextDecoder().decode(body))])
      return true
    }
    const failed = (id: string): Situation.Event => ({
      id,
      type: "ci.failed",
      at: ++now,
      data: { repo: 0, branch: "main" }
    })
    assert.equal(await deliver(failed("1")), true)
    assert.equal(await deliver(failed("2")), true)
    assert.equal(await deliver(failed("forged"), "00"), false)
    assert.equal(host.starts().length, 0)
    assert.equal(await deliver(failed("3")), true)
    const received: Array<unknown> = []
    const runner = Scheduler.makeNoopRunner({
      start: (input: { readonly idempotencyKey: string }) =>
        Effect.sync(() => {
          received.push(input)
          return "run-1"
        })
    })
    await host.dispatch((input) => Effect.runPromise(runner.start(input)))
    assert.deepEqual(received, [{
      flowId: "ci/diagnose",
      input: { situation: "ci-broken", key: "[\"0\",\"main\"]", at: now, evidence: ["1", "2", "3"] },
      idempotencyKey: "[\"ci-broken\",\"[\\\"0\\\",\\\"main\\\"]\",\"3\"]"
    }])
    assert.deepEqual(host.pending(), [])
    host.close()
  })
})
