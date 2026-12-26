// Run every adverse scenario: what each selector picks, and which tests
// really fail when all of them run.
//   node bench/adverse-run.mjs <empty output directory> [scenario text]
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { open } from "../src/project.mjs"
import { generate, scenarios } from "./adverse.mjs"
import { both, declarations, imports, listing } from "./original.mjs"

export async function run(out, only = "", log = console.log) {
  out = resolve(out)
  mkdirSync(out, { recursive: true })
  out = realpathSync(out)
  const vitest = dirname(createRequire(join(process.env.SMITHERS_BASE, process.env.VITEST_FROM ?? "packages/smithers/flows/plan", "package.json")).resolve("vitest/package.json"))
  const at = name => join(out, name.replace(/\W+/g, "-"))
  const project = dir => open({ root: dir, state: ".witness", from: "node_modules/vitest" })
  const base = at("base")
  if (!existsSync(base)) {
    generate(base, undefined, vitest)
    const { results } = await project(base).record({ calls: true })
    const bad = results.filter(r => !r.ok)
    if (bad.length) throw Error("The unchanged project fails: " + bad[0].path + " " + bad[0].error)
  }
  const before = path => existsSync(join(base, path)) ? readFileSync(join(base, path), "utf8") : undefined
  const rows = []
  for (const [name, s] of Object.entries(scenarios)) {
    if (!name.includes(only)) continue
    const dir = at(name)
    generate(dir, s, vitest)
    mkdirSync(join(dir, ".witness"), { recursive: true })
    copyFileSync(join(base, ".witness/state.json"), join(dir, ".witness/state.json"))
    Object.assign(process.env, s.env)
    const p = project(dir)
    const t0 = performance.now()
    const d = await p.check()
    const ms = performance.now() - t0
    const observed = await project(dir).check({ replays: false })
    const files = listing(dir)
    const old = listing(base)
    const changed = [...new Set([...files, ...old])].filter(f => /^(?:apps|packages)\//.test(f) && (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : undefined) !== before(f)).sort()
    const tests = d.tests.map(t => t.test)
    const common = { root: dir, files, tests, changed, project: "apps/web", shared: ["vitest.config.mjs", "apps/web/test/global.mjs"], before }
    const picks = {
      imports: changed.length ? imports(common).selected : [],
      declarations: changed.length ? declarations(common).selected : [],
      both: changed.length ? both(common).selected : [],
      observed: observed.tests.filter(t => t.reasons.length).map(t => t.test),
      replayed: d.tests.filter(t => t.reasons.length).map(t => t.test)
    }
    const plain = await p.record({ instrumented: false })
    for (const k of Object.keys(s.env ?? {})) delete process.env[k]
    const fails = plain.results.filter(r => !r.ok).map(r => r.path).sort()
    const expected = (s.breaks ?? []).map(t => "apps/web/src/" + t + ".test.ts")
    if (fails.join() !== expected.join()) throw Error(name + ": expected failures " + expected + ", saw " + fails)
    const missed = Object.fromEntries(Object.entries(picks).map(([k, v]) => [k, fails.filter(f => !v.includes(f)).map(f => f.split("/").pop())]))
    rows.push({ name, total: tests.length, fails: fails.length, picks: Object.fromEntries(Object.entries(picks).map(([k, v]) => [k, v.length])), missed, ms: Math.round(ms),
      differ: d.behaviour?.reduce((n, b) => n + (b.differ?.length ?? 0), 0) ?? 0 })
    const r = rows.at(-1)
    log(name.padEnd(48), "fail", String(r.fails).padStart(2), "| run", ...Object.entries(r.picks).map(([k, v]) => k + " " + String(v).padStart(2) + (r.missed[k].length ? " MISSED " + r.missed[k].join(",") : "")), "|", r.ms + "ms")
  }
  return rows
}
if (import.meta.main) {
  if (!process.argv[2]) throw Error("Give an empty output directory.")
  const rows = await run(process.argv[2], process.argv[3])
  const sum = k => rows.reduce((n, r) => n + r.missed[k].length, 0)
  console.log(JSON.stringify({ scenarios: rows.length, failures: rows.reduce((n, r) => n + r.fails, 0), missed: { imports: sum("imports"), declarations: sum("declarations"), both: sum("both"), observed: sum("observed"), replayed: sum("replayed") },
    run: Object.fromEntries(["imports", "declarations", "both", "observed", "replayed"].map(k => [k, rows.reduce((n, r) => n + r.picks[k], 0)])) }))
}
