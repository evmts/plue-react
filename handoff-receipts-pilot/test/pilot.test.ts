import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { specs } from "../fixtures/specs.ts"
import { log } from "../src/log.ts"
import { recorded, traces } from "../src/main.ts"
import { page } from "../src/page.ts"
import { type Entry, fromControl, receipts, render } from "../src/receipts.ts"
import { answer, type Arm, fields, median, options, type Result, schedule, score } from "../src/trial.ts"

const ids = specs.map((spec) => spec.id)

test("a session the real engine recorded supplies who, what was saved and what waits", () => {
  const rows = receipts(recorded)
  assert.deepEqual(
    rows.map(({ agent, from, saved, status, unconfirmed, waiting }) => ({ agent, from, saved, status, unconfirmed, waiting })),
    [
      { agent: "lead", from: undefined, saved: [], status: "running", unconfirmed: [], waiting: undefined },
      { agent: "planner", from: "lead", saved: ["docs/plan.md"], status: "completed", unconfirmed: [], waiting: undefined },
      { agent: "builder", from: "lead", saved: ["src/retry.ts"], status: "completed", unconfirmed: [], waiting: undefined },
      {
        agent: "reviewer", from: "lead", saved: ["docs/review.md"], status: "suspended", unconfirmed: [],
        waiting: { reason: "approval", question: "Ship the retry change?" }
      }
    ]
  )
})

test("the twelve traces are fixed", () => {
  assert.equal(ids.length, 12)
  assert.equal(createHash("sha256").update(JSON.stringify(traces)).digest("hex"), "e929b63affc26eba02fc24b5438d14d211b8c1c15df6a6d176c4ba36084a2f66")
})

for (const spec of specs) {
  test(`${spec.id}: receipts match the spec, in handoff order`, () => {
    const rows = receipts(traces[spec.id]!).filter((row) => row.from !== undefined)
    assert.deepEqual(rows.map((row) => [row.agent, row.from, row.status, row.waiting?.question]),
      spec.agents.map((agent) => [agent.name, agent.from ?? "lead", agent.ends, agent.asks]))
    const files = (index: number, saved: boolean) => {
      const agent = spec.agents[index]!
      return [...new Set(agent.work.filter((b) => b.saved === saved).flatMap((b) => b.files.map((f) => `${agent.folder}/${f}`)))]
    }
    rows.forEach((row, index) => {
      assert.deepEqual(row.saved, files(index, true))
      assert.deepEqual(row.unconfirmed, files(index, false).filter((path) => !row.saved.includes(path)))
    })
  })

  // The log must be a fair opponent: a careful reader can get full marks from it.
  test(`${spec.id}: the log alone also answers all three questions`, () => {
    const lines = log(traces[spec.id]!).split("\n").map((line) => line.replace(/^\[.*?\] /, "").split("  "))
    const agents = lines.filter(([, type, facts]) => type === "run-decision" && /^decision=created parent=/.test(facts!))
    const who = agents[spec.target - 1]![0]!
    const own = lines.filter(([agent]) => agent === who)
    const bundles = own.filter(([, type]) => type === "diff-bundle-captured")
      .map(([, , facts]) => /bundle=(\w+) changedPaths=(\S+)/.exec(facts!)!)
    const landed = new Set(own.filter(([, type]) => type === "copy-back-settled").map(([, , facts]) => /bundle=(\w+)/.exec(facts!)![1]))
    const saved = [...new Set(bundles.filter(([, id]) => landed.has(id)).flatMap(([, , paths]) => paths!.split(",")))]
    assert.deepEqual({
      who,
      where: bundles[0]![2]!.split(",")[0]!.replace(/\/[^/]+$/, ""),
      saved: saved.length === 0 ? "Nothing confirmed saved" : saved.sort().join(" and ")
    }, answer(spec))
  })

  test(`${spec.id}: each question has one right option and real distractors`, () => {
    for (const field of fields) {
      const choices = options(spec)[field]
      assert.ok(choices.length >= 3)
      assert.equal(new Set(choices).size, choices.length)
      assert.ok(choices.includes(answer(spec)[field]))
    }
  })

  test(`${spec.id}: no agent takes control from a run that already ended`, () => {
    const ended = new Map<string, number>()
    for (const entry of traces[spec.id]!) {
      const payload = entry.payload as { decision?: string; status?: string; parentExecutionId?: string }
      if (payload.decision === "created" && payload.parentExecutionId !== undefined) {
        assert.ok(!ended.has(payload.parentExecutionId))
      }
      if (payload.decision === "transitioned" && payload.status !== "suspended") ended.set(entry.runId, entry.emittedAtMs)
    }
  })
}

test("fold ignores order and duplicates, and keeps attempts and unknown facts apart", () => {
  const entries = traces.t08!
  assert.deepEqual(receipts([...entries].reverse()), receipts(entries))
  assert.deepEqual(receipts([...entries, ...entries]), receipts(entries))
  // A copy-back from another attempt confirms nothing.
  const other = entries.map((entry) => entry.eventType.endsWith("copy-back-settled")
    ? { ...entry, payload: { ...entry.payload as object, attempt: 2 } }
    : entry)
  assert.ok(receipts(other).every((row) => row.saved.length === 0))
  assert.deepEqual(receipts([]), [])
  assert.deepEqual(receipts([{ runId: "x", seq: 0, emittedAtMs: 0, eventType: "flows.engine.run-decision", payload: null }]), [])
})

