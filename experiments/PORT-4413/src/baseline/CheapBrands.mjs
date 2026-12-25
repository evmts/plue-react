/**
 * A stand-in for `@smthrs/canonical`'s `internal/nativeBrand.js` that asks
 * Node which built-in a value is instead of provoking a `TypeError` per slot.
 *
 * Same exports, same answers (`test/CheapBrands.test.ts` compares them), one
 * thrown error a fresh object instead of about fourteen. `URL` keeps its
 * throwing probe because no host offers another. Bun has `node:util` too; a
 * browser would keep the shipped probes.
 *
 * `CheapBrandsHook.mjs` swaps this in for a measurement. It is JavaScript so
 * the hook can hand it to the module loader as it is.
 */
import { types } from "node:util"

export const missedProbes = { count: 0 }

const wrappers = [
  ["Number", types.isNumberObject],
  ["String", types.isStringObject],
  ["Boolean", types.isBooleanObject],
  ["BigInt", types.isBigIntObject],
  ["Symbol", types.isSymbolObject]
]

const containers = [
  ["Map", types.isMap],
  ["Set", types.isSet],
  ["WeakMap", types.isWeakMap],
  ["WeakSet", types.isWeakSet],
  ["ArrayBuffer", types.isArrayBuffer],
  ["SharedArrayBuffer", types.isSharedArrayBuffer],
  ["Date", types.isDate],
  ["RegExp", types.isRegExp]
]

export const nativeBrand = (value) => {
  if (Array.isArray(value)) return undefined
  if (ArrayBuffer.isView(value)) return "ArrayBufferView"
  if (Error.isError === undefined ? value instanceof Error : Error.isError(value)) return "Error"
  for (const [brand, holds] of containers) if (holds(value)) return brand
  if (!types.isBoxedPrimitive(value)) return undefined
  return wrappers.find(([, holds]) => holds(value))?.[0]
}

const href = Object.getOwnPropertyDescriptor(URL.prototype, "href").get
const notUrl = new WeakSet()

export const isNativeUrl = (value) => {
  if (notUrl.has(value)) return false
  try {
    Reflect.apply(href, value, [])
    return true
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause
    missedProbes.count += 1
    notUrl.add(value)
    return false
  }
}

export const slotlessProxy = (target, handler) => {
  const proxy = new Proxy(target, handler)
  notUrl.add(proxy)
  return proxy
}

export const makeNativeBrands = () => ({ nativeBrand, isNativeUrl, slotlessProxy })
