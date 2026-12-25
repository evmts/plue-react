/**
 * Is this harness change better, and how sure is that?
 *
 *   node decide.mjs init [--rig <swebench package>] --out <dir> [--seed n]
 *       [--bar resolved=no-worse:3,cost=better:25%,time=better:25%] [--budget usd]
 *   node decide.mjs run  --out <dir> --baseline <command> --candidate <command> [--jobs 3]
 *   node decide.mjs read --out <dir> [--json]
 *
 * `init` fixes the question. `run` starts pairs until the question is answered
 * or the budget is spent; it calls `<command> <instance>` with `FB_DIR` set to
 * that arm's directory, which is how the rig calls `lib/fullbench-instance.sh`.
 * `read` answers from the files alone, at any time.
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { centers, instancesMoved, intervals, observe, parseBar, settle } from "./lib/experiment.mjs"
import { attempts, openRig, spent } from "./lib/ledger.mjs"
import { recordedLanes, RIG, SAME_CONFIGURATION } from "./lib/recorded.mjs"
import { candidateFirst, nextInstance } from "./lib/schedule.mjs"

const ARMS = ["baseline", "candidate"]

/** Pairs in a row that measured nothing before the run stops instead of paying for more. */
const VOID_LIMIT = 3

const history = (rig, isExcluded) => {
  const lanes = SAME_CONFIGURATION.map((name) => recordedLanes(rig).get(name))
  return [...lanes[0].keys()].filter((id) => !isExcluded(id)).map((id) => {
    const runs = lanes.map((lane) => lane.get(id))
    const priced = runs.filter((run) => run.usd !== undefined)
    const solved = runs.filter((run) => run.resolved).length
    return [id, {
      solved,
      unsolved: runs.length - solved,
      usd: priced.reduce((sum, run) => sum + run.usd, 0) / priced.length
    }]
  })
}

const init = async ({ bar, budget, out, rig, seed }) => {
  const file = join(out, "experiment.json")
  if (existsSync(file)) throw new Error(`${file} exists: a question is fixed once, start another directory`)
  const budgetUsd = Number(budget)
  if (!(budgetUsd > 0)) throw new Error("--budget must be a positive number of dollars")
  const parsed = parseBar(bar)
  const records = history(rig, (await openRig(rig)).isExcluded)
  const needs = centers(parsed, new Map(records))
  for (const arm of ARMS) mkdirSync(join(out, arm), { recursive: true })
  writeFileSync(
    file,
    `${JSON.stringify({ rig: resolve(rig), seed, budgetUsd, bar: parsed, needs, records }, undefined, 2)}\n`
  )
  console.log(`${records.length} instances, up to $${budgetUsd}`)
}

/** Everything the files say, folded once. */
const load = async (out) => {
  const experiment = JSON.parse(readFileSync(join(out, "experiment.json"), "utf8"))
  const records = new Map(experiment.records.map(([id, record]) => [id, { ...record, pairs: 0 }]))
  const rig = await openRig(experiment.rig)
  // A row torn by a kill is a pair that never started or a finish that is
  // written again on resume, so what parses is the whole schedule.
  const { rows } = rig.readRows(join(out, "pairs.jsonl"))
  const ledgers = Object.fromEntries(
    ARMS.map((arm) => [arm, rig.readRows(join(out, arm, "manifest.jsonl")).rows])
  )
  const finished = Object.fromEntries(ARMS.map((arm) => [arm, attempts(ledgers[arm], rig.attemptUsd)]))

  const started = new Map()
  const turns = new Map()
  const pairs = []
  const voided = []
  let streak = 0
  for (const row of rows) {
    if (row.done === undefined) {
      const turn = turns.get(row.id) ?? 0
      turns.set(row.id, turn + 1)
      started.set(row.index, { ...row, turn })
      records.get(row.id).pairs += 1
      continue
    }
    const pair = started.get(row.done)
    started.delete(row.done)
    const record = records.get(pair.id)
    const runs = Object.fromEntries(ARMS.map((arm) => [arm, finished[arm].get(pair.id)[pair.turn]]))
    const lost = ARMS.filter((arm) => runs[arm].void !== undefined)
    if (lost.length > 0) {
      // The instance still owes the sweep a visit.
      record.pairs -= 1
      streak += 1
      voided.push({ id: pair.id, arms: lost, reason: runs[lost[0]].void })
      continue
    }
    streak = 0
    pairs.push({ id: pair.id, ...runs })
    for (const arm of ARMS) record[runs[arm].resolved ? "solved" : "unsolved"] += 1
  }
  const bills = ARMS.map((arm) => spent(ledgers[arm], rig))
  return {
    experiment,
    records,
    pairs,
    voided,
    streak,
    unfinished: [...started.values()],
    has: (arm, pair) => (finished[arm].get(pair.id)?.length ?? 0) > pair.turn,
    next: rows.filter((row) => row.done === undefined).length,
    usd: bills.includes(undefined) ? undefined : bills[0] + bills[1],
    answer: settle(pairs, experiment.needs, records.size)
  }
}

