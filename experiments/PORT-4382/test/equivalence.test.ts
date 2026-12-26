/**
 * Whatever the runahead does, the run must not be able to tell.
 *
 * Every case drives the unchanged controller twice on the same replies and the
 * same machine, once plain and once with the wrappers, and compares every
 * settled call (identity, order, answer) and every request the model was sent.
 */
import * as Steering from "@smthrs/harness/Steering"
import * as ModelRequest from "@smthrs/model/ModelRequest"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import * as Machine from "../lab/machine.ts"
import * as Lab from "../lab/run.ts"
import * as Time from "../lab/time.ts"
import * as Shadow from "../src/shadow.ts"

const time = Time.real(1 / 100)
const pace = { thinkMs: 500, tokensPerSecond: 60 }
const files = { "src/a.py": "A", "src/b.py": "B", "src/c.py": "C" }
/** Text after the cell, so the whole cell arrives before the reply ends. */
const tail = "Then I will compare what each of these says about the setting before changing anything. ".repeat(4)

interface Case {
  readonly cells: ReadonlyArray<string>
  readonly machine?: Partial<Parameters<typeof Machine.make>[0]>
  readonly plan?: Partial<Lab.Plan>
}

const drive = async (arm: Lab.Arm, given: Case) => {
  const machine = Machine.make({ latency: Machine.remote, time, files, ...given.machine })
  const outcome = await Lab.run({
    arm,
    machine,
    pace,
    time,
    replies: given.cells.map((cell) => Lab.reply(cell, undefined, tail)),
    beforeEnd: Machine.idle(machine),
    ...given.plan
  })
  return { outcome, machine }
}

/** Runs both arms and requires the same run. Returns the runahead side. */
const same = async (given: Case, arm: Lab.Arm = "runahead", lost?: string) => {
  const plain = await drive("original", given)
  const ahead = await drive(arm, given)
  assert.deepEqual(ahead.outcome.calls, plain.outcome.calls)
  assert.deepEqual(ahead.outcome.requests, plain.outcome.requests)
  assert.equal(ahead.outcome.interrupted, plain.outcome.interrupted)
  assert.equal(String(ahead.outcome.failure), String(plain.outcome.failure))
  assert.equal(ahead.outcome.report.diverged ?? 0, 0)
  assert.equal(ahead.outcome.report.lost, lost)
  return { ...ahead, plain }
}

/** The lab's commands run in the tree unless they name another directory. */
const measuresTree = (input: unknown) => !Object.hasOwn(input as object, "cwd")
const remote = { remoteTree: true, policy: { exclusiveTree: true } } as const
const measured = { remoteTree: true, policy: { exclusiveTree: true, measuresTree } } as const
const early = (served: ReadonlyArray<Machine.Served>) => served.filter((request) => request.early).length

