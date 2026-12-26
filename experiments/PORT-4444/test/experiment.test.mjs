import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  assess,
  centers,
  instancesMoved,
  intervals,
  observe,
  oddsMargin,
  parseBar,
  settle,
  STANDING_BAR
} from "../lib/experiment.mjs"
import { attempts, ledgerRows, openRig, spent } from "../lib/ledger.mjs"
import { PUBLISHED, recordedLanes, RIG } from "../lib/recorded.mjs"
import { history } from "../bench/world.mjs"

const records = history(recordedLanes(RIG))
const needs = centers(STANDING_BAR, records)
const rig = await openRig(RIG)
const instance = (id, state, extra = {}) => ({ kind: "instance", id, state, ...extra })

const run = (resolved, usd = 1, seconds = 100) => ({ resolved, usd, seconds })
const pair = (baseline, candidate, id = "a") => ({ id, baseline, candidate })
const repeat = (count, make) => Array.from({ length: count }, (_, index) => make(index))

test("the recorded lanes add up to the totals their reports print", () => {
  const lanes = recordedLanes(RIG)
  assert.equal(lanes.size, Object.keys(PUBLISHED).length)
  for (const [name, { resolved }] of Object.entries(PUBLISHED)) {
    assert.equal([...lanes.get(name).values()].filter((row) => row.resolved).length, resolved, name)
  }
  assert.equal([...lanes.get("r94").values()].reduce((sum, row) => sum + row.seconds, 0), PUBLISHED.r94.seconds)
})

test("a report whose table changed shape is refused", () => {
  const copy = mkdtempSync(join(tmpdir(), "port-4444-report-"))
  cpSync(join(RIG, "fullbench"), join(copy, "fullbench"), { recursive: true })
  const path = join(copy, "fullbench", "reports", "rerun-r93.md")
  const text = readFileSync(path, "utf8")
  writeFileSync(path, text.replace(/\| django__django-10914 .*\n/, ""))
  assert.throws(() => recordedLanes(copy), /has 44 rows, not 45/)
  writeFileSync(path, text.replace("| django__django-10914 | resolved |", "| django__django-10914 | n/a |"))
  assert.throws(() => recordedLanes(copy), /no verdict where one is expected/)
})

test("a margin in instances and a shift in odds convert both ways", () => {
  for (const instances of [1, 3, 8]) {
    assert.ok(Math.abs(instancesMoved(records, -oddsMargin(records, instances)) + instances) < 1e-6)
  }
  assert.equal(instancesMoved(records, 0), 0)
  assert.throws(() => oddsMargin(records, 43), /more than this population could lose/)
})

test("a bar is read as written or refused", () => {
  assert.deepEqual(parseBar(""), STANDING_BAR)
  assert.deepEqual(parseBar("cost=no-worse:10%,resolved=better:4,time=any"), {
    resolved: { need: "better", margin: 4 },
    cost: { need: "no-worse", margin: 0.1 },
    time: { need: "any", margin: 0.25 }
  })
  for (const bad of ["cost=cheap", "cost=better:25", "resolved=better:3%", "cost=better:0%", "time=better:100%"]) {
    assert.throws(() => parseBar(bad), /--bar/, bad)
  }
})

test("each direction of each key is called the right way round", () => {
  const good = observe(repeat(60, (index) => pair(run(index % 3 > 0), run(true, 0.5, 40), `i${index}`)))
  const state = assess(good, needs, 60)
  for (const key of ["resolved", "cost", "time"]) {
    assert.deepEqual(state.keys[key], { better: true, worse: false, status: "met" }, key)
  }
  assert.equal(state.decision, "adopt")
  assert.ok(intervals(good).cost.high < 1 && intervals(good).resolved.low > 0)

  const swapped = repeat(60, (index) => pair(run(true, 0.5, 40), run(index % 3 > 0), `i${index}`))
  const bad = assess(observe(swapped), needs, 60)
  for (const key of ["resolved", "cost", "time"]) {
    assert.deepEqual(bad.keys[key], { better: false, worse: true, status: "missed" }, key)
  }
  assert.equal(bad.decision, "reject")
})

test("nothing is adopted while an instance has never met the change", () => {
  const seen = observe(repeat(60, (index) => pair(run(index % 3 > 0), run(true, 0.5, 40), `i${index % 42}`)))
  const state = assess(seen, needs, 43)
  assert.equal(state.decision, "undecided")
  assert.ok(state.onlyCoverageLeft)
  assert.equal(state.uncovered, 1)
})