const by = (voided) => [...new Set(voided.flatMap((entry) => entry.arms))].join(" and ")

/** Why no further pair may start, or `undefined`. `forgiven` voids happened before this run. */
const halted = ({ answer, experiment, streak, usd, voided }, forgiven = 0) => {
  if (answer.decision !== "undecided") return "decided"
  if (usd === undefined) return "an attempt has no recorded cost, so the budget cannot be kept"
  if (usd >= experiment.budgetUsd) return "the budget is spent"
  const recent = Math.min(streak, voided.length - forgiven)
  if (recent < VOID_LIMIT) return undefined
  return `${recent} pairs in a row measured nothing in ${by(voided.slice(-recent))}: ${voided.at(-1).reason}`
}

const run = async ({ baseline, candidate, jobs, out }) => {
  const commands = { baseline, candidate }
  for (const arm of ARMS) if (!commands[arm]) throw new Error(`--${arm} is required`)
  const slots = Number(jobs)
  if (!Number.isInteger(slots) || slots < 1) throw new Error("--jobs must be a positive integer")
  let now = await load(out)
  const forgiven = now.voided.length
  // The rig's own append: flushed to disk, and safe after a torn line.
  const appender = join(now.experiment.rig, "lib", "manifest-append.mjs")
  const append = (row) => {
    const { status, stderr } = spawnSync(process.execPath, [appender, join(out, "pairs.jsonl"), JSON.stringify(row)])
    if (status !== 0) throw new Error(`could not record the schedule: ${stderr}`)
  }

  const attempt = (arm, id) =>
    new Promise((done, failed) => {
      const [program, ...args] = commands[arm].split(" ")
      const child = spawn(program, [...args, id], {
        env: { ...process.env, FB_DIR: join(resolve(out), arm) },
        stdio: ["ignore", "ignore", "inherit"]
      })
      child.on("error", failed)
      child.on("close", done)
    })

  const finish = async (pair) => {
    for (const arm of pair.candidateFirst ? [...ARMS].reverse() : ARMS) {
      if ((await load(out)).has(arm, pair)) continue
      const status = await attempt(arm, pair.id)
      if (!(await load(out)).has(arm, pair)) {
        throw new Error(`${arm} exited ${status} on ${pair.id} without recording a finished attempt`)
      }
    }
    append({ done: pair.index })
  }

  const running = new Map()
  const begin = (pair) => running.set(pair.index, finish(pair).then(() => running.delete(pair.index)))
  now.unfinished.forEach(begin)
  for (;;) {
    while (halted(now, forgiven) === undefined && running.size < slots) {
      const { next: index, records, experiment: { seed } } = now
      const busy = new Set(now.unfinished.map((pair) => pair.id))
      const { id, reason } = nextInstance({ busy, index, records, seed, sweep: now.answer.onlyCoverageLeft })
      append({ index, id, reason, candidateFirst: candidateFirst(seed, index) })
      now = await load(out)
      begin(now.unfinished.find((pair) => pair.index === index))
    }
    if (running.size === 0) break
    try {
      await Promise.race(running.values())
    } catch (error) {
      // The other slots are paid for: let them finish, start nothing new.
      await Promise.allSettled(running.values())
      throw error
    }
    now = await load(out)
  }
}

