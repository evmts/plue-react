// Does a verdict ever miss a failure, and how much does it save? See prepare.mjs for the commands.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createVitest } from "vitest/node"
import { shape } from "../analyze.mjs"
import { compiler } from "../compile.mjs"
import { openEngine, openProject } from "../load.mjs"
import { apply, functionsOf, random, sites } from "./edits.mjs"

const root = process.cwd()
const [command, ...args] = process.argv.slice(2)
const lines = (p) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l))
const edits = () => JSON.parse(readFileSync("edits.json", "utf8"))
const sum = (a) => a.reduce((x, y) => x + y, 0)
const at = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))]

/** Edits go to random functions that some test really called, chosen with a fixed seed. */
async function generate() {
  const { project } = openProject(root)
  const { engine } = await openEngine(root, project)
  const touched = new Set([...engine.byFn.keys(), ...Object.keys(engine.data.opaqueRoot), ...Object.values(engine.data.files).flatMap((f) => f.hits)])
  const files = [...new Set(Object.values(engine.data.files).flatMap((f) => f.modules))].filter((f) => /^src\/.*\.ts$/.test(f)).sort()
  const pool = files.flatMap((path) => { const text = readFileSync(path, "utf8"); return [...functionsOf(path, text)].filter(([n]) => touched.has(path + "#" + n)).map(([name, fn]) => ({ path, text, name, fn })) })
  const next = random(4148)
  const pick = (a) => a[Math.floor(next() * a.length)]
  const out = []
  for (const [kind, count] of [["refactor", 60], ["fault", 90]]) {
    const seen = new Set()
    for (let n = 0; n < count;) {
      const p = pick(pool)
      const s = sites(p.text, p.fn, kind)
      if (!s.length) continue
      const r = apply(p.text, kind === "fault" ? [pick(s)] : Array.from({ length: Math.min(3, s.length) }, () => pick(s)))
      if (seen.has(p.path + r.text)) continue
      try { functionsOf(p.path, r.text) } catch { continue }
      seen.add(p.path + r.text)
      out.push({ id: kind + "-" + ++n, kind, path: p.path, fn: p.name, rules: r.rules, text: r.text })
    }
  }
  // Real revisions: each function as an older release published it, put back into today's module.
  const history = process.env.HISTORY
  const have = new Set()
  for (const v of history ? [28, 25, 23] : []) {
    for (const path of files) {
      const map = join(history, "r" + v, "package/dist/esm", path.slice(4, -3) + ".js.map")
      const old = existsSync(map) && JSON.parse(readFileSync(map, "utf8")).sourcesContent?.[0]
      if (!old) continue
      const now = readFileSync(path, "utf8")
      const before = functionsOf(path, old)
      for (const [name, fn] of functionsOf(path, now)) {
        const o = before.get(name)
        if (!o || !touched.has(path + "#" + name) || shape(o) === shape(fn)) continue
        const text = now.slice(0, fn.start) + old.slice(o.start, o.end) + now.slice(fn.end)
        if (have.has(path + text)) continue
        have.add(path + text)
        out.push({ id: `history-rc${v}-${path.split("/").pop()}-${name}`, kind: "history", path, fn: name, rules: ["body from rc." + v], text })
      }
    }
  }
  writeFileSync("edits.json", JSON.stringify(out))
  console.log(out.length + " edits over " + pool.length + " functions")
}

async function open() {
  const { project } = openProject(root)
  const { engine } = await openEngine(root, project)
  const { plugins } = await import(pathToFileURL(join(root, "behavior.config.mjs")).href)
  return { engine, project, c: await compiler(root, plugins()) }
}

