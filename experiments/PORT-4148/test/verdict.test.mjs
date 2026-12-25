// A small project, recorded once by a real Vitest run, then edited in every way that should and should not matter.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { analyzeModule, Project, slice } from "../analyze.mjs"
import { Replayer } from "../engine.mjs"

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const modules = dirname(dirname(createRequire(import.meta.url).resolve("vitest/package.json")))
const root = mkdtempSync(join(tmpdir(), "behavior-"))
const files = {
  "package.json": '{"type":"module"}',
  "vitest.config.mjs": `import { behavior } from ${JSON.stringify(join(here, "plugin.mjs"))}
export default async () => ({ plugins: process.env.RECORD ? [await behavior()] : [], test: { include: ["test/*.test.ts"] } })`,
  "test/broken.test.ts": `import { expect, test } from "vitest"
import { cents } from "../src/price.ts"
test("already failing", () => expect(cents(1)).toBe(0))`,
  "test/orders.ts": `export const order = [{ price: 1, count: 2 }]
`,
  "test/expected.json": '{"cents": 220}',
  "test/helper.test.ts": `import { expect, test } from "vitest"
import { total } from "../src/price.ts"
import expected from "./expected.json"
import { order } from "./orders.ts"
test("order", () => expect(total(order, "us")).toBe(expected.cents))`,
  "src/price.ts": `import { RATES, type Region } from "./rates.ts"
let served = 0
export const cents = (amount: number): number => Math.round(amount * 100)
export function tax(amount: number, region: Region): number { return amount * RATES[region] }
export function total(items: Array<{ price: number; count: number }>, region: Region): number {
  const net = items.reduce((sum, item) => sum + item.price * item.count, 0)
  return cents(net + tax(net, region))
}
export function clamp(value: number): number { return value < 0 ? 0 : value > 10 ? 10 : value }
export function ticket(): number { served += 1; return served }
export function each(items: number[], visit: (n: number) => number): number[] { return items.map((n) => visit(n)) }
`,
  "src/rates.ts": `export type Region = "eu" | "us"
export const RATES: Record<Region, number> = { eu: 0.2, us: 0.1 }
`,
  "src/label.ts": `import { total } from "./price.ts"
export const label = (n: number): string => n >= 1000 ? "large" : "small"
export const orderLabel = (price: number): string => label(total([{ price, count: 1 }], "eu"))
`,
  "test/price.test.ts": `import { expect, test } from "vitest"
import { cents, clamp, total } from "../src/price.ts"
test("total", () => expect(total([{ price: 2, count: 3 }], "eu")).toBe(720))
test("cents", () => expect(cents(1.234)).toBe(123))
test("clamp", () => expect([clamp(-1), clamp(5), clamp(11)]).toEqual([0, 5, 10]))`,
  "test/label.test.ts": `import { expect, test } from "vitest"
import { orderLabel } from "../src/label.ts"
test("label", () => expect([orderLabel(1), orderLabel(100)]).toEqual(["small", "large"]))`,
  "test/state.test.ts": `import { expect, test } from "vitest"
import { each, ticket } from "../src/price.ts"
test("ticket", () => expect([ticket(), ticket()]).toEqual([1, 2]))
test("each", () => expect(each([1, 2], (n) => n + 1)).toEqual([2, 3]))`,
  "test/text.test.ts": `import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
test("text", () => expect(readFileSync("src/rates.ts", "utf8")).toContain("RATES"))`,
  "test/mock.test.ts": `import { expect, test, vi } from "vitest"
import { total } from "../src/price.ts"
vi.mock("../src/rates.ts", () => ({ RATES: { eu: 0, us: 0 } }))
test("mocked", () => expect(total([{ price: 1, count: 1 }], "eu")).toBe(100))`
}
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, RECORD: "1" } })
before(() => {
  for (const d of ["src", "test"]) mkdirSync(join(root, d))
  symlinkSync(modules, join(root, "node_modules"))
  for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text)
  const run = node(join(modules, "vitest/vitest.mjs"), "run")
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.match(run.stdout, /1 failed \| 6 passed/)
  writeFileSync(join(root, ".behavior/files/old.json"), JSON.stringify({ file: "test/old.test.ts", run: "earlier" }))
  const index = node(join(here, "cli.mjs"), "index")
  assert.equal(index.status, 0, index.stdout + index.stderr)
})
after(() => { for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text) })

function edit(path, ...changes) {
  let text = files[path]
  for (const [from, to] of changes) { assert.ok(text.includes(from), from); text = text.replace(from, to) }
  writeFileSync(join(root, path), text)
  try {
    const r = node(join(here, "cli.mjs"), "check")
    const run = [...r.stdout.matchAll(/^ {2}run test\/(\w+)/gm)].map((m) => m[1])
    assert.equal(r.status, run.length ? 1 : 0, r.stdout + r.stderr)
    // A test that was failing when recorded is never reported as holding.
    assert.ok(run.includes("broken"))
    return { run: run.filter((t) => t !== "broken"), text: r.stdout }
  } finally { writeFileSync(join(root, path), files[path]) }
}

