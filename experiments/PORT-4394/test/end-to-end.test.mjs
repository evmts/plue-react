// Record a generated project once under Vitest, then ask about each edit.
// bench/adverse-run.mjs proves the expected failures by running every test.
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { before, test } from "node:test"
import { report } from "../cli.mjs"
import { generate, scenarios } from "../bench/adverse.mjs"
import { declarations, imports, listing } from "../bench/original.mjs"
import { open } from "../src/project.mjs"
import { from } from "./support.mjs"

const vitest = dirname(createRequire(join(from, "package.json")).resolve("vitest/package.json"))
const place = realpathSync(mkdtempSync(join(process.env.WITNESS_TEST_DIR ?? tmpdir(), "witness-")))
const project = dir => open({ root: dir, state: ".witness", from: "node_modules/vitest" })
const base = join(place, "base")
const src = name => "apps/web/src/" + name + ".test.ts"
const picked = d => d.tests.filter(t => t.reasons.length).map(t => t.test)
const made = new Map()
// The project after an edit, with the given records. Each edit has one directory.
function variant(edit, state = base) {
  const dir = made.get(edit) ?? join(place, "v" + made.size)
  if (!made.has(edit)) {
    made.set(edit, dir)
    generate(dir, edit, vitest)
    mkdirSync(join(dir, ".witness"))
  }
  copyFileSync(join(state, ".witness/state.json"), join(dir, ".witness/state.json"))
  return dir
}
// Which really failing tests does a recorded state fail to select?
async function missed(name, state = base, options) {
  const s = scenarios[name]
  const dir = variant(s, state)
  Object.assign(process.env, s.env)
  try {
    const d = await project(dir).check(options)
    const run = picked(d)
    return { d, run, dir, lost: (s.breaks ?? []).map(src).filter(t => !run.includes(t)) }
  } finally { for (const k of Object.keys(s.env ?? {})) delete process.env[k] }
}

before(async () => {
  generate(base, undefined, vitest)
  const { results } = await project(base).record({ calls: true })
  assert.deepEqual(results.filter(r => !r.ok), [])
})

test("no scenario loses a failing test", async t => {
  for (const name of Object.keys(scenarios)) await t.test(name, async () => {
    assert.deepEqual((await missed(name)).lost, [])
    assert.deepEqual((await missed(name, base, { replays: false })).lost, [])
  })
})
test("without recorded calls a rewritten helper selects every test that ran it", async () => {
  const quiet = join(place, "quiet")
  generate(quiet, undefined, vitest)
  await project(quiet).record({})
  for (const name of Object.keys(scenarios)) assert.deepEqual((await missed(name, quiet)).lost, [], name)
  const { run, d } = await missed("a hot helper is rewritten, same behaviour", quiet)
  assert.equal(run.filter(t => t.includes("/widget")).length, 40)
  assert.deepEqual(d.behaviour, [])
})
test("harmless edits run nothing but the test that starts a process", async () => {
  for (const name of ["nothing changed", "a hot helper is rewritten, same behaviour", "a comment in a hot helper changes",
    "an unused file is deleted", "a constant and the function beside it change"]) assert.deepEqual((await missed(name)).run, [src("child")], name)
})
test("a package's compiler settings reach every test under it", async () => {
  const dir = variant({ edit: all => ({ ...all, "apps/web/tsconfig.json": '{ "compilerOptions": { "jsx": "react" } }\n' }) })
  const d = await project(dir).check()
  assert.equal(picked(d).length, d.tests.length)
})
test("adding a function selects only the tests that list the module's exports", async () => {
  assert.deepEqual((await missed("a function is added to a hot module")).run, [src("child"), src("surface")])
})
test("a broken edge names the calls that changed", async () => {
  const { d, run } = await missed("a hot helper breaks at one edge")
  assert.deepEqual(run, [src("child"), src("widget1")])
  assert.ok(report(d).some(l => l.includes("clamp(101, 0, 100) was 100, now 99") || l.includes("widget(100) was 100, now 99")), report(d).join("\n"))
})
test("negative control: the shipped import graph misses reads it cannot see", async () => {
  const files = listing(base)
  const lost = []
  for (const [name, s] of Object.entries(scenarios)) {
    const dir = variant(s)
    const now = listing(dir)
    const text = (d, f) => { try { return readFileSync(join(d, f), "utf8") } catch { return undefined } }
    const changed = [...new Set([...files, ...now])].filter(f => /^(?:apps|packages)\//.test(f) && text(dir, f) !== text(base, f))
    const common = { root: dir, files: now, tests: now.filter(f => f.endsWith(".test.ts")), changed, project: "apps/web", shared: ["vitest.config.mjs", "apps/web/test/global.mjs"], before: f => text(base, f) }
    const { selected } = changed.length ? imports(common) : { selected: [] }
    if (changed.length) assert.ok(Array.isArray(declarations(common).selected))
    lost.push(...(s.breaks ?? []).map(src).filter(f => !selected.includes(f)))
  }
  assert.deepEqual(lost, ["locale", "routes", "override", "shape", "region"].map(src))
})
test("seeded fault: without one kind of observation the same checks fail", async () => {
  for (const [fault, names] of [["files", ["third-party code reads a changed JSON file", "a file is added to a listed directory", "a missing optional file appears"]],
    ["env", ["an environment variable changes"]], ["process,env", ["a child process script changes"]]]) {
    const dir = join(place, "fault-" + fault.replace(",", "-"))
    generate(dir, undefined, vitest)
    process.env.WITNESS_FAULT = fault
    try { await project(dir).record({ files: ["locale", "routes", "override", "region", "child"].map(src) }) } finally { delete process.env.WITNESS_FAULT }
    for (const name of names) assert.deepEqual((await missed(name, dir)).lost, scenarios[name].breaks.map(src), fault + ": " + name)
  }
})
test("a function that never returns is not replayed for ever", async () => {
  const dir = variant({ edit: all => ({ ...all, "apps/web/src/clamp.ts": all["apps/web/src/clamp.ts"].replace("return n <", "for (;;) if (n > 1e9) break\n  return n <") }) })
  const started = performance.now()
  const d = await project(dir).check()
  assert.ok(picked(d).includes(src("widget1")))
  assert.ok(d.behaviour.some(b => b.failed === "did not finish in time"))
  assert.ok(performance.now() - started < 20000)
})
test("damaged, missing and unproven records run the tests", async () => {
  const dir = variant({})
  const file = join(dir, ".witness/state.json")
  const text = readFileSync(file, "utf8")
  writeFileSync(file, text.replace('"ok":true', '"ok":!!!!'))
  assert.equal((await project(dir).check()).tests, undefined)
  writeFileSync(file, text)
  writeFileSync(join(dir, src("fresh")), 'import { test } from "vitest"\ntest("new", () => {})\n')
  assert.deepEqual(picked(await project(dir).check()), [src("child"), src("fresh")])
})
test("a failing test stays selected until it passes, and a pass is remembered per content", async () => {
  const s = scenarios["an error message changes"]
  const dir = variant(s)
  const bad = await project(dir).record({ files: [src("parse")] })
  assert.equal(bad.results[0].ok, false)
  assert.ok(picked(await project(dir).check()).includes(src("parse")))
  generate(join(place, "good"), undefined, vitest)
  writeFileSync(join(dir, "apps/web/src/parse.ts"), readFileSync(join(place, "good/apps/web/src/parse.ts"), "utf8"))
  assert.ok(picked(await project(dir).check()).includes(src("parse")))
  await project(dir).record({ files: [src("parse")] })
  assert.deepEqual(picked(await project(dir).check()), [src("child")])
})
