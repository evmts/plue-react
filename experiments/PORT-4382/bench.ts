/**
 * Four arms on identical input: `node bench.ts [--all]`.
 *
 * Tables 1 to 3 run on the lab's virtual clock with no limit on host time
 * spent looking ahead, so all but the host times repeat exactly; table
 * 4 sleeps for real, interleaves the arms, and reports medians and spread;
 * table 5 times the shadow realm itself. `--table=4` runs one of them.
 * `--all` uses all 45 recorded runs instead of every fifth one.
 */
import { cpus } from "node:os"
import * as Corpus from "./lab/corpus.ts"
import * as Machine from "./lab/machine.ts"
import * as Lab from "./lab/run.ts"
import * as Time from "./lab/time.ts"
import * as Shadow from "./src/shadow.ts"

const all = process.argv.includes("--all")
const only = process.argv.find((arg) => arg.startsWith("--table="))?.slice(8)
const runs = Corpus.recorded().filter((_, at) => all || at % 5 === 0)

interface Arm {
  readonly name: string
  readonly arm: Lab.Arm
  readonly runahead?: Lab.Plan["runahead"]
}

const original: Arm = { name: "original", arm: "original" }
const realm: Arm = { name: "runahead", arm: "runahead" }
/** The original; the two best things to do without a second realm; the second realm. */
const arms: ReadonlyArray<Arm> = [
  original,
  { name: "overlap", arm: "overlap" },
  { name: "text scan", arm: "runahead", runahead: { by: "text" } },
  realm
]

/**
 * What the recorded runs were asked through: a container the run has to
 * itself, whose commands measure `/testbed`.
 */
const policy: Lab.Plan["policy"] = {
  exclusiveTree: true,
  measuresTree: (input) => {
    const cwd = (input as { readonly cwd?: unknown } | null)?.cwd
    return cwd === undefined || cwd === "/testbed"
  }
}

interface Setup {
  readonly style: Corpus.Style
  readonly latency?: Machine.Latency
  readonly tokensPerSecond?: number
  readonly plan?: Partial<Lab.Plan>
}

interface Total {
  wall: number
  tool: number
  host: number
  frames: number
  calls: number
  requests: number
  early: number
  abandoned: number
  claimed: number
  different: number
  passes: number
  passMs: number
  commitMs: number
  longestMs: number
  overBudget: number
}

const drive = (arm: Arm, script: Corpus.Script, setup: Setup, time: Time.Time) => {
  const machine = script.machine(setup.latency ?? Machine.remote, time)
  return Lab.run({
    arm: arm.arm,
    time,
    machine,
    replies: script.replies,
    pace: { thinkMs: 0, tokensPerSecond: setup.tokensPerSecond ?? 60 },
    remoteTree: true,
    policy,
    ...setup.plan,
    runahead: { ...arm.runahead, ...setup.plan?.runahead }
  }).then((outcome) => ({ outcome, machine }))
}

/** Runs the corpus on each arm and requires the arms to agree call by call. */
const compare = async (setup: Setup, chosen: ReadonlyArray<Arm> = arms) => {
  const totals = new Map<string, Total>()
  for (const run of runs) {
    const script = Corpus.script(run, setup.style)
    let reference: string | undefined
    for (const arm of chosen) {
      const { machine, outcome } = await drive(arm, script, setup, Time.virtual())
      const same = JSON.stringify([outcome.calls, outcome.requests, String(outcome.failure)])
      reference ??= same
      const total = totals.get(arm.name) ?? {
        wall: 0,
        tool: 0,
        host: 0,
        frames: 0,
        calls: 0,
        requests: 0,
        early: 0,
        abandoned: 0,
        claimed: 0,
        different: 0,
        passes: 0,
        passMs: 0,
        commitMs: 0,
        longestMs: 0,
        overBudget: 0
      }
      totals.set(arm.name, total)
      total.wall += outcome.wallMs / 1000
      total.tool += outcome.toolMs / 1000
      total.host += outcome.hostMs / 1000
      total.frames += script.replies.length - 1
      total.calls += outcome.calls.length
      total.requests += machine.served.length
      total.early += machine.served.filter((request) => request.early).length
      total.abandoned += machine.served.filter((request) => request.early).length - (outcome.report.claimed ?? 0)
      total.claimed += outcome.report.claimed ?? 0
      total.different += same === reference ? 0 : 1
      total.passes += outcome.report.passes ?? 0
      total.passMs += outcome.report.passMs ?? 0
      total.commitMs += outcome.report.commitMs ?? 0
      total.longestMs = Math.max(total.longestMs, outcome.report.longestMs ?? 0)
      total.overBudget += (outcome.report.longestMs ?? 0) > 400 ? 1 : 0
    }
  }
  return totals
}

