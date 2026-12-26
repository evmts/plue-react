// Canonical, replayable encoding of plain JavaScript data.
//
// Two values share an encoding only when a program without identity tricks cannot tell them apart: key order, holes,
// -0, frozen flags and aliasing are all kept. Everything else (functions, class instances, accessors, symbols,
// proxies) throws Opaque, and an opaque call is never used as evidence.
import { types } from "node:util"

export class Opaque extends Error {}

const typed = new Map([
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array,
  Float64Array, BigInt64Array, BigUint64Array
].map((C) => [C.prototype, C]))
const typedByName = new Map([...typed.values()].map((C) => [C.name, C]))
const errors = new Map([Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError]
  .map((C) => [C.prototype, C.name]))

const flag = (o) => Object.isFrozen(o) ? "z" : Object.isSealed(o) ? "s" : Object.isExtensible(o) ? "" : "x"
const num = (n) => "#" + (Object.is(n, -0) ? "-0" : String(n)) + ";"

/** Objects already numbered by an earlier traversal, so a result can point into its arguments or a module constant. */
export class Seen {
  constructor(limit = 20_000) {
    this.at = new Map()
    this.next = 0
    this.nodes = 0
    this.limit = limit
    this.prefix = ""
    this.shared = undefined
  }
  ref(o) {
    return this.at.get(o) ?? this.shared?.get(o)
  }
}

export function encode(value, seen = new Seen()) {
  switch (typeof value) {
    case "string": return JSON.stringify(value)
    case "number": return num(value)
    case "boolean": return value ? "t" : "f"
    case "undefined": return "u"
    case "bigint": return "i" + value + ";"
    case "object": break
    default: throw new Opaque(typeof value)
  }
  if (value === null) return "n"
  const known = seen.ref(value)
  if (known !== undefined) return "^" + known + ";"
  if (++seen.nodes > seen.limit) throw new Opaque("too large")
  if (types.isProxy(value)) throw new Opaque("proxy")
  seen.at.set(value, seen.prefix + seen.next++)
  const proto = Object.getPrototypeOf(value)
  if (proto === Array.prototype && Array.isArray(value)) {
    const n = value.length
    seen.nodes += n >> 3
    if (seen.nodes > seen.limit) throw new Opaque("too large")
    let out = "[" + flag(value) + ":"
    let own = 0
    for (let i = 0; i < n; i++) {
      if (Object.hasOwn(value, i)) {
        own++
        out += encode(value[i], seen)
      } else out += "h"
    }
    // Object.keys excludes hidden extras such as the raw strings of a template literal.
    if (Object.getOwnPropertyNames(value).length !== own + 1 || Object.getOwnPropertySymbols(value).length) {
      throw new Opaque("array with properties")
    }
    return out + "]"
  }
  if (proto === Object.prototype || proto === null) return (proto === null ? "N" : "") + props(value, seen)
  const plain = () => {
    if (Object.getOwnPropertyNames(value).length || Object.getOwnPropertySymbols(value).length) {
      throw new Opaque("exotic with properties")
    }
  }
  if (proto === Map.prototype) {
    plain()
    let out = "M" + flag(value) + ":"
    for (const [k, v] of value) out += encode(k, seen) + encode(v, seen)
    return out + ")"
  }
  if (proto === Set.prototype) {
    plain()
    let out = "S" + flag(value) + ":"
    for (const v of value) out += encode(v, seen)
    return out + ")"
  }
  if (proto === RegExp.prototype && Object.getOwnPropertyNames(value).length === 1) {
    return "R" + JSON.stringify(value.source) + JSON.stringify(value.flags) + num(value.lastIndex)
  }
  if (proto === Date.prototype) {
    plain()
    return "D" + num(value.getTime())
  }
  const T = typed.get(proto)
  if (T && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) {
    seen.nodes += value.length >> 3
    if (seen.nodes > seen.limit) throw new Opaque("too large")
    let out = "T" + T.name + ":"
    for (const x of value) out += encode(x)
    return out + "]"
  }
  throw new Opaque("instance of " + (value.constructor?.name ?? "unknown"))
}

function props(value, seen, skip) {
  if (Object.getOwnPropertySymbols(value).length) throw new Opaque("symbol key")
  const f = flag(value)
  let out = "{" + f + ":"
  for (const key of Object.getOwnPropertyNames(value)) {
    if (skip?.has(key)) continue
    const d = Object.getOwnPropertyDescriptor(value, key)
    if (!("value" in d) || !d.enumerable || (!d.writable && f !== "z") || (!d.configurable && f !== "z" && f !== "s")) {
      throw new Opaque("accessor or hidden property")
    }
    out += JSON.stringify(key) + encode(d.value, seen)
  }
  return out + "}"
}

