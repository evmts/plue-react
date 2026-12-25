// Runs inside each Vitest worker. Keeps one entry per distinct call of a replayable function, and who made it.
import { createRequire, syncBuiltinESMExports } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { encode, encodeArguments, observe, Opaque, Seen } from "./codec.mjs"

// Past these limits a call is only noted as unrecorded, which later selects the tests around it.
const MAX_NODES = 6_000
const MAX_PER_FUNCTION = 4_000
const MAX_BYTES = 40_000_000

export function createRecorder(closures) {
  const constants = new Map()
  const values = new Map()
  const owner = new Map()
  const bad = new Set()
  const records = []
  const byInput = new Map()
  const counts = new Map()
  const root = { kids: new Set(), opaque: new Set() }
  const hits = new Set()
  const modules = new Set()
  const sharedOf = new Map()
  const blobs = []
  const blobOf = new Map()
  let bytes = 0
  let frame = root
  /** Calls often share a large argument, such as one model scored against many rows. Keep each distinct one once. */
  const blob = (text) => {
    let n = blobOf.get(text)
    if (n === undefined) { n = blobs.push(text) - 1; blobOf.set(text, n); bytes += text.length }
    return n
  }

  function constantEncoding(id, at) {
    const seen = new Seen(2_000)
    seen.prefix = "K" + JSON.stringify(id) + "/"
    const text = encode(constants.get(id)(), seen)
    if (at) for (const [o, n] of seen.at) {
      // Two constants that share an object cannot be rebuilt separately.
      if (owner.has(o) && owner.get(o) !== id) { bad.add(id); bad.add(owner.get(o)) }
      owner.set(o, id)
      at.set(o, n)
    }
    return text
  }
  const frozen = (o) => Object.isFrozen(o) && (Array.isArray(o) || Object.getPrototypeOf(o) === Object.prototype)
  /** Constants must still hold their load-time value, or the call depended on hidden state. */
  function constantsOf(id) {
    let entry = sharedOf.get(id)
    if (!entry) {
      entry = { at: new Map(), ids: closures[id], check: [], ok: true }
      for (const c of entry.ids) {
        if (!constants.has(c)) return
        try {
          const at = new Map()
          const text = constantEncoding(c, at)
          if (values.has(c) && values.get(c) !== text) bad.add(c)
          values.set(c, text)
          for (const [o, n] of at) entry.at.set(o, n)
          if (at.size && ![...at.keys()].every(frozen)) entry.check.push(c)
        } catch (e) {
          if (!(e instanceof Opaque) && !(e instanceof ReferenceError)) throw e
          if (e instanceof ReferenceError) return
          entry.ok = false
        }
      }
      sharedOf.set(id, entry)
    }
    if (!entry.ok || entry.ids.some((c) => bad.has(c))) return
    return entry
  }
  const unchanged = (entry) => entry.check.every((c) => {
    try { return constantEncoding(c) === values.get(c) } catch { return false }
  })
  const settle = (inner, record) => {
    for (const k of inner.kids) record ? records[k].parents.add(record.n) : frame.kids.add(k)
    for (const k of inner.opaque) record ? record.opaque.add(k) : frame.opaque.add(k)
  }

  function call(id, impl, args) {
    const list = Array.from(args)
    let input
    let parts
    let entry
    if ((counts.get(id) ?? 0) < MAX_PER_FUNCTION && bytes < MAX_BYTES) {
      entry = constantsOf(id)
      if (entry && unchanged(entry)) {
        try {
          const seen = new Seen(MAX_NODES)
          seen.shared = entry.at
          parts = encodeArguments(list, seen)
          input = "[:" + parts.join("") + "]"
        } catch (e) { if (!(e instanceof Opaque) && !(e instanceof RangeError)) throw e }
      }
    }
    if (input === undefined) {
      frame.opaque.add(id)
      return Reflect.apply(impl, undefined, list)
    }
    const outer = frame
    const inner = frame = { kids: new Set(), opaque: new Set() }
    let seenCall
    try { seenCall = observe(impl, list, input, entry.at) } finally { frame = outer }
    const k = id + "\n" + parts.map(blob).join()
    let record = byInput.get(k)
    if (seenCall.out === undefined || !unchanged(entry)) {
      settle(inner)
      frame.opaque.add(id)
    } else {
      if (!record) {
        record = { n: records.length, id, in: parts.map(blob), out: blob(seenCall.out), parents: new Set(), opaque: new Set(), root: false }
        records.push(record)
        byInput.set(k, record)
        counts.set(id, (counts.get(id) ?? 0) + 1)
      } else if (blobs[record.out] !== seenCall.out) record.unstable = true
      settle(inner, record)
      frame.kids.add(record.n)
    }
    if (seenCall.ok) return seenCall.value
    throw seenCall.value
  }
  const api = {
    call,
    hit(id, impl, args) { hits.add(id); return Reflect.apply(impl, undefined, args) },
    wrap(id, mode, name, length, impl) {
      const f = (...args) => api[mode](id, impl, args)
      Object.defineProperty(f, "name", { value: name, configurable: true })
      Object.defineProperty(f, "length", { value: length, configurable: true })
      return f
    },
    constant(id, get) { constants.set(id, get) },
    loaded(path) { modules.add(path) },
    snapshot() {
      for (const k of root.kids) records[k].root = true
      return {
        modules: [...modules], hits: [...hits], opaque: [...root.opaque],
        constants: Object.fromEntries([...values].filter(([k]) => !bad.has(k))), bad: [...bad], blobs,
        records: records.map((r) => ({ id: r.id, in: r.in, out: r.out, root: r.root, parents: [...r.parents], opaque: [...r.opaque], unstable: r.unstable }))
      }
    }
  }
  return api
}