const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`
const percent = (margin) => `${Math.round(margin * 100)}%`
const QUESTIONS = {
  resolved: ({ margin, need }, size) => need === "better" ? "solves more?" : `at most ${margin} fewer of ${size}?`,
  cost: ({ margin, need }) => need === "better" ? "cheaper?" : `at most ${percent(margin)} dearer?`,
  time: ({ margin, need }) => need === "better" ? "faster?" : `at most ${percent(margin)} slower?`
}
const reply = (status, key, { margin, need }) => {
  if (status !== "missed") return status === "met" ? "yes" : "not known yet"
  return need === "better" ? `no, not by ${key === "resolved" ? margin : percent(margin)}` : "no"
}

const read = async ({ json, out }) => {
  const loaded = await load(out)
  const { answer, experiment, pairs, records, usd, voided } = loaded
  const used = observe(pairs.slice(0, answer.at ?? 0))
  const spans = intervals(used)
  const original = new Map(experiment.records)
  const span = {
    resolved: [spans.resolved.low, spans.resolved.high].map((odds) =>
      instancesMoved(original, Math.max(-30, Math.min(30, odds)))
    ),
    cost: [spans.cost.low, spans.cost.high],
    time: [spans.time.low, spans.time.high]
  }
  if (json) {
    const { visited, ...counts } = used
    console.log(JSON.stringify({ ...answer, usd, budgetUsd: experiment.budgetUsd, ...counts, span, voided }))
    return
  }
  const why = halted(loaded)
  const bill = usd === undefined ? "unknown spend" : `$${usd.toFixed(2)}`
  console.log(
    `${answer.decision.toUpperCase()} after ${count(used.pairs, "pair")}, ${bill}`
      + (answer.decision === "undecided" && why !== undefined ? `: ${why}` : "")
  )
  const signed = (value) => `${value < 0 ? "-" : "+"}${Math.abs(value).toFixed(1)}`
  const ratio = (value) => value === Infinity ? "any" : `${value.toFixed(2)}x`
  for (const key of ["resolved", "cost", "time"]) {
    const bar = experiment.bar[key]
    const [low, high] = span[key].map(key === "resolved" ? signed : ratio)
    const [asked, answered] = bar.need === "any"
      ? ["", "not asked"]
      : [QUESTIONS[key](bar, records.size), reply(answer.keys[key].status, key, bar)]
    console.log(
      `  ${key.padEnd(8)}  ${asked.padEnd(22)}  ${answered.padEnd(15)}  ${low} to ${high}`
        + (key === "resolved" ? ` of ${records.size} (${used.wins} won, ${used.losses} lost)` : "")
    )
  }
  if (answer.decision === "undecided" && answer.uncovered > 0) {
    console.log(`  ${answer.uncovered} of ${records.size} instances not visited yet`)
  }
  if (voided.length > 0) {
    const nothing = `${count(voided.length, "pair")} measured nothing in ${by(voided)}`
    console.log(`  ${nothing}, the last: ${voided.at(-1).reason}`)
  }
}

const main = async () => {
  const [command, ...argv] = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv,
    options: {
      rig: { type: "string", default: RIG },
      out: { type: "string" },
      seed: { type: "string", default: "1" },
      bar: { type: "string", default: "" },
      budget: { type: "string", default: "150" },
      baseline: { type: "string" },
      candidate: { type: "string" },
      jobs: { type: "string", default: "3" },
      json: { type: "boolean", default: false }
    }
  })
  if (values.out === undefined) throw new Error("--out is required")
  if (command === "init") {
    await init(values)
  } else if (command === "run") {
    await run(values)
    await read(values)
  } else if (command === "read") await read(values)
  else throw new Error("the commands are init, run and read")
}

try {
  await main()
} catch (error) {
  console.error(`decide.mjs: ${error.message}`)
  process.exitCode = 1
}
