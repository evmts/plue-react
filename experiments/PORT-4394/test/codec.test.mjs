import assert from "node:assert/strict"
import { test } from "node:test"
import { types } from "node:util"
import { makeCodec } from "../src/codec.mjs"
import { random } from "../bench/mutants.mjs"

const codec = makeCodec(types.isProxy, new WeakSet())
const round = v => codec.decode(codec.encode([v]))[0]

test("random values survive a round trip", () => {
  const next = random(1)
  const pick = list => list[Math.floor(next() * list.length)]
  function make(depth, seen) {
    if (depth === 0 || next() < 0.3) return pick([0, -0, 1.5, NaN, Infinity, -Infinity, "", "\ud800", "a\0b", true, false, null, undefined, 10n ** 30n])
    if (seen.length && next() < 0.15) return pick(seen)
    const kind = pick(["array", "object", "bare", "map", "set", "regexp", "error", "holes"])
    const out = kind === "array" ? [] : kind === "holes" ? [, 1, , 2] : kind === "object" ? {} : kind === "bare" ? Object.create(null) : kind === "map" ? new Map() : kind === "set" ? new Set() : kind === "regexp" ? /a+/gi : new TypeError("bad " + depth)
    seen.push(out)
    for (let i = Math.floor(next() * 4); i > 0; i--) {
      const v = make(depth - 1, seen)
      if (Array.isArray(out)) out.push(v)
      else if (out instanceof Map) out.set(make(0, seen), v)
      else if (out instanceof Set) out.add(v)
      else if (out instanceof RegExp) out.lastIndex = i
      else out[pick(["a", "b", "1", "__proto__x", "length"])] = v
    }
    if (next() < 0.2 && !(out instanceof RegExp)) Object.freeze(out)
    return out
  }
  for (let i = 0; i < 3000; i++) {
    const v = make(4, [])
    const text = codec.encode([v])
    assert.ok(text !== undefined)
    const back = codec.decode(text)[0]
    assert.deepStrictEqual(back, v)
    assert.equal(codec.encode([back]), text)
  }
})
test("shared references, cycles and frozen state are part of the value", () => {
  const x = {}
  assert.notEqual(codec.encode([[x, x]]), codec.encode([[{}, {}]]))
  x.self = x
  const y = round(x)
  assert.equal(y.self, y)
  assert.notEqual(codec.encode([Object.freeze([1])]), codec.encode([[1]]))
  assert.ok(Object.isFrozen(round(Object.freeze({ a: 1 }))))
})
test("anything that is not plain data is refused, without running it", () => {
  let ran = 0
  const symbol = { [Symbol("s")]: 1 }
  const odd = [() => 1, Symbol("s"), symbol, new Date(), new (class A {})(), new Proxy({}, { ownKeys() { ran++; return [] } }), { get a() { ran++; return 1 } },
    Object.defineProperty({}, "a", { value: 1 }), Object.assign([1], { extra: 1 }), new Uint8Array(2), Promise.resolve(), new WeakMap(), Object.create({ a: 1 }), Object.preventExtensions({ a: 1 })]
  for (const v of odd) assert.equal(codec.encode([v]), undefined)
  assert.equal(ran, 0)
  let deep = []
  for (let i = 0; i < 100000; i++) deep = [deep]
  assert.equal(codec.encode([deep]), undefined)
  assert.equal(codec.encode(["x".repeat(1 << 20)]), undefined)
})
test("an object the module owns is refused", () => {
  const owned = { a: 1 }
  const shared = new WeakSet([owned])
  assert.equal(makeCodec(types.isProxy, shared).encode([{ x: owned }]), undefined)
})
