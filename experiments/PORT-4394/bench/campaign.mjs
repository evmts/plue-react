// How many affected tests does each selector miss, and how many does it run?
//   node bench/campaign.mjs plan   <work> <root> <from>       pick edits, ask every selector
//   node bench/campaign.mjs truth  <work> <root> <from> [s]   run all tests for the next faults, for about s seconds
//   node bench/campaign.mjs cost   <work> <root> <from>       time every test file once, on a quiet machine
//   node bench/campaign.mjs report <work>
// `work` holds the state.json that `cli.mjs record --state <work>` wrote.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { open } from "../src/project.mjs"
import { digest } from "../src/regions.mjs"
import { apply, mutants } from "./mutants.mjs"

const [verb, workDir, rootDir, from, seconds = "400"] = process.argv.slice(2)
const work = resolve(workDir)
const plan = join(work, "plan.json")
const truth = join(work, "truth.json")
const read = f => JSON.parse(readFileSync(f, "utf8"))
const sources = (process.env.CAMPAIGN_SOURCES ?? "packages/smithers/flows/{canonical,plan,keys,crypto}/src/**/*.ts").split(" ")
const filter = process.env.CAMPAIGN_TESTS ?? "packages/smithers/flows/(canonical|plan)/"
// Two stress cases take 35 of the suite's 44 seconds. All selectors see the same filter.
const harmless = ["comment", "type", "refactor", "addition"]
const skip = process.env.CAMPAIGN_SKIP ?? "^(?!.*(?:completes 400 overlapping writers|compiles a 10,000-node Ref chain))"

if (verb === "plan") {
  const root = resolve(rootDir)
  const { both, declarations, imports, listing } = await import("./original.mjs")
  const { faults, harmless: calm, candidates } = mutants({ root, from, sources, faults: Number(process.env.CAMPAIGN_FAULTS ?? 60) })
  const p = open({ root, from, state: work })
  const files = listing(root)
  const scope = new RegExp(filter)
  const first = await p.check()
  const always = first.tests.filter(t => t.reasons.length && scope.test(t.test)).map(t => t.test)
  const tests = first.tests.map(t => t.test).filter(t => scope.test(t))
  const cost = Object.fromEntries(first.tests.map(t => [t.test, t.ms]))
  const memo = new Map()
  const rows = []
  for (const m of [...faults, ...calm]) {
    const path = join(root, m.path)
    const before = readFileSync(path, "utf8")
    writeFileSync(path, apply(before, m))
    try {
      const common = { root, files, tests, changed: [m.path], project: m.path.split("/src/")[0], shared: ["vitest.config.mjs"], before: f => f === m.path ? before : undefined, memo }
      const a = imports(common)
      const b = declarations(common)
      const u = both(common)
      const regions = await p.check({ replays: false })
      const c = await p.check()
      const pick = d => d.tests.filter(t => t.reasons.length && scope.test(t.test)).map(t => t.test)
      rows.push({ ...m, hash: digest(before), picks: { imports: a.selected, declarations: b.selected, both: u.selected, observed: pick(regions), replayed: pick(c) },
        calls: c.behaviour.reduce((n, x) => n + (x.same?.size ?? 0) + (x.differ?.length ?? 0), 0), differ: c.behaviour.reduce((n, x) => n + (x.differ?.length ?? 0), 0) })
    } finally { writeFileSync(path, before) }
  }
  writeFileSync(plan, JSON.stringify({ candidates, always, tests, cost, rows }))
  console.log(rows.length, "edits planned over", tests.length, "test files from", candidates, "candidates;", always.length, "files always run")
}