test("a missing record is shown as missing, never guessed", () => {
  const bare = traces.t01!.filter((entry) => !entry.eventType.includes("bundle"))
  const text = render(receipts(bare))
  assert.equal(text.match(/no file change recorded/g)?.length, 3)
  assert.doesNotMatch(text, /saved /)
  // The parent's own journal is absent: name it by id instead of inventing a name.
  const orphan = traces.t01!.filter((entry) => entry.runId !== "session-1")
  assert.equal(receipts(orphan)[0]!.from, "session-1")
})

test("control envelopes unwrap, and a rewound generation is dropped", () => {
  const wrap = (entry: Entry, generation: number) => ({
    kind: "control.engine.event",
    payload: {
      version: 1, executionId: entry.runId, generation, sequence: entry.seq,
      emittedAtMs: entry.emittedAtMs, eventType: entry.eventType, payload: entry.payload
    }
  })
  const once = traces.t01!.map((entry) => wrap(entry, 0))
  assert.deepEqual(receipts(fromControl(once)), receipts(traces.t01!))
  const planner = receipts(traces.t01!)[1]!.runId
  const rewound = traces.t01!.filter((entry) => entry.runId === planner && entry.seq < 4).map((entry) => wrap(entry, 1))
  const row = receipts(fromControl([...once, ...rewound, { kind: "control.run.running", payload: null }]))[1]!
  assert.deepEqual([row.agent, row.status, row.saved], ["planner", "running", []])
})

test("journaled text cannot drive the terminal or forge a line", () => {
  const hostile = JSON.parse(JSON.stringify(traces.t01).replaceAll("Ship the retry change?", "ok\\u001b[2J\\n4. ghost took control"))
  for (const text of [render(receipts(hostile)), log(hostile)]) {
    assert.doesNotMatch(text, /\u001b/)
    assert.doesNotMatch(text, /^4\. ghost/m)
  }
})

test("the schedule is counterbalanced", () => {
  const trials = schedule(ids)
  assert.equal(trials.length, 72)
  const count = (match: (trial: typeof trials[number]) => boolean, arm: Arm) =>
    trials.filter((trial) => match(trial) && trial.arm === arm).length
  for (const arm of ["log", "receipts"] as const) {
    for (let v = 1; v <= 6; v += 1) assert.equal(count((t) => t.volunteer === v, arm), 6)
    for (const id of ids) assert.equal(count((t) => t.trace === id, arm), 3)
    for (let p = 0; p < 12; p += 1) assert.equal(count((t) => t.position === p, arm), 3)
  }
  for (let v = 1; v <= 6; v += 1) assert.equal(new Set(trials.filter((t) => t.volunteer === v).map((t) => t.trace)).size, 12)
  for (const target of [1, 2, 3]) assert.equal(specs.filter((spec) => spec.target === target).length, 4)
})

/** Made-up answers that only exercise the scorer; they say nothing about people. */
const simulated = (wrong: Record<Arm, number>, ms: Record<Arm, number>): Array<Result> => {
  const seen = { log: 0, receipts: 0 }
  return schedule(ids).map((trial) => {
    const key = answer(specs.find((spec) => spec.id === trial.trace)!)
    const miss = seen[trial.arm]++ < wrong[trial.arm]
    return { ...trial, ms: ms[trial.arm], answer: miss ? { ...key, saved: "wrong" } : key }
  })
}

test("the rule decides at its exact edges", () => {
  const same = { log: 100, receipts: 100 }
  // 36 trials an arm: 33 right is 91.7%, 32 is 88.9%; 20 points is 7.2 trials, so 8 more.
  assert.equal(score(specs, simulated({ log: 11, receipts: 3 }, same)).verdict, "GO")
  assert.equal(score(specs, simulated({ log: 36, receipts: 4 }, same)).verdict, "KILL")
  assert.equal(score(specs, simulated({ log: 10, receipts: 3 }, same)).verdict, "KILL")
  assert.equal(score(specs, simulated({ log: 36, receipts: 0 }, { log: 100, receipts: 101 })).verdict, "KILL")
  assert.equal(median([4, 1, 3, 2]), 2.5)
})

test("partial, repeated, unscheduled or untimed answers give no verdict", () => {
  const all = simulated({ log: 36, receipts: 0 }, { log: 100, receipts: 100 })
  assert.equal(score(specs, []).verdict, "INCOMPLETE")
  assert.equal(score(specs, all.slice(1)).verdict, "INCOMPLETE")
  assert.equal(score(specs, [...all, all[0]!]).verdict, "INCOMPLETE")
  assert.equal(score(specs, [{ ...all[0]!, arm: all[0]!.arm === "log" ? "receipts" : "log" }, ...all.slice(1)]).verdict, "INCOMPLETE")
  assert.equal(score(specs, [{ ...all[0]!, ms: 0 }, ...all.slice(1)]).verdict, "INCOMPLETE")
})

test("the page is offline, self-contained and holds no answer key", () => {
  const html = page(specs, traces)
  assert.doesNotMatch(html, /https?:|fetch\(|XMLHttpRequest|src=/)
  assert.match(html, /default-src 'none'/)
  const data = JSON.parse(/id="data">(.*?)<\/script>/s.exec(html)![1]!)
  assert.deepEqual(Object.keys(data.items.t01).sort(), ["log", "options", "receipts", "turn"])
})
