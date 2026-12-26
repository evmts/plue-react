/** The stand-in brand reader against the shipped one, on the values it exists to tell apart. */
import { runInNewContext } from "node:vm"
import { expect, it } from "vitest"

interface Brands {
  readonly nativeBrand: (value: object) => string | undefined
  readonly isNativeUrl: (value: object) => boolean
}

const load = (module: string, base: string) => import(new URL(module, base).href) as Promise<Brands>
const shipped = await load("./internal/nativeBrand.js", import.meta.resolve("@smthrs/canonical"))
const cheap = await load("../src/baseline/CheapBrands.mjs", import.meta.url)

const source = `[
  new Map(), new Set(), new WeakMap(), new WeakSet(), new Date(0), new Date(NaN), /x/g, new Error("x"),
  new ArrayBuffer(2), new SharedArrayBuffer(2), new Uint8Array(2), new DataView(new ArrayBuffer(2)), Object(1),
  Object("s"), Object(true), Object(1n), Object(Symbol("s")), {}, [], Object.create(null), new (class Point {}), () => 1,
  new Proxy({}, {}), new Proxy(new Map(), {}), new Proxy([], {}), Promise.resolve(), new WeakRef({}),
  (function () { return arguments })(), { get [Symbol.toStringTag]() { return "Map" } }, Map.prototype, Set.prototype,
  Date.prototype, RegExp.prototype, Error.prototype, Number.prototype, String.prototype, Boolean.prototype,
  Symbol.prototype, BigInt.prototype, ArrayBuffer.prototype
]`
const here = () => [...(0, eval)(source) as ReadonlyArray<object>, new URL("https://example.com")]
const slotted = 17

it.each<[string, () => ReadonlyArray<object>]>([
  ["this realm", here],
  ["another realm", () => runInNewContext(source) as ReadonlyArray<object>],
  ["a removed prototype", () =>
    [...here().slice(0, slotted), here().at(-1)!].map((value) => Object.setPrototypeOf(value, null) as object)]
])("answers as the shipped probes do for values of %s", (_, values) => {
  for (const value of values()) {
    expect([cheap.nativeBrand(value), cheap.isNativeUrl(value)])
      .toEqual([shipped.nativeBrand(value), shipped.isNativeUrl(value)])
  }
})