if (verb === "truth") {
  const { runTests, stopAll } = await import("./run-tests.mjs")
  const root = resolve(rootDir)
  const { rows, tests } = read(plan)
  const known = existsSync(truth) ? read(truth) : { baseline: [], rows: {} }
  const save = () => writeFileSync(truth, JSON.stringify(known))
  const end = performance.now() + Number(seconds) * 1000
  const more = () => performance.now() < end
  const run = done => runTests({ root, from, tests, name: skip, output: join(work, "finished"), done, more })
  const failing = done => tests.filter(t => done[t] !== "passed")
  // An interrupted campaign stops its tests and takes its edit back.
  let undo = () => {}
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { stopAll(); undo(); process.exit(1) })
  while (known.baseline.length < 2 && more()) { known.baseline.push((await run({})).done); save() }
  for (const [i, m] of rows.entries()) {
    const row = known.rows[i] ??= { done: {} }
    if (row.complete || harmless.includes(m.kind)) { if (!row.complete) delete known.rows[i]; continue }
    if (!more()) break
    const path = join(root, m.path)
    const before = readFileSync(path, "utf8")
    // A killed run may have left its edit behind.
    if (digest(before) !== m.hash) throw Error(m.path + " differs from the planned text")
    const t = performance.now()
    undo = () => writeFileSync(path, before)
    writeFileSync(path, apply(before, m))
    try { Object.assign(row, await run(row.done)) } finally { undo(); undo = () => {} }
    save()
    const hung = tests.filter(f => row.done[f] === "hung").length
    console.log(i, m.kind, m.path.split("/").pop() + ":" + m.line, row.complete ? failing(row.done).length + " failed" + (hung ? ", " + hung + " of them never end" : "") : "not finished yet", Math.round(performance.now() - t) + "ms")
  }
  const left = rows.filter((m, i) => !harmless.includes(m.kind) && !known.rows[i]?.complete).length
  console.log(left ? left + " faults are left" : "every fault has its outcome")
  process.exitCode = left ? 3 : 0
}
if (verb === "cost") {
  const { runTests } = await import("./run-tests.mjs")
  const { ms, complete } = await runTests({ root: resolve(rootDir), from, tests: read(plan).tests, name: skip, output: join(work, "finished") })
  if (!complete) throw Error("Some test files did not end")
  writeFileSync(join(work, "cost.json"), JSON.stringify(ms))
  console.log("test files take", Math.round(Object.values(ms).reduce((a, b) => a + b, 0)), "ms in sum")
}
if (verb === "report") {
  const { rows, tests, always } = read(plan)
  const cost = read(join(work, "cost.json"))
  const known = read(truth)
  const faulty = rows.map((r, i) => ({ ...r, ...known.rows[i] })).filter(r => !harmless.includes(r.kind))
  const open = faulty.filter(r => !r.complete)
  if (open.length) throw Error(open.length + " faults have no outcome yet. A partial set would prove nothing.")
  // A file that fails without any edit says nothing about an edit.
  const steady = tests.filter(t => known.baseline.every(b => b[t] === "passed"))
  const kinds = ["imports", "declarations", "both", "observed", "replayed"]
  const total = tests.reduce((n, t) => n + cost[t], 0)
  const line = (title, set, faults) => {
    console.log("\n" + title + " (" + set.length + " edits)")
    for (const k of faults ? [...kinds, "control"] : kinds) {
      const files = set.reduce((n, r) => n + r.picks[k].length, 0) / set.length
      const share = set.reduce((n, r) => n + r.picks[k].reduce((s, t) => s + cost[t], 0), 0) / set.length / total
      const none = set.filter(r => r.picks[k].every(t => always.includes(t))).length
      let missed = ""
      if (faults) {
        const events = set.flatMap(r => r.failed.map(f => [r, f]))
        const lost = events.filter(([r, f]) => !r.picks[k].includes(f))
        missed = "  missed " + lost.length + "/" + events.length + " failing files, " + new Set(lost.map(([r]) => r)).size + "/" + set.filter(r => r.failed.length).length + " faults"
        for (const [r, f] of lost.slice(0, 5)) missed += "\n      " + r.path + ":" + r.line + " " + r.kind + " -> " + f
      }
      console.log("  " + k.padEnd(13) + files.toFixed(1).padStart(5) + " of " + tests.length + " files, " + (share * 100).toFixed(1).padStart(5) + "% of test time, " + String(none).padStart(2) + " edits need only the always-run files" + missed)
    }
  }
  // A file that never ends has failed, like one that reports a failure.
  const faults = faulty.map(r => ({ ...r, failed: steady.filter(t => r.done[t] !== "passed") }))
  // Control: give each fault the picks of the next one. That must miss files.
  for (const [i, r] of faults.entries()) r.picks.control = faults[(i + 1) % faults.length].picks.observed
  const hung = faults.flatMap(r => steady.filter(t => r.done[t] === "hung"))
  console.log("Failing before any edit:", tests.filter(t => !steady.includes(t)))
  console.log(faults.length, "faults,", faults.filter(r => r.failed.length).length, "break a test,", hung.length, "file outcomes in", faults.filter(r => steady.some(t => r.done[t] === "hung")).length, "faults never end")
  line("Faults", faults, true)
  for (const kind of harmless) line("Harmless: " + kind, rows.filter(r => r.kind === kind), false)
}
