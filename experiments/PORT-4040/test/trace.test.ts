import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

const source = new URL("../src/", import.meta.url)
const register = new URL("register.ts", source).href

type Files = Readonly<Record<string, string>>
interface Ran { readonly result: unknown; readonly token: string; readonly why: string }

const main = (handler = "handler") => `
import { make } from ${JSON.stringify(new URL("CodeTrace.ts", source).href)}
import { handler, other } from "./steps.ts"
const steps = { run: ${handler} }
const trace = make({ file: "traces.log" })
const token = trace.tokenFor("s", "")
const why = trace.explained.get("s")
const result = trace.observe("s", "", { url: import.meta.url, line: 4 }, steps.run)
console.log(JSON.stringify({ result, token, why }))
`

const project = (files: Files) => {
  const directory = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "code-trace-"))
  const write = (changed: Files): void => {
    for (const [name, text] of Object.entries(changed)) {
      mkdirSync(dirname(join(directory, name)), { recursive: true })
      writeFileSync(join(directory, name), text)
    }
  }
  write({ "main.ts": main(), "package.json": `{"type":"module"}`, ...files })
  const run = (): Ran => {
    const done = spawnSync(process.execPath, ["--import", register, "main.ts"], { cwd: directory, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } })
    assert.equal(done.status, 0, done.stderr)
    return JSON.parse(done.stdout) as Ran
  }
  return { directory, write, run }
}

const reuses = (name: string, files: Files, edit: Files): void => {
  test(`reuses: ${name}`, () => {
    const { run, write } = project(files)
    const first = run()
    write(edit)
    const second = run()
    assert.equal(second.token, first.token, second.why)
    assert.deepEqual(second.result, first.result, "the reused result must be what a real run gives")
  })
}

const runsAgain = (name: string, files: Files, edit: Files, options: { readonly sameResult?: boolean } = {}): void => {
  test(`runs again: ${name}`, () => {
    const { run, write } = project(files)
    const first = run()
    // The unedited program must be reusable, or running again after the edit shows nothing.
    assert.equal(run().token, first.token, "without an edit the step is reused")
    write(edit)
    const second = run()
    if (options.sameResult !== true) assert.notDeepEqual(second.result, first.result, "the edit must matter")
    assert.notEqual(second.token, first.token, second.why)
  })
}

const steps = (body: string, before = "") => `${before}\nexport const handler = () => ${body}\nexport const other = () => "other"\n`

reuses("nothing changed", { "steps.ts": steps("1") }, {})
reuses("comments, blank lines and types", { "steps.ts": steps("add(1)", "const add = (n: number) => n + 1") }, {
  "steps.ts": steps("add(1)", "// Adds.\n\ntype N = number\nconst add = (\n  n: N // the number\n): N => n + 1")
})
reuses("a function the step never called", { "steps.ts": steps("used()", "const used = () => 1\nconst idle = () => 2") }, {
  "steps.ts": steps("used()", "const used = () => 1\nconst idle = () => 3")
})
reuses("a function called only on the branch not taken", { "steps.ts": steps("process.argv.length > 9 ? rare() : 1", "const rare = () => 2") }, {
  "steps.ts": steps("process.argv.length > 9 ? rare() : 1", "const rare = () => 3")
})
reuses("an unused export of a module it imports", { "a.ts": "export const x = 1\nexport const y = 1", "steps.ts": steps("x", `import { x } from "./a.ts"`) }, {
  "a.ts": "export const x = 1\nexport const y = 2"
})
reuses("printing at the top level", { "steps.ts": steps("1", "") }, { "steps.ts": `${steps("1")}\nif (process.argv.includes("--x")) console.error("x")\n` })