test("a decision stands once made", () => {
  const bad = repeat(30, () => pair(run(true, 1, 100), run(true, 3, 300)))
  const good = repeat(200, () => pair(run(true, 3, 300), run(true, 1, 100)))
  const first = settle(bad, needs, 43)
  assert.equal(first.decision, "reject")
  assert.deepEqual(settle([...bad, ...good], needs, 43), first)
})

test("unknown dollars and seconds are no observation, never a zero", () => {
  const unpriced = { ...run(true), usd: undefined }
  const untimed = { ...run(false), seconds: undefined }
  const seen = observe([pair(unpriced, run(true)), pair(run(true, 0), untimed)])
  assert.deepEqual([seen.cost, seen.time, seen.losses, seen.wins], [[], [0], 1, 0])
})

test("every finished attempt of an instance is kept, in order", () => {
  const found = attempts([
    ...ledgerRows("a", { resolved: true, usd: 0.5, seconds: 60 }),
    ...ledgerRows("b", { resolved: false, usd: 0.25, seconds: 30 }),
    ...ledgerRows("a", { resolved: false, usd: 0.75, seconds: 90 })
  ], rig.attemptUsd)
  assert.deepEqual(found.get("a"), [run(true, 0.5, 60), run(false, 0.75, 90)])
  assert.deepEqual(found.get("b"), [run(false, 0.25, 30)])
})

test("the rows the rig's own row builder writes read back the same", () => {
  // The flags are the ones `lib/fullbench-instance.sh` passes at each state.
  const row = (...flags) => {
    const builder = join(RIG, "lib", "fullbench-row.mjs")
    const built = spawnSync("node", [builder, "--kind", "instance", "--id", "a", ...flags])
    assert.equal(built.status, 0, String(built.stderr))
    return JSON.parse(built.stdout)
  }
  const cost = JSON.stringify({ usd: 0.4, totalUsd: 0.5, frames: 6, modelCalls: 6, spanMillis: 60_000 })
  const rows = [
    row("--state", "failed", "--at", "1", "--image-state", "absent", "--reason", "docker pull failed"),
    row("--state", "pulled", "--at", "2", "--image", "x", "--pull", "cached", "--index", "r99"),
    row("--state", "ran", "--at", "3", "--patchBytes", "512", "--wallSeconds", "80", "--cost-json", cost),
    row("--state", "graded", "--at", "4", "--image", "x", "--verdict", "resolved"),
    row("--state", "cleaned", "--at", "5", "--image", "x", "--image-state", "deleted", "--freeMiB", "9000")
  ]
  assert.deepEqual(attempts(rows, rig.attemptUsd).get("a"), [
    { void: "the pipeline failed: docker pull failed" },
    run(true, 0.5, 60)
  ])
  assert.equal(spent(rows, rig), 0.5)
})

test("a crashed attempt is billed and not observed", () => {
  const rows = [
    instance("a", "pulled"),
    instance("a", "ran", { cost: { usd: 2, modelCalls: 9, spanMillis: 1000 } }),
    ...ledgerRows("a", { resolved: true, usd: 0.5, seconds: 60 })
  ]
  assert.deepEqual(attempts(rows, rig.attemptUsd).get("a"), [run(true, 0.5, 60)])
  assert.equal(spent(rows, rig), 2.5)
  assert.equal(spent([...rows, instance("a", "pulled"), instance("a", "ran")], rig), undefined)
})

test("an outage, a lost pipeline and a failed grading are void, not verdicts", () => {
  const rows = [
    ...ledgerRows("a", { verdict: "empty patch", usd: 0, seconds: 1, calls: 0 }),
    instance("b", "pulled"),
    instance("b", "failed"),
    instance("c", "pulled"),
    instance("c", "ran", { cost: { usd: 1, modelCalls: 3 } }),
    instance("c", "graded", { verdict: "eval error" }),
    instance("c", "cleaned")
  ]
  const found = attempts(rows, rig.attemptUsd)
  assert.match(found.get("a")[0].void, /no model call/)
  assert.match(found.get("b")[0].void, /pipeline/)
  assert.match(found.get("c")[0].void, /eval error/)
  // An agent that worked and wrote nothing is a verdict.
  const empty = [
    instance("d", "pulled"),
    instance("d", "ran", { cost: { usd: 1, modelCalls: 3, spanMillis: 5000 } }),
    instance("d", "graded", { verdict: "empty patch" }),
    instance("d", "cleaned")
  ]
  assert.deepEqual(attempts(empty, rig.attemptUsd).get("d"), [run(false, 1, 5)])
})
