/**
 * What tracing costs: loading and indexing, checking, and running a hot step.
 *
 * node cost.mjs <checkout> <empty work directory> [rounds]
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { corpus } from "./corpus.mjs"

const [checkout, workText, roundsText = "9"] = process.argv.slice(2)
const work = resolve(workText)
const rounds = Number(roundsText)
const register = ["--import", "../src/register.ts"]
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1]
const show = (list) => ({ median: Math.round(median(list) * 10) / 10, min: Math.round(Math.min(...list) * 10) / 10, max: Math.round(Math.max(...list) * 10) / 10 })
const node = (args, cwd, env = {}) => {
  const started = performance.now()
  const done = spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", ...env } })
  if (done.status !== 0) throw new Error(done.stderr)
  return { ms: performance.now() - started, out: done.stdout }
}
/** Alternates the two so that drift on a shared machine reaches both. */
const pair = (plain, traced, read) => {
  const found = [[], []]
  for (let i = 0; i <= rounds; i++) {
    for (const which of i % 2 === 0 ? [0, 1] : [1, 0]) {
      const value = read([plain, traced][which]())
      if (i > 0) found[which].push(value)
    }
  }
  return { plain: show(found[0]), traced: show(found[1]), ratio: Math.round(median(found[1]) / median(found[0]) * 100) / 100 }
}
const report = {}

// A step that spends its time in small project functions: training the real model, 20 times.
corpus(checkout, join(work, "hot"))
const hot = join(work, "hot/app")
writeFileSync(join(hot, "hot.ts"), `import { trainPredictiveModel } from "./ci/predictive/Calibrate.ts"
const rows = Array.from({ length: 1200 }, (_, i) => { const failed = (i * 7919) % 13 === 0; const at = 1.76e12 + Math.floor(i / 12) * 7.2e6
  return { commit: "c" + Math.floor(i / 12), at, completedAt: at + 6e4, target: "t" + i % 12, project: "p" + i % 6, files: ["p" + i % 5 + "/a.ts"], attempts: [!failed], failed, flaky: false, durationMs: 1000, graphDistance: 0 } })
const started = performance.now()
let digest = ""
for (let i = 0; i < 8; i++) digest = trainPredictiveModel(rows).receipt.modelDigest
console.log(JSON.stringify({ ms: performance.now() - started, digest }))`)
const digests = new Set()
const readHot = ({ out }) => { const value = JSON.parse(out); digests.add(value.digest); return value.ms }
report.hotStepMs = pair(() => node(["hot.ts"], hot), () => node([...register, "hot.ts"], hot), readHot)
if (digests.size !== 1) throw new Error("tracing changed the result")

// A finished flow asked for again on the published engine.
mkdirSync(join(work, "engine/demo"), { recursive: true })
cpSync(join(import.meta.dirname, "../src"), join(work, "engine/src"), { recursive: true })
symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(work, "engine/node_modules"))
for (const name of ["original", "traced"]) cpSync(join(import.meta.dirname, "../demo/app"), join(work, "engine/demo", name), { recursive: true, filter: (path) => !path.includes("/.flows") })
const original = () => node(["original.ts"], join(work, "engine/demo/original"))
const traced = () => node(["--import", "../../src/register.ts", "traced.ts"], join(work, "engine/demo/traced"))
original()
traced()
report.reusedFlowMs = pair(original, traced, ({ ms, out }) => { if (out.includes("ran ")) throw new Error("not reused"); return ms })

// Programs of growing size: load everything, then decide one step.
for (const size of [100, 1000, 3000]) {
  const app = join(work, `size${size}/app`)
  mkdirSync(app, { recursive: true })
  cpSync(join(import.meta.dirname, "../src"), join(work, `size${size}/src`), { recursive: true })
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(work, `size${size}/node_modules`))
  for (let i = 0; i < size; i++) {
    const uses = [2 * i + 1, 2 * i + 2].filter((next) => next < size)
    writeFileSync(join(app, `m${i}.ts`), `${uses.map((next) => `import { f0 as g${next} } from "./m${next}.ts"`).join("\n")}
const K${i} = { a: ${i}, b: [1, 2, 3] }
${Array.from({ length: 10 }, (_, k) => `export const f${k} = (n: number): number => { const local = n + K${i}.a * ${k}; return ${k === 0 && uses.length > 0 ? uses.map((next) => `g${next}(local % 97)`).join(" + ") : "local"} }`).join("\n")}\n`)
  }
  writeFileSync(join(app, "plain.ts"), `import { f0 } from "./m0.ts"\nconsole.log(JSON.stringify({ result: f0(1) }))`)
  writeFileSync(join(app, "traced.ts"), `import { f0 } from "./m0.ts"
import { make } from "../src/CodeTrace.ts"
import { runtime } from "../src/Runtime.ts"
const steps = { run: () => f0(1) }
const trace = make({ file: "traces.log" })
const started = performance.now()
trace.tokenFor("s", "")
const checkMs = performance.now() - started
const why = trace.explained.get("s")
const result = why === "same code" ? undefined : trace.observe("s", "", { url: import.meta.url, line: 4 }, steps.run)
console.log(JSON.stringify({ checkMs, indexMs: runtime.indexMs, why, result }))`)
  const first = JSON.parse(node([...register, "traced.ts"], app).out)
  if (first.result !== JSON.parse(node(["plain.ts"], app).out).result) throw new Error("wrong result")
  const inner = []
  const wall = pair(() => node(["plain.ts"], app), () => node([...register, "traced.ts"], app), ({ ms, out }) => {
    const value = JSON.parse(out)
    if (value.checkMs !== undefined) { if (value.why !== "same code") throw new Error(value.why); inner.push(value) }
    return ms
  })
  report[`modules${size}`] = { wallMs: wall, indexMs: show(inner.map((value) => value.indexMs)), checkMs: show(inner.map((value) => value.checkMs)) }
}
console.log(JSON.stringify(report, null, 1))
