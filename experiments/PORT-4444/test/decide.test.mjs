import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { ledgerRows, openRig } from "../lib/ledger.mjs"
import { RIG } from "../lib/recorded.mjs"

const root = resolve(import.meta.dirname, "..")
const rig = await openRig(RIG)
const decide = join(root, "decide.mjs")
const simulated = `node ${join(root, "bench", "simulated-run.mjs")}`
const environment = (effect, seed = "5") => ({
  ...process.env,
  SIM_RIG: RIG,
  SIM_SEED: seed,
  SIM_EFFECT: JSON.stringify(effect)
})

const call = (args, env = process.env) => {
  const result = spawnSync("node", [decide, ...args], { encoding: "utf8", env })
  return { ...result, text: result.stdout + result.stderr }
}
const question = (...extra) => {
  const out = join(mkdtempSync(join(tmpdir(), "port-4444-decide-")), "experiment")
  const made = call(["init", "--out", out, ...extra])
  assert.equal(made.status, 0, made.text)
  return out
}
const arms = (command = simulated, other = command) => ["--baseline", command, "--candidate", other]
const answer = (out) => JSON.parse(call(["read", "--out", out, "--json"]).stdout)
const lines = (list) => list.map((row) => `${JSON.stringify(row)}\n`).join("")
const rows = (out) => rig.readRows(join(out, "pairs.jsonl")).rows

const WORSE = { cost: 1.8, time: 2.2, odds: -1.5 }

test("a bad change is rejected, from ledgers the rig's own comparison can read", async () => {
  const out = question()
  const done = call(["run", "--out", out, ...arms()], environment(WORSE))
  assert.match(done.stdout, /^REJECT after \d+ pairs, \$/, done.text)
  const state = answer(out)
  assert.equal(state.decision, "reject")
  assert.ok(state.pairs < 43, `${state.pairs} pairs is no sooner than a full lane`)

  const { compare } = await import(pathToFileURL(join(RIG, "compare-runs.mjs")).href)
  const summary = compare({
    baselinePath: join(out, "baseline", "manifest.jsonl"),
    rerunPath: join(out, "candidate", "manifest.jsonl")
  })
  assert.ok(summary.comparedCount > 0)
  assert.equal(summary.pending, 0)
})

test("a run killed part way resumes without repeating or losing a pair", async () => {
  const out = question()
  const env = environment(WORSE)
  const child = spawn("node", [decide, "run", "--out", out, ...arms()], { env, stdio: "ignore", detached: true })
  while (!existsSync(join(out, "pairs.jsonl")) || rows(out).length < 8) await sleep(10)
  process.kill(-child.pid, "SIGKILL")
  await new Promise((done) => child.on("close", done))
  assert.equal(answer(out).decision, "undecided")
  // What a hard kill can leave: an attempt that ran and was never graded.
  const cut = rows(out).findLast((row) => row.id !== undefined)
  appendFileSync(
    join(out, "candidate", "manifest.jsonl"),
    lines([
      { kind: "instance", id: cut.id, state: "pulled" },
      { kind: "instance", id: cut.id, state: "ran", cost: { usd: 1, modelCalls: 4, spanMillis: 9000 } }
    ])
  )
  appendFileSync(join(out, "pairs.jsonl"), '{"index":')
  const before = answer(out).usd
  const done = call(["run", "--out", out, ...arms()], env)
  assert.match(done.stdout, /^REJECT/, done.text)
  assert.ok(before >= 1, "the cut attempt is billed")
  const schedule = rows(out)
  const started = schedule.filter((row) => row.id !== undefined).map((row) => row.index)
  const finished = schedule.filter((row) => row.done !== undefined).map((row) => row.done)
  assert.deepEqual(started, started.map((_, index) => index))
  assert.deepEqual([...finished].sort((a, b) => a - b), started)
})

test("a pair cut off between its two runs only owes the second", () => {
  const out = question("--budget", "0.01")
  const id = "django__django-10914"
  writeFileSync(join(out, "pairs.jsonl"), `${JSON.stringify({ index: 0, id, candidateFirst: false })}\n`)
  const ledger = (arm) => join(out, arm, "manifest.jsonl")
  const first = lines(ledgerRows(id, { resolved: true, usd: 0.5, seconds: 60 }))
  writeFileSync(ledger("baseline"), first)
  const done = call(["run", "--out", out, ...arms()], environment({}))
  assert.match(done.stdout, /^UNDECIDED after 1 pair,/, done.text)
  assert.equal(readFileSync(ledger("baseline"), "utf8"), first)
  assert.equal(rig.readRows(ledger("candidate")).rows.filter((row) => row.state === "pulled").length, 1)
})

test("a question cannot be changed after it is asked", () => {
  const out = question("--bar", "cost=better:40%")
  const text = readFileSync(join(out, "experiment.json"), "utf8")
  const again = call(["init", "--out", out])
  assert.equal(again.status, 1)
  assert.match(again.stderr, /a question is fixed once/)
  assert.equal(readFileSync(join(out, "experiment.json"), "utf8"), text)
})

test("the budget stops the run with no decision", () => {
  const out = question("--budget", "4")
  const done = call(["run", "--out", out, ...arms()], environment({}))
  assert.match(done.stdout, /^UNDECIDED after \d+ pairs, \$\d+\.\d\d: the budget is spent/, done.text)
})

test("a provider outage stops the run instead of scoring empty patches", () => {
  const out = question()
  const script = join(out, "outage.mjs")
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs"
import { ledgerRows } from ${JSON.stringify(pathToFileURL(join(root, "lib", "ledger.mjs")).href)}
for (const row of ledgerRows(process.argv[2], { verdict: "empty patch", usd: 0, seconds: 1, calls: 0 })) {
  appendFileSync(process.env.FB_DIR + "/manifest.jsonl", JSON.stringify(row) + "\\n")
}
`
  )
  const done = call(["run", "--out", out, ...arms(simulated, `node ${script}`), "--jobs", "1"], environment({}))
  assert.match(done.stdout, /^UNDECIDED after 0 pairs.*: 3 pairs in a row measured nothing in candidate: no model/)
  assert.equal(answer(out).losses, 0)

  // The provider is back: the same command carries on from where it stopped.
  const resumed = call(["run", "--out", out, ...arms()], environment(WORSE))
  assert.match(resumed.stdout, /^REJECT after \d+ pairs/, resumed.text)
  assert.match(resumed.stdout, /3 pairs measured nothing in candidate/)
})

test("a command that records nothing is an error, not a result", () => {
  const out = question()
  const done = call(["run", "--out", out, ...arms("true"), "--jobs", "1"])
  assert.equal(done.status, 1)
  assert.match(done.stderr, /exited 0 on \S+ without recording a finished attempt/)
})