describe("a runahead run is the original run, sooner", () => {
  test("independent reads awaited one by one", async () => {
    const cell = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
const c = await ctx.call("grep", { pattern: "def", path: "src" })
ctx.done(a.version + b.version + c.at)`
    const { machine, outcome } = await same({ cells: [cell], plan: remote })
    assert.equal(outcome.report.claimed, 3)
    assert.equal(early(machine.served), 3)
    assert.equal(machine.served.length, 3)
  })

  test("a read whose path comes out of a search, in a later cell too", async () => {
    const first = `const found = await ctx.call("grep", { pattern: "def", path: "src" })
const each = await Promise.all(found.matches.map((match) => ctx.call("read", { path: match.file })))
console.log(each.map((file) => file.content).join())`
    const second = `const again = await ctx.call("read", { path: found.matches[1].file })
ctx.done(again.content + each.length)`
    const { machine, outcome } = await same({ cells: [first, second], plan: remote })
    assert.equal(outcome.report.claimed, 5)
    assert.equal(machine.served.length, 5)
  })

  test("the same question twice is two readings, as before", async () => {
    const cell = `const one = await ctx.call("read", { path: "src/a.py" })
const two = await ctx.call("read", { path: "src/a.py" })
ctx.done(one.version + two.version)`
    const { machine } = await same({ cells: [cell], plan: remote })
    assert.equal(machine.served.length, 2)
  })

  test("a cell that throws leaves the same names behind", async () => {
    const first = `const kept = await ctx.call("read", { path: "src/a.py" })
let half = kept.version
kept.missing.field`
    const second = `const more = await ctx.call("read", { path: "src/" + half.length + ".py" })
ctx.done(more.path + kept.content)`
    const { outcome } = await same({ cells: [first, second], plan: remote })
    assert.equal(outcome.report.claimed, 2)
  })

  test("a checkpoint keeps its place among the calls", async () => {
    const cell = `const a = await ctx.call("read", { path: "src/a.py" })
const pin = await ctx.checkpoint()
await ctx.call("edit", { path: "src/a.py" })
const old = await ctx.call("read", { path: "src/a.py" }, { at: pin })
const b = await ctx.call("read", { path: "src/b.py" })
ctx.done(a.version + old.version + b.version)`
    await same({ cells: [cell], plan: remote })
  })
})

describe("a tree that moves", () => {
  const editing = `const before = await ctx.call("read", { path: "src/a.py" })
await ctx.call("edit", { path: "src/a.py" })
const after = await ctx.call("read", { path: "src/a.py" })
const other = await ctx.call("grep", { pattern: "x", path: "src" })
ctx.done(before.version + " " + after.version + other.at)`

  test("a read after an edit sees the edit", async () => {
    const { outcome } = await same({ cells: [editing], plan: remote })
    assert.match(outcome.calls[2]!, /0\.1/)
    assert.equal(outcome.report.invalidated, 0)
  })

  const command = `const before = await ctx.call("read", { path: "src/a.py" })
const ran = await ctx.call("bash", { command: "make" })
const after = await ctx.call("read", { path: "src/a.py" })
const built = await ctx.call("read", { path: "target/a.txt" })
ctx.done(before.version + ran.stdout + after.version + built.version)`

  test("a command that writes discards what was read past it", async () => {
    const { outcome } = await same({
      cells: [command],
      machine: { commands: { make: { ms: 3000, writes: ["src/a.py"] } }, measured: true },
      plan: measured
    })
    assert.equal(outcome.report.invalidated, 1)
  })

  test("a command that proves it wrote nothing keeps it", async () => {
    const { outcome } = await same({
      cells: [command],
      machine: { commands: { make: { ms: 3000 } }, measured: true },
      plan: measured
    })
    assert.equal(outcome.report.invalidated, 0)
    assert.ok(outcome.report.claimed! >= 2)
  })

  test("a path the measurement prunes is never read past a command", async () => {
    const { machine } = await same({
      cells: [command],
      machine: { commands: { make: { ms: 3000 } }, measured: true },
      plan: measured
    })
    const ran = machine.served.find((request) => request.flow === "bash")!
    const built = machine.served.find((request) => request.json.includes("target/"))!
    assert.ok(built.startedAt >= ran.finishedAt!)
  })

  test("a command that measured another directory proves nothing", async () => {
    const cell = command.replace(`{ command: "make" }`, `{ command: "make", cwd: "/elsewhere" }`)
    const { machine } = await same({
      cells: [cell],
      machine: { commands: { make: { ms: 3000 } }, measured: true },
      plan: measured
    })
    const ran = machine.served.find((request) => request.flow === "bash")!
    assert.equal(machine.served.filter((request) => request.startedAt < ran.finishedAt!).length, 2)
  })

  test("an unmeasured host never reads past a command", async () => {
    const { machine } = await same({ cells: [command], machine: { commands: { make: { ms: 3000 } } }, plan: remote })
    const ran = machine.served.find((request) => request.flow === "bash")!
    assert.ok(machine.served.filter((request) => request.startedAt < ran.finishedAt!).length <= 2)
  })

  const reads = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
console.log(${JSON.stringify("x".repeat(400))})
ctx.done(a.version + b.version)`
  const warm = `const first = await ctx.call("read", { path: "src/c.py" })`

  test("an outside edit while the model writes is noticed by the host's own measurement", async () => {
    // A local host: the controller itself measures the tree before each cell runs.
    const given = (arm: Lab.Arm) => {
      let frame = 0
      const machine = Machine.make({ latency: Machine.remote, time, files })
      return Lab.run({
        arm,
        machine,
        pace,
        time,
        replies: [Lab.reply(warm, undefined, tail), Lab.reply(reads, undefined, tail)],
        // After the cell's reads have come back, before the reply ends.
        beforeEnd: async () => {
          await Machine.idle(machine)()
          if (frame++ === 1) machine.outsider("src/a.py")
        }
      })
    }
    const plain = await given("original")
    const ahead = await given("runahead")
    assert.match(plain.calls[1]!, /0\.1/)
    assert.deepEqual(ahead.calls, plain.calls)
    assert.ok(ahead.report.invalidated! >= 1)
  })

  test("a host that neither measures nor vouches uses nothing read during the reply", async () => {
    const { machine, outcome } = await same({ cells: [reads], plan: { remoteTree: true } })
    assert.ok(outcome.report.invalidated! >= 1)
    assert.ok(machine.served.length > 2)
  })
})

describe("what must never start early", () => {
  test("commands, edits and flows the host reserves", async () => {
    const cell = `await ctx.call("bash", { command: "deploy" })
await ctx.call("edit", { path: "src/a.py" })
await ctx.call("read", { path: "src/b.py" })
ctx.done("ok")`
    const { machine } = await same({
      cells: [cell],
      plan: { remoteTree: true, policy: { exclusiveTree: true, sessionBound: ["read"] } }
    })
    assert.equal(early(machine.served), 0)
  })

  test("a call the host would ask a person about", async () => {
    const cell = `const a = await ctx.call("read", { path: "secret/key" })
const b = await ctx.call("read", { path: "src/b.py" })
ctx.done(a.version + b.version)`
    const { machine } = await same({
      cells: [cell],
      plan: {
        remoteTree: true,
        policy: { exclusiveTree: true, permitted: (_, input) => !JSON.stringify(input).includes("secret") }
      }
    })
    assert.deepEqual(machine.served.filter((request) => request.early).map((request) => request.json), [
      `{"path":"src/b.py"}`
    ])
  })

  test("a refused reading parks the run exactly as it would have", async () => {
    const run = async (arm: Lab.Arm) => {
      const machine = Machine.make({ latency: Machine.remote, time, files })
      const { original } = await import("../lab/harness.ts")
      machine.refusals.set(`{"path":"src/a.py"}`, new original.HarnessError.HarnessError({
        code: "suspended",
        message: "ask first"
      }))
      return Lab.run({
        arm,
        machine,
        pace,
        time,
        ...remote,
        beforeEnd: Machine.idle(machine),
        replies: [Lab.reply(`await ctx.call("read", { path: "src/a.py" })\nctx.done("no")`, undefined, tail)]
      })
    }
    const plain = await run("original")
    const ahead = await run("runahead")
    assert.notEqual(plain.failure, undefined)
    assert.equal(String(ahead.failure), String(plain.failure))
    assert.deepEqual(ahead.calls, plain.calls)
  })
})

describe("wrong guesses and hostile cells", () => {
  test("a branch the look-ahead cannot decide costs readings, not correctness", async () => {
    const cell = `const found = await ctx.call("grep", { pattern: "x", path: "src" })
if (found.matches.length > 0) await ctx.call("read", { path: "src/a.py" })
else await ctx.call("read", { path: "src/zzz.py" })
ctx.done("ok")`
    const { outcome } = await same({ cells: [cell], plan: remote })
    assert.equal(outcome.report.unused, 1)
  })

  test("a loop that never ends without its answer is cut off", async () => {
    const cell = `let page = await ctx.call("read", { path: "src/a.py" })
let turns = 0
while (page.version !== "0.0" && turns++ < 1e9) {}
ctx.done(page.version + turns)`
    const { outcome } = await same({ cells: [cell], plan: remote })
    assert.equal(outcome.report.claimed, 1)
  })

  test("a frame that has spent its budget starts nothing more", async () => {
    const cell = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/" + a.version + ".py" })
ctx.done(b.version)`
    const { outcome } = await same({ cells: [cell], plan: { ...remote, runahead: { budgetMs: 0 } } })
    assert.equal(outcome.report.passes, 1)
    assert.equal(outcome.report.started, 1)
  })

  test("a reply cut short runs nothing, and what was read for it is dropped or reused", async () => {
    const cut = "Next.\n\n```cell\nconst a = await ctx.call(\"read\", { path: \"src/a.py\" })\nconst b = 1\n"
    const whole = Lab.reply(`const a = await ctx.call("read", { path: "src/a.py" })\nctx.done(a.version)`)
    const { outcome } = await same({
      cells: [],
      plan: { ...remote, replies: [cut, whole], stopReasons: ["length", "stop"], maxFrames: 3 }
    })
    assert.equal(outcome.calls.length, 1)
  })

  test("a cell that does not compile starts only what stood before the mistake", async () => {
    const bad = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("bash", { command: "x" )`
    const good = `const c = await ctx.call("read", { path: "src/a.py" })
ctx.done(c.version)`
    const { machine } = await same({ cells: [bad, good], plan: { ...remote, maxFrames: 3 } })
    assert.equal(machine.served.every((request) => request.flow === "read"), true)
  })
})

describe("somebody else speaks up", () => {
  const cell = `const a = await ctx.call("read", { path: "src/a.py" })
await ctx.call("bash", { command: "make" })
const b = await ctx.call("read", { path: "src/b.py" })
console.log(JSON.stringify([a, b]))`
  const says = (text: string, outsideChange = false): Steering.Item => ({
    _tag: "Insert",
    delivery: "steer",
    admittedAt: 0,
    message: ModelRequest.Message.user(text),
    ...(outsideChange ? { outsideChange: true } : {})
  } as Steering.Item)

  const both = async (deliver: (inbox: { queue: Steering.Queue }, machine: Machine.Machine) => Partial<Lab.Plan>) => {
    const run = async (arm: Lab.Arm) => {
      const inbox = { queue: Steering.empty() }
      const machine = Machine.make({ latency: Machine.remote, time, files })
      return Lab.run({
        arm,
        machine,
        time,
        pace,
        inbox,
        ...remote,
        replies: [cell, cell, "ctx.done(\"ok\")"].map((text) => Lab.reply(text, undefined, tail)),
        ...deliver(inbox, machine)
      })
    }
    const plain = await run("original")
    const ahead = await run("runahead")
    assert.deepEqual(ahead.calls, plain.calls)
    assert.deepEqual(ahead.requests, plain.requests)
    assert.equal(ahead.report.lost, undefined)
    return { plain, ahead }
  }

  test("a message during the reply holds the cell, early readings and all", async () => {
    const { plain, ahead } = await both((inbox, machine) => {
      let replies = 0
      return {
        beforeEnd: async () => {
          await Machine.idle(machine)()
          if (replies++ === 0) inbox.queue = Steering.enqueue(inbox.queue, says("stop and look at b first"))
        }
      }
    })
    assert.ok(plain.requests[1]!.includes("stop and look at b first"))
    assert.equal(plain.calls.length, 3)
    assert.ok(ahead.report.started! > 0)
  })

  test("a change announced while a command runs refuses the calls after it", async () => {
    const { plain } = await both((inbox, machine) => {
      const { serve } = machine
      let told = false
      const announcing = (name: string, input: unknown, early: boolean) =>
        Effect.tap(serve(name, input, early), () =>
          Effect.sync(() => {
            if (name !== "bash" || told) return
            told = true
            inbox.queue = Steering.enqueue(inbox.queue, says("b.py changed", true))
          }))
      return { machine: { ...machine, serve: announcing }, beforeEnd: Machine.idle(machine) }
    })
    assert.match(plain.calls[2]!, /./)
    assert.ok(plain.requests[1]!.includes("Outside changes are pending"))
  })
})

describe("a shadow realm that breaks", () => {
  const cell = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
ctx.done(a.version + b.version)`

  test("one that never loads leaves the run as it was", async () => {
    const { machine } = await same({
      cells: [cell],
      plan: { ...remote, runahead: { runtime: () => Promise.reject(new Error("no image")) } }
    }, "runahead", "no image")
    assert.equal(early(machine.served), 0)
  })

  /** A runtime whose realms stop opening once `dead` says so. */
  const mortal = (dead: () => boolean) => async () => {
    const real = await Shadow.load()
    const guarded = <A extends ReadonlyArray<never>, B>(make: (...given: A) => B) => (...given: A) => {
      if (dead()) throw new Error("out of memory")
      return make(...given)
    }
    return {
      ...real,
      sessions: { open: guarded(real.sessions.open as never), restore: guarded(real.sessions.restore as never) }
    } as Shadow.Runtime
  }
  const cells = [cell.replace(/^ctx.done.*$/m, ""), "ctx.done(a.version + b.version)"]

  test("one that cannot be opened does too", async () => {
    const { machine } = await same(
      { cells, plan: { ...remote, runahead: { runtime: mortal(() => true) } } },
      "runahead",
      "out of memory"
    )
    assert.equal(early(machine.served), 0)
  })

  test("one that dies after it has started readings does too", async () => {
    let dead = false
    const plan = {
      ...remote,
      runahead: { runtime: mortal(() => dead) },
      beforeEnd: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        dead = true
      }
    }
    const plain = await drive("original", { cells, plan })
    dead = false
    const ahead = await drive("runahead", { cells, plan })
    assert.deepEqual(ahead.outcome.calls, plain.outcome.calls)
    assert.deepEqual(ahead.outcome.requests, plain.outcome.requests)
    assert.equal(ahead.outcome.report.lost, "the shadow realm fell out of step")
    assert.ok(early(ahead.machine.served) > 0)
  })
})

describe("limits", () => {
  test("a cell that makes too many calls is rolled back in both realms", async () => {
    const many = `var count = 0
for (; count < 70; count++) await ctx.call("read", { path: "src/n" + count })`
    const next = `ctx.done(typeof count)`
    const { outcome } = await same({ cells: [many, next], plan: remote })
    assert.equal(outcome.calls.length, 64)
  })
})

describe("crash and resume", () => {
  const cells = [
    `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
await ctx.call("edit", { path: "src/a.py" })
const c = await ctx.call("read", { path: "src/a.py" })
console.log(a.version, b.version, c.version)`,
    `const d = await ctx.call("read", { path: "src/c.py" })
ctx.done(a.version + c.version + d.version)`
  ]
  for (const crashAfter of [1, 2, 3, 4, 5]) {
    test(`after ${crashAfter} settled calls`, async () => {
      const whole = await drive("original", { cells, plan: remote })
      const machine = Machine.make({ latency: Machine.remote, time, files })
      const plan = {
        arm: "runahead" as const,
        machine,
        pace,
        time,
        replies: cells.map((cell) => Lab.reply(cell, undefined, tail)),
        beforeEnd: Machine.idle(machine),
        ...remote
      }
      const cut = await Lab.run({ ...plan, crashAfter })
      assert.equal(cut.interrupted, true)
      const from = machine.served.length
      const resumed = await Lab.run({ ...plan, journal: cut.journal })
      assert.deepEqual(resumed.calls, whole.outcome.calls)
      assert.deepEqual(resumed.requests.length, whole.outcome.requests.length)
      assert.equal(resumed.report.diverged, 0)
      // Nothing the journal already holds is asked again, early or otherwise.
      assert.equal(machine.served.length - from, 5 - crashAfter)
      assert.equal(machine.served.filter((request) => request.flow === "edit").length, 1)
    })
  }
})

describe("the checks are what makes it safe", () => {
  test("without them, the same comparison fails", async () => {
    const cell = `const ran = await ctx.call("bash", { command: "make" })
const after = await ctx.call("read", { path: "src/a.py" })
ctx.done(ran.stdout + after.version)`
    const given = {
      cells: [cell],
      machine: { commands: { make: { ms: 3000, writes: ["src/a.py"] } }, measured: true },
      plan: { ...measured, runahead: { unsafelyTrustEverything: true } }
    }
    const plain = await drive("original", given)
    const ahead = await drive("runahead", given)
    assert.notDeepEqual(ahead.outcome.calls, plain.outcome.calls)
  })
})

describe("looking ahead by text alone", () => {
  test("finds what is written out and nothing that is worked out", async () => {
    const cell = `const found = await ctx.call("grep", { pattern: "def", path: "src" })
const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: found.matches[1].file })
if (a.version === "0.0") await ctx.call("read", { path: "src/c.py" })
await ctx.call("edit", { path: "src/a.py" })
const c = await ctx.call("read", { path: "src/a.py" })
ctx.done(a.version + b.version + c.version)`
    const { machine, outcome } = await same({ cells: [cell], plan: { ...remote, runahead: { by: "text" } } })
    assert.equal(outcome.report.claimed, 2)
    assert.equal(machine.served.length, 6)
  })

  test("a write it cannot see still throws away what was read before it", async () => {
    const hidden = [
      `const other = ctx; await other.call("edit", { path: "src/b.py" })`,
      `const save = (path) => ctx["call"]("edit", { path }); await save("src/b.py")`,
      `await Reflect.get(ctx, "call")("bash", { command: "touch" })`
    ]
    for (const write of hidden) {
      const cell = `const a = await ctx.call("read", { path: "src/a.py" })
${write}
const b = await ctx.call("read", { path: "src/b.py" })
ctx.done(a.version + b.version)`
      const { machine, outcome } = await same({
        cells: [cell],
        machine: { commands: { touch: { writes: ["src/b.py"] } } },
        plan: { ...remote, runahead: { by: "text" } }
      })
      // Both reads went early; the one the write made stale was asked for again.
      assert.equal(early(machine.served), 2, write)
      assert.equal(outcome.report.claimed, 1, write)
      assert.equal(machine.served.length, 4, write)
      assert.equal(JSON.parse(outcome.calls[2]!)[2].value.version, "0.1", write)
    }
  })
})

describe("the current-stack arm", () => {
  test("overlaps what Promise.all queued and stops at a write", async () => {
    const cell = `const [a, b, , c] = await Promise.all([
  ctx.call("read", { path: "src/a.py" }),
  ctx.call("read", { path: "src/b.py" }),
  ctx.call("edit", { path: "src/a.py" }),
  ctx.call("read", { path: "src/a.py" })
])
ctx.done(a.version + b.version + c.version)`
    const { machine, outcome } = await same({ cells: [cell], plan: remote }, "overlap")
    assert.equal(outcome.report.claimed, 2)
    assert.equal(machine.served.length, 4)
  })

  test("does nothing for calls awaited one by one", async () => {
    const cell = `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
ctx.done(a.version + b.version)`
    const { outcome } = await same({ cells: [cell], plan: remote }, "overlap")
    assert.equal(outcome.report.started, 0)
  })
})