const cell = (value: string | number, width: number) => String(value).padStart(width)
const change = (now: number, was: number) => `${((now / was - 1) * 100).toFixed(1)}%`

const row = (label: string, total: Total, reference: Total) =>
  console.log(
    `${label.padEnd(34)}${cell(total.tool.toFixed(0), 8)}${cell(change(total.tool, reference.tool), 9)}${
      cell(total.wall.toFixed(0), 8)
    }${cell(change(total.wall, reference.wall), 9)}${cell(total.requests, 10)}${cell(total.abandoned, 8)}${
      cell(total.different, 8)
    }`
  )

const heading = (title: string) => {
  console.log(`\n${title}`)
  console.log(
    `${"".padEnd(34)}${cell("tool s", 8)}${cell("", 9)}${cell("wall s", 8)}${cell("", 9)}${cell("requests", 10)}${
      cell("wasted", 8)
    }${cell("differ", 8)}`
  )
}

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[values.length >> 1]!

console.log(`node ${process.version}, ${cpus().length} x ${cpus()[0]?.model}`)
console.log(`${runs.length} recorded runs, ${runs.reduce((sum, run) => sum + run.frames.length, 0)} frames`)

if (only === undefined || only === "1") {
  heading("1. Recorded calls on a remote sandbox, by how the cell is written")
  const awaited = new Map<string, Total>()
  for (const style of ["awaits", "fanned", "chained"] as const) {
    const totals = await compare({ style })
    for (const [name, total] of totals) {
      row(`${style}, ${name}`, total, totals.get("original")!)
      if (style === "awaits") awaited.set(name, total)
    }
  }
  const was = awaited.get("original")!
  console.log("\n   The whole run, once the model's unseen thinking and the host's work are added (derived, awaits):")
  for (const name of ["text scan", "runahead"]) {
    const now = awaited.get(name)!
    for (const seconds of [0, 11, 31]) {
      const add = seconds * was.frames
      const wall = now.wall + now.host - was.host + add
      console.log(
        `   ${name.padEnd(10)}${cell(seconds, 3)} s thinking per frame: ${(was.wall + add).toFixed(0)} s -> ${
          wall.toFixed(0)
        } s, ${change(wall, was.wall + add)}`
      )
    }
  }
  console.log(`\n   Host work per frame: ${(was.host / was.frames * 1000).toFixed(0)} ms original (depends on the machine's load)`)
  for (const name of ["text scan", "runahead"]) {
    const now = awaited.get(name)!
    console.log(
      `   ${name.padEnd(10)}${(now.host / was.frames * 1000).toFixed(0)} ms: ${(now.passes / was.frames).toFixed(1)} looks of ${
        (now.passMs / now.passes).toFixed(1)
      } ms, ${(now.commitMs / was.frames).toFixed(1)} ms keeping in step; longest frame ${
        now.longestMs.toFixed(0)
      } ms, ${now.overBudget} of ${runs.length} runs had a frame past the 400 ms budget`
    )
  }
}

if (only === undefined || only === "2") {
  heading("2. What each part is worth (awaits)")
  const reference = (await compare({ style: "awaits" }, [original])).get("original")!
  const variant = async (label: string, plan: Partial<Lab.Plan>, style: Corpus.Style = "awaits") =>
    row(label, (await compare({ style, plan }, [realm])).get("runahead")!, reference)
  await variant("everything", {})
  await variant("only once the reply has ended", { runahead: { streaming: false } })
  await variant("never past a running command", { policy: { exclusiveTree: true } })
  await variant("nobody vouches for the tree", { policy: { measuresTree: policy.measuresTree! } })
  await variant("inputs worked out, by running", {}, "chained")
  await variant("inputs worked out, by text", { runahead: { by: "text" } }, "chained")
  await variant("bound: if commands were reads too", { pureCommands: true })
}