/** The declaration tracer Smithers ships, unmodified. It reads TypeScript only, so VibeLang goes in as compiled JavaScript. */
async function shippedTracer(checkout, engine, project) {
  const dir = join(resolve(checkout), "packages/smithers/bin/affected")
  const { syntax } = await import(pathToFileURL(join(dir, "syntax.mjs")).href)
  const { selectSymbols } = await import(pathToFileURL(join(dir, "symbols.mjs")).href)
  const text = (p) => p.endsWith(".vibe") ? project.modules.get(p)?.code ?? "" : readFileSync(p, "utf8")
  const fact = (p, t) => syntax(p.replace(/\.vibe$/, ".ts"), t, true)
  const known = new Map()
  return (path, edited) => {
    const get = (k) => {
      const p = k.slice(4)
      if (p === path) return fact(p, edited)
      if (!known.has(p)) known.set(p, fact(p, text(p)))
      return known.get(p)
    }
    const lookup = (from, spec) => {
      if (!spec.startsWith(".")) return null
      const m = project.find(relative(root, resolve(root, from.slice(4), "..", spec)))
      return m ? "pkg/" + m.path : undefined
    }
    const before = fact(path, text(path))
    return selectSymbols({ tests: engine.tests.map((t) => "pkg/" + t), relevant: ["pkg/" + path], cache: { get, save: () => 0 }, lookup,
      loadBase: () => before.open ? undefined : before.symbols, source: /\.([cm]?[jt]sx?|vibe)$/, root: "pkg" }).selected.map((t) => t.slice(4))
  }
}

/** Ground truth from an unrecorded Vitest. Each run starts fresh: a reused one kept modules of the edit before. */
async function failures(files) {
  const v = await createVitest("test", { watch: false, reporters: [{}], root })
  const specs = new Map((await v.globTestSpecifications()).map((s) => [relative(root, s.moduleId), s]))
  const r = await v.runTestSpecifications(files.map((f) => specs.get(f)), true)
  await v.close()
  process.exitCode = 0
  return r.testModules.filter((m) => !m.ok()).map((m) => relative(root, m.moduleId))
}

async function run(out, only) {
  const { engine, project, c } = await open()
  const shipped = process.env.SMITHERS ? await shippedTracer(process.env.SMITHERS, engine, project) : undefined
  const clean = await failures(engine.tests)
  if (clean.length) throw new Error("The unedited suite fails: " + clean)
  let n = 0
  for (const x of edits()) {
    if (only && !new RegExp(only).test(x.id)) continue
    const original = readFileSync(x.path, "utf8")
    const tracer = shipped?.(x.path, x.text)
    const row = { id: x.id, kind: x.kind, path: x.path, fn: x.fn, rules: x.rules }
    try {
      writeFileSync(x.path, x.text)
      let t = performance.now()
      const edit = new Map([[x.path, await c.module(x.path)]])
      row.compileMs = performance.now() - t
      t = performance.now()
      const v = await engine.verdict(edit)
      row.verdictMs = performance.now() - t
      const coverage = (await engine.verdict(edit, { replay: false })).selected
      const loaders = engine.loaders(x.path)
      // Every tenth edit runs the whole suite, in case a test that never loaded the file can fail.
      row.full = n++ % 10 === 0
      row.failed = await failures(row.full ? engine.tests : loaders)
      const miss = (s) => row.failed.filter((f) => !s.includes(f))
      Object.assign(row, { files: loaders.length, shipped: tracer?.length, coverage: coverage.length, behavior: v.selected.length, replayed: v.replayed,
        missed: miss(v.selected), missedCoverage: miss(coverage), missedShipped: tracer && miss(tracer), example: v.examples[0]?.id })
    } finally { writeFileSync(x.path, original) }
    appendFileSync(out, JSON.stringify(row) + "\n")
    console.log(x.id, x.path + "#" + x.fn, `file ${row.files} coverage ${row.coverage} behaviour ${row.behavior} failed ${row.failed.length} missed ${row.missed.length}`)
  }
  await c.close()
}

