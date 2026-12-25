import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, test } from "node:test"
import { Host } from "../src/Host.ts"
import * as Situation from "../src/Situation.ts"
import { everyMs, history, random, situations } from "./Random.ts"
import { lines, reference } from "./Reference.ts"

const { minutes, seconds } = Situation
const folder = mkdtempSync(join(tmpdir(), "situations-"))
let files = 0
const file = (): string => join(folder, `${files++}.db`)
const ids = (starts: ReadonlyArray<{ readonly id: string }>) => starts.map((start) => start.id).sort()

const stuck = Situation.make({
  id: "deploy-stuck",
  flowId: "ops/rollback-plan",
  by: "deploy",
  lateness: 0,
  when: Situation.absent("deploy.started", "deploy.healthy", minutes(10))
})
const broken = Situation.make({
  id: "ci-broken",
  flowId: "ci/diagnose",
  by: "branch",
  when: Situation.count("ci.failed", 3, minutes(10))
})
const at = (minute: number): number => 1_800_000_000_000 + minutes(minute)
const event = (id: string, type: string, minute: number, data: Situation.Event["data"]): Situation.Event => ({
  id,
  type,
  at: at(minute),
  data
})
/** A host whose clock is a variable. */
const hostAt = (path: string, minute: number, settle = minutes(2)) => {
  const clock = { now: at(minute) }
  return { clock, host: Host.open({ path, next: everyMs, now: () => clock.now, settle }) }
}

describe("crashes", () => {
  test("killed at any point, every delivery repeated: the starts of the log, which are the true ones", () => {
    const cases = Number(process.env["CRASH_CASES"] ?? 150)
    let restarts = 0
    let started = 0
    for (let seed = 1; seed <= cases; seed++) {
      const r = random(seed ^ 0x3333)
      const allowance = 8
      const settle = 12
      const declared = situations(r, allowance)
      const deliveries = history(r, 12 + r.below(30), 60, allowance)
      const path = file()
      let now = 1
      const open = () => Host.open({ path, next: everyMs, now: () => now, settle })
      let host = open()
      for (const situation of declared) host.register(situation)
      let unacknowledged: Array<Situation.Event> = []
      for (const { event, now: arrives } of deliveries) {
        // Event times start at 0; keep them after the registration.
        now = Math.max(now, arrives + 10)
        const moved = { ...event, at: event.at + 10 }
        if (r.below(3) === 0) host.tick()
        const fate = r.below(12)
        if (fate === 0) {
          // The process dies before it records this one, and comes back at once.
          unacknowledged.push(moved)
          host = open()
          restarts++
        } else if (fate === 1) {
          // It dies after recording and before answering: the sender tries again.
          host.ingest([moved])
          unacknowledged.push(moved)
          host = open()
          restarts++
        } else host.ingest(r.below(5) === 0 ? [moved, moved] : [moved])
        if (unacknowledged.length > 0) {
          host.ingest(unacknowledged)
          unacknowledged = []
        }
      }
      now = 400
      host.tick()
      const starts = host.starts()
      started += starts.length
      assert.deepEqual(ids(starts), ids(host.backtest(declared, { since: 1 })), `live is not the backtest, ${seed}`)
      const truth = reference(
        declared,
        deliveries.map(({ event }) => ({ ...event, at: event.at + 10 })),
        { since: 1, until: 400, next: everyMs }
      )
      assert.deepEqual(lines(starts), lines(truth), `not what happened, seed ${seed}`)
      host.close()
    }
    assert.ok(restarts > cases && started > cases * 10, `${restarts} restarts, ${started} starts`)
  })

  test("a killed process: nothing acknowledged is lost, nothing starts twice", async () => {
    const path = file()
    const child = fork(new URL("./victim.ts", import.meta.url), [path], {
      stdio: ["ignore", "inherit", "inherit", "ipc"]
    })
    const acknowledged: Array<string> = []
    await new Promise<void>((resolve) => {
      child.on("message", (id: string) => {
        acknowledged.push(id)
        if (acknowledged.length === 40) child.kill("SIGKILL")
      })
      child.on("exit", () => resolve())
    })
    const { clock, host } = hostAt(path, 60)
    const recorded = new Set([...host.log()].flatMap((row) => row.kind === "event" ? [row.event.id] : []))
    for (const id of acknowledged) assert.ok(recorded.has(id), `${id} was acknowledged and lost`)
    const starts = host.starts().length
    assert.ok(starts > 0, "the victim started nothing")
    // Everything is delivered again.
    host.ingest([...host.log()].flatMap((row) => row.kind === "event" ? [row.event] : []))
    clock.now = at(63)
    host.tick()
    assert.equal(host.starts().length, starts)
    assert.deepEqual(ids(host.starts()), ids(host.backtest(host.situations())))
    host.close()
  })

  test("a commit that fails records nothing, starts nothing and can be sent again", () => {
    const { host } = hostAt(file(), 0)
    host.register(broken)
    host.ingest([event("f1", "ci.failed", 0, { branch: "main" }), event("f2", "ci.failed", 0, { branch: "main" })])
    const third = event("f3", "ci.failed", 0, { branch: "main" })
    // A real fault in the real database: it refuses the start this event causes.
    const db = (host as unknown as { db: DatabaseSync }).db
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON situation_starts BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    assert.throws(() => host.ingest([third]), /disk full/)
    assert.equal([...host.log()].filter((row) => row.kind === "event").length, 2)
    db.exec("DROP TRIGGER fault")
    assert.deepEqual(host.ingest([third]), { recorded: 1, repeated: 0 })
    assert.deepEqual(host.starts().map((start) => start.evidence), [["f1", "f2", "f3"]])
    host.close()
  })

  test("an unusable event refuses the whole delivery", () => {
    const { host } = hostAt(file(), 0)
    host.register(broken)
    const good = event("f1", "ci.failed", 0, { branch: "main" })
    assert.throws(() => host.ingest([good, { ...good, id: "f2", at: Number.NaN }]), RangeError)
    assert.deepEqual(host.ingest([good]), { recorded: 1, repeated: 0 })
    host.close()
  })
})

