/**
 * Edits real modules one place at a time and compares each reuse decision with
 * the result of really running every step.
 *
 * node sweep.mjs <checkout> <empty work directory> <edits> [seed]
 *
 * stale     the policy reused a result that a real run no longer produces
 * needless  the policy ran a step whose result did not change
 *
 * `SABOTAGE=1` removes the functions a step ran from its trace. The sweep must then report stale
 * results for `traced`, which shows it can see them.
 */
import { parse } from "acorn"
import { execFile } from "node:child_process"
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { corpus } from "./corpus.mjs"

const [checkout, directory, count, seedText = "1"] = process.argv.slice(2)
const work = resolve(directory)
const run = promisify(execFile)
let seed = Number(seedText)
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const pick = (list) => list[Math.floor(random() * list.length)]

const swaps = { "<": "<=", "<=": "<", ">": ">=", ">=": ">", "===": "!==", "!==": "===", "+": "-", "-": "+", "*": "/", "/": "*", "&&": "||", "||": "&&", "??": "&&" }
const sitesOf = (source) => {
  const code = stripTypeScriptTypes(source)
  const sites = []
  const visit = (node) => {
    if (node.type === "ImportDeclaration" || node.type.startsWith("Export") && node.source) return
    if (node.type === "Literal" && typeof node.value === "number") sites.push([node.start, node.end, `${node.value + 1}`, "number"])
    else if (node.type === "Literal" && typeof node.value === "boolean") sites.push([node.start, node.end, `${!node.value}`, "boolean"])
    else if (node.type === "Literal" && typeof node.value === "string") sites.push([node.start, node.end, JSON.stringify(`${node.value}x`), "string"])
    else if ((node.type === "BinaryExpression" || node.type === "LogicalExpression") && swaps[node.operator]) {
      const at = code.indexOf(node.operator, node.left.end)
      if (at !== -1 && at < node.right.start) sites.push([at, at + node.operator.length, swaps[node.operator], "operator"])
    }
    for (const [key, value] of Object.entries(node)) {
      if ((key === "key" || key === "property") && !node.computed) continue
      if (Array.isArray(value)) { for (const item of value) if (item?.type) visit(item) } else if (value?.type) visit(value)
    }
  }
  const ast = parse(code, { ecmaVersion: "latest", sourceType: "module" })
  visit(ast)
  return { sites, bodies: ast.body.map((node) => node.start) }
}

const workers = await Promise.all([0, 1, 2].map(async (index) => {
  const directory = join(work, `w${index}`)
  corpus(checkout, directory)
  if (process.env.SABOTAGE === "1") {
    const file = join(directory, "src/Runtime.ts")
    const text = readFileSync(file, "utf8")
    const line = "      facts[`shallow:${node.id}`] = program.shallow(node.id)!\n"
    if (!text.includes(line)) throw new Error("nothing to sabotage")
    writeFileSync(file, text.replace(line, ""))
  }
  return directory
}))
const subject = async (directory, traces, ...rest) => {
  const { stdout } = await run(process.execPath, ["--import", "../src/register.ts", "subject.ts", ...rest], { cwd: join(directory, "app"), timeout: 30_000, env: { ...process.env, NODE_NO_WARNINGS: "1", TRACES: traces } })
  return JSON.parse(stdout)
}
const traces = join(work, "base.log")
await subject(workers[0], traces, "record")
const base = await subject(workers[0], traces)
for (const [step, row] of Object.entries(base)) if (row.why !== "same code") throw new Error(`${step} is not reused without an edit: ${row.why}`)
const recorded = Object.fromEntries(readFileSync(traces, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line.slice(33))).map((entry) => [entry.step, entry.trace.kind]))

const files = [...readdirSync(join(workers[0], "app/ci/predictive")).filter((name) => name.endsWith(".ts") && !/^(Benchmark|index|Cli|Audit|DependencyCache|Report|Snapshot|Impact|Evaluate|Curve)/.test(name)).map((name) => `ci/predictive/${name}`), "ci/inventory/Expression.ts", "ci/inventory/Wildcard.ts"]
const catalog = files.map((file) => ({ file, source: readFileSync(join(workers[0], "app", file), "utf8") })).map((item) => ({ ...item, ...sitesOf(item.source) }))
const edits = []
const all = catalog.flatMap((item) => item.sites.map((site) => ({ item, site })))
for (let i = 0; i < Number(count); i++) {
  if (i % 5 < 4) {
    const { item, site: [start, end, text, kind] } = pick(all)
    edits.push({ kind, file: item.file, line: item.source.slice(0, start).split("\n").length, source: item.source.slice(0, start) + text + item.source.slice(end) })
  } else {
    const item = pick(catalog)
    const at = pick(item.bodies)
    const kind = pick(["comment", "unused function", "blank lines"])
    const text = kind === "comment" ? `// note ${i}\n` : kind === "blank lines" ? "\n\n" : `const unused${i} = (n: number): number => n * ${i}\n`
    edits.push({ kind, file: item.file, line: item.source.slice(0, at).split("\n").length, source: item.source.slice(0, at) + text + item.source.slice(at) })
  }
}

const log = join(work, "edits.jsonl")
const total = { edits: 0, broken: 0, neutral: 0, decisions: 0, changed: 0 }
const policies = { "hand-kept, not bumped": { stale: 0, needless: 0, ran: 0 }, "whole program": { stale: 0, needless: 0, ran: 0 }, traced: { stale: 0, needless: 0, ran: 0 } }
const cost = Object.fromEntries(Object.keys(policies).map((name) => [name, 0]))
const perStep = {}
await Promise.all(workers.map(async (directory) => {
  for (let edit = edits.shift(); edit !== undefined; edit = edits.shift()) {
    const file = join(directory, "app", edit.file)
    const original = catalog.find((item) => item.file === edit.file).source
    writeFileSync(file, edit.source)
    let after
    try { after = await subject(directory, traces) } catch (error) {
      total.broken++
      appendFileSync(log, `${JSON.stringify({ ...edit, source: undefined, broken: String(error.message).slice(0, 200) })}\n`)
      continue
    } finally { writeFileSync(file, original) }
    total.edits++
    if (["comment", "unused function", "blank lines"].includes(edit.kind)) total.neutral++
    const row = { ...edit, source: undefined, steps: {} }
    for (const [step, now] of Object.entries(after)) {
      const was = base[step]
      const changed = now.result !== was.result
      total.decisions++
      if (changed) total.changed++
      const tally = perStep[step] ??= { trace: recorded[step], changed: 0, ranTraced: 0, ranProgram: 0 }
      if (changed) tally.changed++
      for (const [name, reran] of [["hand-kept, not bumped", false], ["whole program", now.program !== was.program], ["traced", now.traced !== was.traced]]) {
        if (reran) { policies[name].ran++; cost[name] += was.ms }
        if (reran && !changed) policies[name].needless++
        if (!reran && changed) { policies[name].stale++; if (name !== "hand-kept, not bumped") row.stale = [...row.stale ?? [], `${name}:${step}`] }
      }
      if (now.traced !== was.traced) tally.ranTraced++
      if (now.program !== was.program) tally.ranProgram++
      row.steps[step] = [changed, now.traced !== was.traced, now.why]
    }
    appendFileSync(log, `${JSON.stringify(row)}\n`)
  }
}))
for (const [name, value] of Object.entries(policies)) value.stepMs = Math.round(cost[name])
console.log(JSON.stringify({ node: process.version, candidates: all.length, total, policies, perStep }, null, 1))
