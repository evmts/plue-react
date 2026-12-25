import assert from "node:assert/strict"
import { test } from "node:test"
import vm from "node:vm"
import { instrument } from "../src/instrument.mjs"
import { analyze, transpile } from "./support.mjs"

const source = `
export const log: unknown[] = []
const table = { a: 1, b: 2 }
export function add(a: number, b = table.b): number { return a + b }
export const twice = (n: number): number => add(n, n)
export const pair = (n: number) => ({ n, m: n * 2 })
export function sum(xs: number[]) { "use strict"; let t = 0; for (const x of xs) t += x; return t } // tail
export function fail(x: string): never { throw new RangeError("no " + x) }
export function spread(...xs: number[]) { return xs.map(x => x + 1).filter(x => x > 2) }
export async function later(n: number) { await null; return n }
export function* count(n: number) { for (let i = 0; i < n; i++) yield i }
export class Box { constructor(private n = 1) {} grow() { this.n++; return this } get size() { return this.n } static of(n: number) { return new Box(n) } }
export const nested = (a: number) => (b: number) => { const c = () => a + b; return c() }
export function recur(n: number): number { return n <= 0 ? 0 : 1 + recur(n - 1) }
log.push(add(1), add(1, 5), twice(4), pair(2), sum([1, 2, 3]), spread(1, 2, 3), [...count(3)], new Box().grow().size, Box.of(4).size, nested(1)(2), recur(50))
try { fail("x") } catch (e) { log.push((e as Error).message) }
log.push(add.length, twice.length, twice.name, sum.name, spread.length, (sum as any).prototype === undefined)
`
function evaluate(text, globals) {
  const context = vm.createContext({ exports: {}, ...globals })
  context.globalThis = context
  vm.runInContext(transpile(text).replace(/^export (?=const|function|async|class)/gm, ""). replace(/^export \{\};?$/gm, "") + "\n;globalThis.$log = log; globalThis.$later = later", context)
  return context
}
const a = analyze("a.ts", source)
const pure = new Set(Object.keys(a.decls).filter(n => a.decls[n].pure?.fn))

test("probes keep results, names, lengths and line numbers", async () => {
  const hits = new Set()
  const code = instrument(source, a, 100, pure)
  assert.equal(code.split("\n").length, source.split("\n").length + 1)
  assert.ok(pure.has("add") && pure.has("twice") && pure.has("recur") && !pure.has("later") && !pure.has("count"))
  const wrap = (id, base, name, fn) => Object.defineProperties((...args) => { hits.add(id); return fn(...args) }, { name: { value: name }, length: { value: fn.length } })
  const x = evaluate(code, { __w: id => hits.add(id), __wp: id => hits.add(id), __wc: (id, _b, _a, run) => { hits.add(id); return run() }, __wf: wrap, __wk() {} })
  const y = evaluate(source, {})
  assert.equal(JSON.stringify(x.$log), JSON.stringify(y.$log))
  assert.equal(await x.$later(3), 3)
  assert.deepEqual([...hits].sort((p, q) => p - q), [100, ...a.regions.map(r => 100 + r.index)])
})