if (only === undefined || only === "3") {
  heading("3. Where it helps and where it does not (awaits)")
  const against = async (label: string, setup: Omit<Setup, "style">) => {
    const totals = await compare({ style: "awaits", ...setup }, [original, realm])
    row(label, totals.get("runahead")!, totals.get("original")!)
  }
  await against("reply at 30 tokens/s", { tokensPerSecond: 30 })
  await against("reply at 150 tokens/s", { tokensPerSecond: 150 })
  await against("reply all at once", { tokensPerSecond: 1e6 })
  await against("sandbox serves 2 at a time", { latency: { ...Machine.remote, parallel: 2 } })
  await against("sandbox serves 1 at a time", { latency: { ...Machine.remote, parallel: 1 } })
  await against("container on this computer", { latency: Machine.nearby })
}

if (only === undefined || only === "4") {
  console.log("\n4. One recorded run with real waits, at a tenth of full length, arms interleaved")
  const script = Corpus.script(runs[0]!, "awaits")
  const warm = Time.real(1 / 400)
  for (const arm of arms) await drive(arm, script, { style: "awaits" }, warm)
  const measured = new Map<Arm, Array<{ wall: number; tool: number }>>(arms.map((arm) => [arm, []]))
  for (let round = 0; round < 5; round++) {
    for (const arm of arms) {
      const { outcome } = await drive(arm, script, { style: "awaits" }, Time.real(1 / 10))
      measured.get(arm)!.push({ wall: outcome.wallMs / 1000, tool: outcome.toolMs / 1000 })
    }
  }
  for (const [arm, samples] of measured) {
    const walls = samples.map((sample) => sample.wall)
    const { outcome } = await drive(arm, script, { style: "awaits" }, Time.virtual())
    console.log(
      `   ${arm.name.padEnd(10)} wall median ${median(walls).toFixed(1)} s (${Math.min(...walls).toFixed(1)} to ${
        Math.max(...walls).toFixed(1)
      }, n=5), tools ${median(samples.map((sample) => sample.tool)).toFixed(1)} s; virtual clock says ${
        (outcome.wallMs / 1000).toFixed(1)
      } s`
    )
  }
}

if (only === undefined || only === "5") {
  console.log("\n5. The shadow realm's own cost, by what the run's variables hold (host milliseconds, median of 21)")
  const before = process.memoryUsage().rss
  const runtime = await Shadow.load()
  const program = `var a = await ctx.call("read", { path: "a" })
var b = await ctx.call("read", { path: a.path })`
  const answer = { path: "a", content: "x".repeat(4000) }
  for (const kilobytes of [0, 1000, 10_000]) {
    const shadow = Shadow.open(runtime, { task: "", memoryBytes: 64 * 1024 * 1024 })
    shadow.commit(`var held = Array.from({ length: ${kilobytes} }, (_, at) => (at + " ").repeat(1000).slice(0, 1000))`, undefined, () => undefined)
    const looks = Array.from({ length: 21 }, () => shadow.peek(program, undefined, () => ({ value: answer })).ms)
    const commits = Array.from({ length: 21 }, () => shadow.commit(program, undefined, () => ({ value: answer })).ms)
    console.log(
      `   ${cell(kilobytes, 6)} KB held: look ${median(looks).toFixed(1)} (max ${Math.max(...looks).toFixed(1)}), keep in step ${
        median(commits).toFixed(1)
      } (max ${Math.max(...commits).toFixed(1)})`
    )
    shadow.close()
  }
  const endless = Shadow.open(runtime, { task: "", memoryBytes: 64 * 1024 * 1024 })
  const loops = Array.from({ length: 21 }, () => endless.peek("while (true) {}", undefined, () => undefined).ms)
  console.log(`   a loop with no end: cut off after ${median(loops).toFixed(1)} (max ${Math.max(...loops).toFixed(1)})`)
  endless.close()
  console.log(`   resident memory after the runtime and all of these: +${((process.memoryUsage().rss - before) / 1e6).toFixed(0)} MB`)
}