/** New verdicts against failures already established. The ground truth does not depend on this experiment's code. */
async function recheck(from, to) {
  const { engine, c } = await open()
  const byId = new Map(edits().map((x) => [x.id, x]))
  for (const row of lines(from)) {
    const x = byId.get(row.id)
    let t = performance.now()
    const edit = new Map([[x.path, await c.module(x.path, x.text)]])
    const compileMs = performance.now() - t
    t = performance.now()
    const v = await engine.verdict(edit)
    const verdictMs = performance.now() - t
    const coverage = (await engine.verdict(edit, { replay: false })).selected
    appendFileSync(to, JSON.stringify({ ...row, compileMs, verdictMs, files: engine.loaders(x.path).length, coverage: coverage.length, behavior: v.selected.length, replayed: v.replayed,
      missed: row.failed.filter((f) => !v.selected.includes(f)), missedCoverage: row.failed.filter((f) => !coverage.includes(f)), example: v.examples[0]?.id }) + "\n")
  }
  await c.close()
}

/** Save to answer, three rounds, with the arms in rotating order. */
async function time(out, ids) {
  const { spawnSync } = await import("node:child_process")
  const { engine, c } = await open()
  const v = await createVitest("test", { watch: false, reporters: [{}], root })
  await v.start()
  const specs = new Map((await v.globTestSpecifications()).map((s) => [relative(root, s.moduleId), s]))
  const cold = (files) => {
    const t = performance.now()
    if (files.length) spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...files], { env: { ...process.env, RECORD: "" } })
    return performance.now() - t
  }
  const warm = async (files) => {
    const t = performance.now()
    if (files.length) await v.runTestSpecifications(files.map((f) => specs.get(f)), false)
    return performance.now() - t
  }
  for (const x of edits().filter((e) => ids.includes(e.id))) {
    const original = readFileSync(x.path, "utf8")
    try {
      writeFileSync(x.path, x.text)
      for (let round = 0; round < 3; round++) {
        v.invalidateFile(resolve(x.path))
        const t = performance.now()
        const edit = new Map([[x.path, await c.module(x.path)]])
        const { selected } = await engine.verdict(edit)
        const verdict = performance.now() - t
        const arms = [["file", engine.loaders(x.path)], ["coverage", (await engine.verdict(edit, { replay: false })).selected], ["behavior", selected]]
        const row = { id: x.id, round, verdict, n: Object.fromEntries(arms.map(([k, f]) => [k, f.length])), cold: {}, warm: {} }
        for (let i = 0; i < 3; i++) { const [k, f] = arms[(i + round) % 3]; row.cold[k] = cold(f) }
        for (const [k, f] of arms) row.warm[k] = await warm(f)
        appendFileSync(out, JSON.stringify(row) + "\n")
        console.log(JSON.stringify(row))
      }
    } finally { writeFileSync(x.path, original) }
  }
  await c.close()
}

function summarize(path) {
  const all = lines(path)
  for (const kind of ["refactor", "fault", "history", "all"]) {
    const r = all.filter((x) => kind === "all" || x.kind === kind)
    if (!r.length) continue
    const total = (k) => sum(r.map((x) => Array.isArray(x[k]) ? x[k].length : x[k] ?? 0))
    const safe = r.filter((x) => !x.failed.length)
    console.log(kind, JSON.stringify({ edits: r.length, breaking: r.length - safe.length, failedFiles: total("failed"),
      selected: { file: total("files"), shipped: total("shipped"), coverage: total("coverage"), behavior: total("behavior") },
      missed: { shipped: total("missedShipped"), coverage: total("missedCoverage"), behavior: total("missed") },
      safeEditsWithNoTestToRun: safe.filter((x) => !x.behavior).length + "/" + safe.length,
      verdictMs: { p50: +at(r.map((x) => x.verdictMs), 0.5).toFixed(1), p95: +at(r.map((x) => x.verdictMs), 0.95).toFixed(1), max: +Math.max(...r.map((x) => x.verdictMs)).toFixed(1) },
      compileMs: { p50: +at(r.map((x) => x.compileMs), 0.5).toFixed(1), p95: +at(r.map((x) => x.compileMs), 0.95).toFixed(1) } }))
  }
}

if (command === "edits") await generate()
else if (command === "run") await run(...args)
else if (command === "recheck") await recheck(...args)
else if (command === "time") await time(args[1], args.slice(2))
else if (command === "sum") summarize(args[0])
else throw new Error("edits, run, recheck, time or sum")
process.exit()