/** Piecewise form of encode(list): "[:" + pieces + "]" is the same text. */
export function encodeArguments(list, seen) {
  seen.at.set(list, seen.next++)
  return list.map((v) => encode(v, seen))
}

const errorOwn = new Set(["message", "stack"])
/** The stack is left out on purpose: line numbers move with every edit. */
export function encodeThrown(error, seen) {
  if (typeof error !== "object" || error === null) return "v" + encode(error, seen)
  const name = errors.get(Object.getPrototypeOf(error))
  if (!name) return "v" + encode(error, seen)
  // A stack overflow depends on the depth of the caller, so it proves nothing about the callee.
  if (name === "RangeError" && /call stack/i.test(error.message)) throw new Opaque("stack overflow")
  return "e" + name + JSON.stringify(String(error.message)) + props(error, seen, errorOwn)
}

/** `shared` finds an object that belongs to a module constant, for arguments that were that very object. */
export function decode(text, shared) {
  let i = 0
  const table = []
  const until = (c) => {
    const j = text.indexOf(c, i)
    const s = text.slice(i, j)
    i = j + 1
    return s
  }
  const string = () => {
    let j = i + 1
    while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1
    const s = JSON.parse(text.slice(i, j + 1))
    i = j + 1
    return s
  }
  const seal = (o, f) => {
    if (f === "z") Object.freeze(o)
    else if (f === "s") Object.seal(o)
    else if (f === "x") Object.preventExtensions(o)
    return o
  }
  const read = () => {
    const c = text[i]
    if (c === '"') return string()
    i++
    switch (c) {
      case "#": return Number(until(";"))
      case "t": return true
      case "f": return false
      case "u": return undefined
      case "n": return null
      case "i": return BigInt(until(";"))
      case "^": {
        if (text[i] !== "K") return table[Number(until(";"))]
        // K"path#name"/7; and the quoted part may hold a semicolon.
        const start = i++
        string()
        until(";")
        return shared.get(text.slice(start, i - 1))
      }
      case "[": {
        const out = []
        table.push(out)
        const f = until(":")
        for (; text[i] !== "]";) {
          if (text[i] === "h") { i++; out.length++ } else out.push(read())
        }
        i++
        return seal(out, f)
      }
      case "N":
      case "{": {
        const out = c === "N" ? Object.create(null) : {}
        if (c === "N") i++
        table.push(out)
        const f = until(":")
        while (text[i] !== "}") {
          const key = string()
          const value = read()
          if (key === "__proto__") Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true })
          else out[key] = value
        }
        i++
        return seal(out, f)
      }
      case "M": {
        const out = new Map()
        table.push(out)
        const f = until(":")
        while (text[i] !== ")") { const k = read(); out.set(k, read()) }
        i++
        return seal(out, f)
      }
      case "S": {
        const out = new Set()
        table.push(out)
        const f = until(":")
        while (text[i] !== ")") out.add(read())
        i++
        return seal(out, f)
      }
      case "R": {
        const source = string()
        const out = new RegExp(source, string())
        table.push(out)
        i++
        out.lastIndex = Number(until(";"))
        return out
      }
      case "D": {
        i++
        const out = new Date(Number(until(";")))
        table.push(out)
        return out
      }
      case "T": {
        const C = typedByName.get(until(":"))
        const out = []
        const at = table.push(out) - 1
        while (text[i] !== "]") out.push(read())
        i++
        return table[at] = C.from(out)
      }
    }
    throw new Error("Bad encoding at " + (i - 1) + ": " + text.slice(i - 1, i + 20))
  }
  return read()
}

/**
 * Run one call and describe everything a pure function can show its caller: the returned or thrown value, which
 * parts of it alias an argument or a constant, and what the arguments look like afterwards.
 */
export function observe(fn, args, before, shared) {
  let ok = true
  let value
  try { value = Reflect.apply(fn, undefined, args) } catch (e) { ok = false; value = e }
  let out
  try {
    const seen = new Seen()
    seen.shared = shared
    const after = encode(args, seen)
    seen.nodes = 0
    out = (ok ? "r" + encode(value, seen) : encodeThrown(value, seen)) + (after === before ? "" : "!" + after)
  } catch (e) {
    if (!(e instanceof Opaque) && !(e instanceof RangeError)) throw e
  }
  return { ok, value, out }
}
