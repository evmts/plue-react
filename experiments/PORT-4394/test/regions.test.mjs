import assert from "node:assert/strict"
import { test } from "node:test"
import { analyze } from "./support.mjs"

const base = `
import { join } from "./path.ts"
const table = { a: 1, b: 2 }
const frozen = Object.freeze([1, 2])
let count = 0
export function add(a: number, b = 1): number { return a + b + table.a }
export const twice = (n: number): number => add(n, n)
export function next(): number { return ++count }
export function outer(xs: number[]) { return xs.map(x => { return x * 2 }) }
export class Box { size = 1; grow() { this.size++ } get half() { return this.size / 2 } }
console.log("loaded")
`
const a = analyze("a.ts", base)
const edit = (from, to) => { assert.ok(base.includes(from)); return analyze("a.ts", base.replace(from, to)) }
const changed = b => ({
  residual: a.residual.hash !== b.residual.hash,
  regions: a.regions.filter(r => b.regions.find(x => x.key === r.key)?.hash !== r.hash).map(r => r.key),
  decls: [...new Set([...Object.keys(a.decls), ...Object.keys(b.decls)])].filter(n => a.decls[n]?.hash !== b.decls[n]?.hash)
})

test("comments, types and layout change nothing", () => {
  for (const b of [edit("return a + b", "/* sum */ return (a as number) +\n    b"), edit("(n: number): number =>", "(n) =>"), edit("export class", "interface Unused { x: 1 }\n// note\nexport class")])
    assert.deepEqual(changed(b), { residual: false, regions: [], decls: [] })
})
test("a body edit changes that body only", () => {
  assert.deepEqual(changed(edit("x * 2", "x * 3")), { residual: false, regions: ["outer/0/0"], decls: [] })
  assert.deepEqual(changed(edit("this.size++", "this.size += 2")), { residual: false, regions: ["Box/0"], decls: [] })
  assert.deepEqual(changed(edit("return ++count", "return count++")), { residual: false, regions: ["next/0"], decls: [] })
})
test("a signature, constant or class field belongs to its declaration", () => {
  assert.deepEqual(changed(edit("b = 1", "b = 2")), { residual: false, regions: [], decls: ["add"] })
  assert.deepEqual(changed(edit("b: 2 }", "b: 3 }")), { residual: false, regions: [], decls: ["table"] })
  assert.deepEqual(changed(edit("size = 1", "size = 2")), { residual: false, regions: [], decls: ["Box"] })
  assert.deepEqual(changed(edit("let count", "const count")).decls, ["count"])
})
test("code that runs on load is one piece", () => {
  assert.equal(changed(edit('"loaded"', '"ready"')).residual, true)
  assert.equal(changed(edit('console.log("loaded")', 'import "./other.ts"')).residual, true)
})
test("comments and types that do change what runs", () => {
  const residual = text => analyze("a.ts", text).residual.hash
  const use = body => residual('import { a } from "./a.ts"\nexport function f(x) { ' + body + " }")
  assert.equal(use("return a(x)"), use("return x + a.b"))
  assert.notEqual(use("return a(x)"), use("return x as a"))
  assert.notEqual(residual("// @vitest-environment jsdom\nlet x"), residual("let x"))
  assert.notEqual(residual("/** @jsxImportSource a */\nlet x"), residual("/** @jsxImportSource b */\nlet x"))
  assert.equal(analyze("a.ts", "export class A { @field() x: number = 1 }").coarse, "uses decorators")
})
test("every meaningful token counts", () => {
  const parts = ["a + b", "a - b", "a && b", "!a", "-a", "~a", "a?.b", "a.b", "a ?? b", "[a, , b]", "[a, b]", "`x${a}`", "`y${a}`", "/a/g", "/a/i", "async () => a", "() => a", "typeof a", "void a",
    "new a", "a()", "a?.()", "[...a]", "{ ...a }", "{ a }", "{ a: b }", "{ [a]: b }", "{ 'a': b }", "'a'", "\"b\"", "1", "1n", "a = b", "a += b", "a++", "++a", "delete a.b", "a in b", "a instanceof b", "function* () {}", "function () {}", "class { static x = 1 }", "class { x = 1 }"]
  const seen = new Map()
  for (const p of parts) {
    const m = analyze("a.ts", "export function f(a, b) { return (" + (p.startsWith("{") ? "(" + p + ")" : p) + ") }")
    const h = m.regions.map(r => r.hash).join() + m.residual.hash
    assert.ok(!seen.has(h), p + " looks like " + seen.get(h))
    seen.set(h, p)
  }
  const returns = ["return\na", "return a"].map(t => analyze("a.ts", "export function f(a) { " + t + " }").regions[0].hash)
  assert.notEqual(...returns)
})
test("only functions of their arguments and constants are pure", () => {
  const pure = Object.keys(a.decls).filter(n => a.decls[n].pure)
  assert.deepEqual(pure, ["table", "frozen", "add", "twice", "outer"])
  for (const body of ["Date.now()", "Math.random()", "this", "arguments.length", "process.env.A", "globalThis", "fetch(x)", "new Error().stack", "x.constructor", "import('./a.ts')", "(x.y = 1, Object.prototype)", "outside++", "(outside = 1)", "eval(x)", "performance.now()", "Symbol('a')", "require('a')"])
    assert.equal(analyze("a.ts", "let outside = 0\nexport function f(x) { return " + body + " }").decls.f.pure, undefined, body)
  assert.equal(analyze("a.ts", "export async function f(x) { return x }").decls.f.pure, undefined)
  assert.equal(analyze("a.ts", "const re = /a/g\nexport function f(x) { return re.test(x) }").decls.f.pure, undefined)
  assert.equal(analyze("a.ts", "export function f(x) { return g(x) }\nfunction g(x) { return Date.now() }").decls.f.pure, undefined)
})
test("uses of a constant are read, handed out or changed", () => {
  const marks = body => analyze("a.ts", "const t = [1]\nexport function f(x) { " + body + " }").regions.flatMap(r => r.refs).filter(r => /^t[!~]$/.test(r))
  assert.deepEqual(marks("return t.includes(x)"), [])
  assert.deepEqual(marks("return t[x]"), ["t~"])
  for (const b of ["t.push(x)", "t[0] = x", "return t", "x(t)", "delete t[0]", "t[0]++", "Object.assign(t, x)", "x.y = t", "return { t }", "t.length = 0", "t.forEach((v, i, all) => all.pop())"]) assert.deepEqual(marks(b), ["t!"], b)
})
test("local names shadow module names", () => {
  const refs = body => analyze("a.ts", "const t = 1\nexport function f(x) { " + body + " }").regions[0].refs
  assert.ok(!refs("const t = x; return t").includes("t"))
  assert.ok(!refs("for (const t of x) x(t)").includes("t"))
  assert.ok(!refs("if (x) { var t = 1 } return t").includes("t"))
  assert.ok(!refs("try { x() } catch (t) { x(t) }").includes("t"))
  assert.ok(refs("{ const t = x; x(t) } return t").includes("t"))
  assert.ok(refs("return { t }").includes("t"))
  assert.ok(!refs("return { t: x }.t").includes("t"))
})
