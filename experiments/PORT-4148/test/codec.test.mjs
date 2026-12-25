import assert from "node:assert/strict"
import test from "node:test"
import { decode, encode, observe, Opaque } from "../codec.mjs"

const same = (v) => { const t = encode(v); assert.equal(encode(decode(t)), t); return decode(t) }

test("plain data survives, including what JSON loses", () => {
  const o = { u: undefined, n: NaN, z: -0, i: Infinity, b: 10n, s: 'a"\\\n\ud800', a: [1, , 3], m: new Map([[{ k: 1 }, new Set([1])]]), r: /a"b/gi, d: new Date(5), t: Float64Array.of(1, -0) }
  const back = same(o)
  assert.deepStrictEqual(back, o)
  assert.ok(Object.is(back.z, -0) && !(1 in back.a))
  same(Object.create(null))
  same(JSON.parse('{"__proto__": 1}'))
})
test("aliases and cycles are part of the value", () => {
  const x = [1]
  assert.notEqual(encode([x, x]), encode([[1], [1]]))
  const c = {}; c.self = c
  const back = same(c)
  assert.equal(back.self, back)
})
test("frozen and reordered objects differ", () => {
  assert.notEqual(encode(Object.freeze([1])), encode([1]))
  assert.notEqual(encode({ a: 1, b: 2 }), encode({ b: 2, a: 1 }))
  assert.ok(Object.isFrozen(same(Object.freeze({ a: 1 }))))
})
test("anything with hidden behaviour is refused", () => {
  class A {}
  for (const v of [() => 1, new A(), Symbol("x"), { get a() { return 1 } }, new Proxy({}, {}), { [Symbol.iterator]: 1 }, Promise.resolve(), new WeakMap()]) {
    assert.throws(() => encode([v]), Opaque)
  }
})
test("a call is judged on its result, its writes and what the result shares", () => {
  const see = (f, ...a) => observe(f, a, encode(a)).out
  assert.notEqual(see((x) => x, [1]), see((x) => [...x], [1]))
  assert.notEqual(see((x) => { x.push(1) }, []), see(() => {}, []))
  assert.notEqual(see(() => { throw new TypeError("a") }), see(() => { throw new RangeError("a") }))
  assert.equal(see(() => { throw new TypeError("a") }), see(() => { const e = new TypeError("a"); throw e }))
  assert.equal(see(() => () => 1), undefined)
})