test("comments, layout and types need no test", () => {
  assert.deepEqual(edit("src/price.ts", ["let served = 0", "// how many\nlet served: number   =  0"]).run, [])
})
test("a rewrite with the same answers needs only the test that runs under a mock", () => {
  assert.deepEqual(edit("src/price.ts", ["return value < 0 ? 0 : value > 10 ? 10 : value", "return Math.max(0, Math.min(10, value))"]).run, ["mock"])
})
test("a wrong answer names the test that saw it and shows the call", () => {
  const r = edit("src/price.ts", ["value > 10 ? 10", "value > 10 ? 11"])
  assert.deepEqual(r.run, ["mock", "price"])
  assert.match(r.text, /clamp\(#11;\)\n\s+was r#10;\n\s+now r#11;/)
})
test("a changed answer stops at the first caller that hides it", () => {
  // Totals move by a cent, and both labels stay the same.
  assert.deepEqual(edit("src/price.ts", ["return cents(net + tax(net, region))", "return cents(net + tax(net, region)) + 1"]).run, ["helper", "mock", "price"])
})
test("a constant is an input of the functions that read it", () => {
  assert.deepEqual(edit("src/rates.ts", ["eu: 0.2", "eu: 0.3"]).run, ["mock", "price", "text"])
  assert.deepEqual(edit("src/rates.ts", ["us: 0.1", "us: 0.3"]).run, ["helper", "mock", "text"])
})
test("an edit that reads a clock, the network or randomness is not replayed", () => {
  assert.deepEqual(edit("src/price.ts", ["return value < 0", "if (Math.random() > 2) return 1\n  return value < 0"]).run, ["mock", "price"])
  assert.deepEqual(edit("src/price.ts", ["return value < 0", "void fetch\n  return value < 0"]).run, ["mock", "price"])
})
test("an edit that never returns still gets an answer", () => {
  const r = edit("src/price.ts", ["return value < 0", "for (;;) {}\n  return value < 0"])
  assert.deepEqual(r.run, ["mock", "price"])
})
test("functions with hidden state or callbacks fall back to who called them", () => {
  assert.deepEqual(edit("src/price.ts", ["served += 1; return served", "served += 1; return served + 0"]).run, ["mock", "state"])
  assert.deepEqual(edit("src/price.ts", ["items.map((n) => visit(n))", "items.map((n) => (visit(n)))"]).run, [])
  assert.deepEqual(edit("src/price.ts", ["items.map((n) => visit(n))", "items.map((n) => visit(n) + 0)"]).run, ["mock", "state"])
})
test("module-level state selects every test that loaded the module", () => {
  assert.deepEqual(edit("src/price.ts", ["let served = 0", "let served = 1"]).run, ["helper", "label", "mock", "price", "state"])
})
test("helpers, data files and configuration select who depends on them", () => {
  assert.deepEqual(edit("test/orders.ts", ["price: 1", "price: 3"]).run, ["helper"])
  assert.deepEqual(edit("test/expected.json", ["220", "221"]).run, ["helper"])
  assert.equal(edit("package.json", ['"module"', '"module", "x": 1']).run.length, 6)
})
test("one warm process answers edit after edit", async () => {
  const w = new Replayer(join(root, ".behavior/records.json"))
  try {
    for (const by of [1, 2, 3]) {
      const load = { code: `(()=>{const f={"src/price.ts#clamp":(v)=>v*${by}};return{f,k:{},link(){},init(){}}})()`, consts: [], fresh: [], closures: { "src/price.ts#clamp": [] } }
      const { records, blobs } = JSON.parse(readFileSync(join(root, ".behavior/records.json"), "utf8"))
      const n = records.findIndex((r) => r.id === "src/price.ts#clamp" && blobs[r.in[0]] === "#5;")
      const { diverged, error } = await w.ask({ load, replay: [n] })
      assert.equal(error, undefined)
      assert.deepEqual(diverged, by === 1 ? [] : [[n, "r#" + 5 * by + ";"]])
    }
    const saved = JSON.parse(readFileSync(join(root, ".behavior/modules.json"), "utf8"))
    const project = new Project(new Map(saved.map(([p, , code]) => [p, analyzeModule(p, code)])))
    for (let i = 0; i < 2; i++) {
      const code = slice(project, ["src/price.ts#clamp"], [], new Set())
      const { error } = await w.ask({ load: { code, consts: [], fresh: [], closures: { "src/price.ts#clamp": [] } }, replay: [] })
      assert.equal(error, undefined)
    }
  } finally { await w.close() }
})
test("an edited test runs", () => {
  assert.deepEqual(edit("test/label.test.ts", ["orderLabel(1)", "orderLabel(2)"]).run, ["label"])
})
test("recording leaves the project alone", () => {
  for (const p of Object.keys(files)) assert.equal(readFileSync(join(root, p), "utf8"), files[p])
})