/** Reads that no import explains: files opened by path, and child processes that could look inside the checkout. */
export function watchHost(rootDir) {
  const require = createRequire(import.meta.url)
  const reads = new Set()
  const state = { reads, spawned: false }
  const note = (p) => {
    if (typeof p !== "string" && !(p instanceof URL) && !Buffer.isBuffer(p)) return
    const rel = relative(rootDir, resolve(p instanceof URL ? p.pathname : String(p)))
    if (!rel.startsWith("..") && !rel.startsWith("node_modules")) reads.add(rel)
  }
  const patch = (o, names, see) => {
    for (const n of names) {
      const f = o[n]
      if (typeof f === "function") o[n] = Object.assign(function(...a) { see(...a); return Reflect.apply(f, this, a) }, f)
    }
  }
  // A child that starts outside the checkout and is never told where it is cannot find our sources. Any other child
  // could read all of them.
  const child = (...a) => {
    const options = a.find((x) => x && typeof x === "object" && !Array.isArray(x)) ?? {}
    const cwd = resolve(options.cwd instanceof URL ? options.cwd.pathname : options.cwd ?? process.cwd())
    const told = JSON.stringify([a.filter((x) => typeof x !== "function" && x !== options), options.input && String(options.input),
      Object.entries(options.env ?? {}).filter(([k, v]) => process.env[k] !== v)])
    if (!relative(rootDir, cwd).startsWith("..") || told.includes(rootDir)) state.spawned = true
  }
  const fs = require("node:fs")
  patch(fs, ["readFileSync", "readFile", "openSync", "open", "createReadStream", "copyFileSync", "copyFile", "cpSync", "cp", "readdirSync", "readdir"], note)
  patch(fs.promises, ["readFile", "open", "copyFile", "cp", "readdir"], note)
  patch(require("node:child_process"), ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"], child)
  syncBuiltinESMExports()
  return state
}

export function save(dir, file, data) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file.replace(/[^\w.-]+/g, "_") + ".json"), JSON.stringify({ file, ...data }))
}
