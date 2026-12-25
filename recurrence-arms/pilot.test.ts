import assert from "node:assert/strict"
import { test } from "node:test"
import { arms, clarify, nearestRegion, preflight } from "./arms.ts"
import { cases, controls, failures } from "./cases.ts"
import { type Agent, episode, midpoint, scripted } from "./replay.ts"
import { facts, grid } from "./run.ts"
import { check, type Run, score } from "./score.ts"
import { apply, Match } from "./tool.ts"

test("the grid is 12 failures and 12 controls, four arms, three repeats", async () => {
  assert.equal(failures.length, 12)
  assert.equal(controls.length, 12)
  assert.equal(new Set(cases.map((c) => c.id)).size, 24)
  assert.equal((await grid(midpoint, 0)).length, 288)
})

test("on the real tool every failure draft goes wrong and every fix is right", async () => {
  for (const item of failures) {
    const draft = await apply(item.files, item.draft)
    assert.equal(draft.ok, item.group === "silent", item.id)
    assert.notDeepEqual(draft.files, item.expected, item.id)
    const fixed = await apply(item.files, item.fixed!)
    assert.ok(fixed.ok, item.id)
    assert.deepEqual(fixed.files, item.expected, item.id)
  }
})

test("a refused draft changes no file", async () => {
  for (const item of failures.filter((c) => c.group !== "silent")) {
    assert.deepEqual((await apply(item.files, item.draft)).files, item.files, item.id)
  }
})

test("on the real tool every control is right, and spoiling one makes it wrong", async () => {
  for (const item of controls) {
    assert.deepEqual((await apply(item.files, item.draft)).files, item.expected, item.id)
    if (item.spoiled) assert.notDeepEqual((await apply(item.files, item.spoiled)).files, item.expected, item.id)
  }
})

test("messages hold the facts each group says they do", async () => {
  const { controlsStoppedByPreflight, rows } = await facts()
  for (const row of rows) {
    assert.equal(row.enoughNow, row.group === "explained", row.case)
    assert.equal(row.enoughWithClearerError, row.group !== "silent", row.case)
    assert.equal(row.enoughWithPreflight, row.group !== "opaque", row.case)
  }
  assert.deepEqual(controlsStoppedByPreflight, controls.filter((c) => c.spoiled).map((c) => c.id))
})

test("preflight lets every right patch for a failure through", async () => {
  for (const item of failures) assert.equal(await preflight(item.files, item.fixed!), undefined, item.id)
})

test("a clearer error keeps the original text and leaves other errors alone", async () => {
  for (const item of failures) {
    const real = await apply(item.files, item.draft)
    if (real.ok) continue
    const message = clarify(item.files, item.draft, real.message)
    assert.ok(message.startsWith(real.message), item.id)
    assert.equal(message === real.message, item.group === "explained", item.id)
  }
})

test("upstream nearest needs the first line to match; the fallback does not", () => {
  const file = "a = 1\nlong_name = 2\n"
  assert.equal(Match.nearest(file, "# gone\nlong_name = 2"), undefined)
  assert.match(nearestRegion(file, ["# gone", "long_name = 2"])!, /long_name = 2/)
  assert.equal(nearestRegion(file, ["nothing here"]), undefined)
})

test("replays repeat exactly and no arm changes an agent's luck", async () => {
  assert.deepEqual(await grid(midpoint, 7), await grid(midpoint, 7))
  const plain = controls.find((c) => !c.spoiled)!
  for (const arm of arms) assert.ok((await episode(plain, arm, scripted(plain, 0, 7, midpoint))).pass)
})

test("an agent that sees only the view can drive an episode", async () => {
  const item = failures.find((c) => c.id === "stale-value")!
  const agent: Agent = ({ files, turns }) => {
    if (turns.length === 0) return { tool: "read" }
    if (turns.length > 1) return { tool: "stop" }
    const now = JSON.parse(turns[0]!.reply)["pool.ini"].match(/timeout = \d+/)[0]
    assert.notEqual(files["pool.ini"]!.match(/timeout = \d+/)![0], now)
    return {
      tool: "apply_patch",
      input: `*** Begin Patch\n*** Update File: pool.ini\n@@\n-${now}\n+timeout = 60\n*** End Patch`
    }
  }
  for (const arm of arms) assert.ok((await episode(item, arm, agent)).pass, arm)
})

const made = (pass: (id: string, arm: string, repeat: number) => boolean): Array<Run> =>
  cases.flatMap((c) =>
    arms.flatMap((arm) =>
      [0, 1, 2].map((repeat) => ({ case: c.id, arm, repeat, pass: pass(c.id, arm, repeat), model: "m" }))
    )
  )
const bad = failures.map((c) => c.id)
const good = controls.map((c) => c.id)
/** `gain` failures rescued and `lost` controls broken by one arm. */
const arm = (gain: number, lost: number) =>
  made((id, name) => {
    const f = bad.indexOf(id)
    if (f >= 0) return name === "tool_error" && f < gain
    return !(name === "tool_error" && good.indexOf(id) < lost)
  })

test("the go and kill thresholds sit exactly where they were set", () => {
  assert.equal(score(arm(5, 1)).verdict, "GO")
  assert.equal(score(arm(5, 2)).verdict, "KILL")
  assert.equal(score(arm(4, 0)).verdict, "NEITHER")
  assert.equal(score(arm(3, 1)).verdict, "NEITHER")
  assert.equal(score(arm(3, 2)).verdict, "KILL")
  assert.equal(score(arm(2, 0)).verdict, "KILL")
})

test("a case passes on two of three repeats, not one", () => {
  assert.equal(score(made((_, __, repeat) => repeat < 2)).byArm.no_change.failuresPassed, 12)
  assert.equal(score(made((_, __, repeat) => repeat < 1)).byArm.no_change.failuresPassed, 0)
})

test("incomplete, repeated or mixed-model runs are refused", () => {
  const runs = arm(5, 0)
  assert.throws(() => check(runs.slice(1)), /1 runs missing/)
  assert.throws(() => check([...runs, runs[0]!]), /unknown or repeated/)
  assert.throws(() => check([{ ...runs[0]!, model: "other" }, ...runs.slice(1)]), /more than one model/)
  assert.throws(() => check([{ ...runs[0]!, model: "" }, ...runs.slice(1)]), /name its model/)
  assert.throws(() => check([{ ...runs[0]!, pass: "yes" as never }, ...runs.slice(1)]), /true or false/)
})