runsAgain("a function it called", { "steps.ts": steps("used()", "const used = () => 1") }, { "steps.ts": steps("used()", "const used = () => 2") })
runsAgain("a constant behind two re-exports", {
  "a.ts": "export const x = 1", "b.ts": `export * from "./a.ts"`, "c.ts": `export { x as z } from "./b.ts"`, "steps.ts": steps("N.z", `import * as N from "./c.ts"`)
}, { "a.ts": "export const x = 2" })
runsAgain("an import pointed at another module", {
  "a.ts": "export const f = () => 1", "b.ts": "export const f = () => 2", "steps.ts": steps("f()", `import { f } from "./a.ts"`)
}, { "steps.ts": steps("f()", `import { f } from "./b.ts"`) })
runsAgain("a different handler for the same step", { "steps.ts": steps("1") }, { "main.ts": main("other") })
runsAgain("a helper that built a constant at import", { "steps.ts": steps("table[1]", "const build = () => [1, 2]\nconst table = build()") }, {
  "steps.ts": steps("table[1]", "const build = () => [1, 3]\nconst table = build()")
})
runsAgain("a getter and a toString nothing calls by name", { "steps.ts": steps("`${o}${o.g}`", "const o = { get g() { return 1 }, toString() { return 'a' } }") }, {
  "steps.ts": steps("`${o}${o.g}`", "const o = { get g() { return 1 }, toString() { return 'b' } }")
})
runsAgain("a default parameter", { "steps.ts": steps("f()", "const f = (n = 1) => n") }, { "steps.ts": steps("f()", "const f = (n = 2) => n") })
runsAgain("a default parameter that throws", {
  "steps.ts": steps("{ try { return f() } catch (e) { return String(e) } }", "const f = (n = (() => { throw 'a' })()) => n")
}, { "steps.ts": steps("{ try { return f() } catch (e) { return String(e) } }", "const f = (n = (() => { throw 'b' })()) => n") })
runsAgain("a class field, a method and what it extends", {
  "steps.ts": steps("new B().m()", "class A { k = 1 }\nclass B extends A { m() { return this.k } }")
}, { "steps.ts": steps("new B().m()", "class A { k = 2 }\nclass B extends A { m() { return this.k } }") })
runsAgain("a value a factory captured before the step", { "steps.ts": `const make = (n: number) => () => n\nexport const handler = make(1)\nexport const other = 1` }, {
  "steps.ts": `const make = (n: number) => () => n\nexport const handler = make(2)\nexport const other = 1`
})
runsAgain("state another module set at import", {
  "state.ts": "export let level = 1\nexport const setLevel = (n: number) => { level = n }", "setup.ts": `import { setLevel } from "./state.ts"\nsetLevel(5)`,
  "steps.ts": steps("level", `import "./setup.ts"\nimport { level } from "./state.ts"`)
}, { "setup.ts": `import { setLevel } from "./state.ts"\nsetLevel(6)` })
runsAgain("a registry filled at import", {
  "steps.ts": steps("rules.length", "const rules: string[] = []\nconst rule = (s: string) => rules.push(s)\nconst one = rule('a')")
}, { "steps.ts": steps("rules.length", "const rules: string[] = []\nconst rule = (s: string) => rules.push(s)\nconst one = rule('a'), two = rule('b')") })
runsAgain("an array a helper filled at import", {
  "steps.ts": steps("rules.length", "const rules: string[] = []\nconst fill = (list: string[]) => { list.push('a') }\nfill(rules)")
}, { "steps.ts": steps("rules.length", "const rules: string[] = []\nconst fill = (list: string[]) => { list.push('a', 'b') }\nfill(rules)") })
runsAgain("a new call that sets state it reads", {
  "steps.ts": steps("level", "let level = 1\nconst setLevel = (n: number) => { level = n }")
}, { "steps.ts": steps("level", "let level = 1\nconst setLevel = (n: number) => { level = n }\nsetLevel(5)") })
runsAgain("a patched built-in", { "steps.ts": steps("[1].twice()", "Object.assign(Array.prototype, { twice() { return 2 } })") }, {
  "steps.ts": steps("[1].twice()", "Object.assign(Array.prototype, { twice() { return 3 } })")
})
runsAgain("a dependency's version", {
  "node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","type":"module","exports":"./i.js"}`, "node_modules/dep/i.js": "export const f = () => 1", "steps.ts": steps("f()", `import { f } from "dep"`)
}, { "node_modules/dep/package.json": `{"name":"dep","version":"1.0.1","type":"module","exports":"./i.js"}`, "node_modules/dep/i.js": "export const f = () => 2" })
runsAgain("a JSON file it imports", { "a.json": `{"n":1}`, "steps.ts": steps("data.n", `import data from "./a.json" with { type: "json" }`) }, { "a.json": `{"n":2}` })

test("never reuses a step that runs code chosen at run time", () => {
  const { run } = project({ "steps.ts": steps("eval('1')") })
  const first = run()
  const second = run()
  assert.notEqual(second.token, first.token)
  assert.match(second.why, /chosen at run time/)
})

test("an undone edit finds the first result again", () => {
  const { run, write } = project({ "steps.ts": steps("1") })
  const first = run()
  write({ "steps.ts": steps("2") })
  assert.notEqual(run().token, first.token)
  write({ "steps.ts": steps("1") })
  assert.equal(run().token, first.token)
})

test("a damaged trace file costs a run and never a wrong result", () => {
  const { directory, run, write } = project({ "steps.ts": steps("used()", "const used = () => 1") })
  const first = run()
  const file = join(directory, "traces.log")
  const whole = readFileSync(file, "utf8")
  writeFileSync(file, whole.slice(0, whole.length - 20))
  write({ "steps.ts": steps("used()", "const used = () => 2") })
  const second = run()
  assert.notEqual(second.token, first.token)
  appendFileSync(file, "\nnot a trace")
  assert.equal(run().token, second.token)
})

test("refuses to start without the loader", () => {
  const { directory } = project({ "steps.ts": steps("1") })
  const done = spawnSync(process.execPath, ["main.ts"], { cwd: directory, encoding: "utf8" })
  assert.notEqual(done.status, 0)
  assert.match(done.stderr, /--import/)
})

// A known gap, kept as a test so that closing it is noticed: a write through another name for the
// same array is not seen as a write, so the function that made it is missing from the trace.
test("known gap: state written through an alias", { todo: "alias writes are not traced" }, () => {
  const before = "const list: string[] = []\nconst alias = list\nconst fill = () => { alias.push('a') }\nconst done = fill()"
  const { run, write } = project({ "steps.ts": steps("list.join()", before) })
  const first = run()
  write({ "steps.ts": steps("list.join()", before.replace("'a'", "'b'")) })
  assert.notEqual(run().token, first.token)
})