describe("an outage of the host is not an absence", () => {
  const outage = (settle: number) => {
    const path = file()
    const up = hostAt(path, 0)
    up.host.register(stuck)
    up.host.ingest([event("d1", "deploy.started", 0, { deploy: 1 }), event("d2", "deploy.started", 0, { deploy: 2 })])
    up.host.close()
    // Down from minute 1 to minute 40. Deploy 1 became healthy at minute 5; its sender retries at minute 41.
    const back = hostAt(path, 40, settle)
    back.host.tick()
    back.clock.now = at(41)
    back.host.ingest([event("h1", "deploy.healthy", 5, { deploy: 1 })])
    back.clock.now = at(43)
    back.host.tick()
    const starts = back.host.starts()
    assert.deepEqual(ids(starts), ids(back.host.backtest([stuck])))
    back.host.close()
    return starts.map((start) => start.key)
  }
  test("deadlines wait for senders to catch up", () => assert.deepEqual(outage(minutes(2)), ["2"]))
  test("a start already made stays made in the log, whatever arrives after a restart", () => {
    const path = file()
    const up = hostAt(path, 0)
    up.host.register(stuck)
    up.host.ingest([event("d1", "deploy.started", 0, { deploy: 1 })])
    up.clock.now = up.host.nextDue()!
    up.host.tick()
    assert.equal(up.host.starts().length, 1)
    up.host.close()
    const back = hostAt(path, 11)
    back.clock.now = at(12)
    back.host.ingest([event("h1", "deploy.healthy", 9, { deploy: 1 })])
    back.clock.now = at(14)
    back.host.tick()
    assert.deepEqual(ids(back.host.starts()), ids(back.host.backtest([stuck])))
    back.host.close()
  })
  test("control: without the wait, the healthy deploy raises a false alarm", () =>
    assert.deepEqual(outage(0).sort(), ["1", "2"]))
})

describe("a situation added later", () => {
  test("counts what the log already holds, and starts nothing for what is over", () => {
    const { clock, host } = hostAt(file(), 0)
    host.ingest([event("d1", "deploy.started", 0, { deploy: 1 })])
    clock.now = at(20)
    host.ingest([
      event("d2", "deploy.started", 19, { deploy: 2 }),
      event("f1", "ci.failed", 18, { branch: "main" }),
      event("f2", "ci.failed", 19, { branch: "main" })
    ])
    host.register(stuck)
    host.register(broken)
    assert.deepEqual(host.starts(), [])
    clock.now = at(21)
    host.ingest([event("f3", "ci.failed", 21, { branch: "main" })])
    clock.now = at(29) + 1
    host.tick()
    assert.deepEqual(host.starts().map((start) => [start.situation, start.key]), [["ci-broken", "main"], [
      "deploy-stuck",
      "2"
    ]])
    // Before turning either on, a person could have asked what they would have done.
    assert.deepEqual(host.backtest([stuck]).map((start) => start.key), ["1", "2"])
    host.close()
  })
})

describe("handing starts to a runner", () => {
  test("a start whose runner failed is offered again under the same key; an accepted one is not", async () => {
    const { host } = hostAt(file(), 0)
    host.register(broken)
    host.ingest(["f1", "f2", "f3"].map((id) => event(id, "ci.failed", 0, { branch: "main" })))
    const offered: Array<string> = []
    await assert.rejects(host.dispatch(async ({ idempotencyKey }) => {
      offered.push(idempotencyKey)
      throw new Error("no runner")
    }))
    await host.dispatch(async ({ idempotencyKey, input }) => {
      offered.push(idempotencyKey)
      assert.deepEqual(input, { situation: "ci-broken", key: "main", at: at(0), evidence: ["f1", "f2", "f3"] })
      return "run-1"
    })
    await host.dispatch(() => Promise.reject(new Error("nothing is pending")))
    assert.deepEqual(offered, [offered[0], offered[0]])
    host.close()
  })

  test("a clock that steps back does not undo what was seen", () => {
    const { clock, host } = hostAt(file(), 10)
    host.register(stuck)
    host.ingest([event("d1", "deploy.started", 10, { deploy: 1 })])
    clock.now = at(5)
    host.ingest([event("h0", "deploy.healthy", 5, { deploy: 1 })])
    clock.now = at(20) + seconds(1)
    host.tick()
    assert.deepEqual(host.starts().map((start) => start.key), ["1"])
    assert.deepEqual(ids(host.starts()), ids(host.backtest([stuck])))
    host.close()
  })
})
