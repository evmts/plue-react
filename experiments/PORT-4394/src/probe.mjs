// Runs inside each test worker, before anything else loads. It notes which
// pieces of code ran and what they read from the host, and records the calls
// of functions that depend only on their arguments.
import childProcess from "node:child_process"
import { createHash } from "node:crypto"
import dgram from "node:dgram"
import fs from "node:fs"
import module, { syncBuiltinESMExports } from "node:module"
import net from "node:net"
import { basename, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { types } from "node:util"
import worker from "node:worker_threads"
import { makeCodec } from "./codec.mjs"

const root = process.env.WITNESS_ROOT
const out = process.env.WITNESS_OUT
// Test-only: drop one kind of observation so the harness can prove it notices.
const fault = new Set((process.env.WITNESS_FAULT ?? "").split(","))
if (root && out) install()

function install() {
  const raw = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, real: fs.realpathSync.native }
  const inputs = new Map()
  const made = new Set()
  const env = new Set()
  const flags = new Set()
  const sources = new Set()
  let armed = false

  // --- code ---------------------------------------------------------------
  let seen = new Uint8Array(1 << 16)
  let outside = new Uint8Array(1 << 16)
  let depth = 0
  const grow = id => {
    const next = [new Uint8Array(Math.max(id + 1, seen.length * 2)), new Uint8Array(Math.max(id + 1, seen.length * 2))]
    next[0].set(seen)
    next[1].set(outside)
    ;[seen, outside] = next
  }
  const mark = id => { if (id >= seen.length) grow(id); seen[id] = 1 }
  const shared = new WeakSet()
  const ready = new Set()
  const codec = makeCodec(types.isProxy, shared)
  const calls = new Map()
  // Recording must stay cheap next to the test itself: stop at a number of
  // calls, or at an amount of text, for one function and for the worker.
  const limit = { distinct: 400, total: 5000, text: 1 << 20, worker: 1 << 23 }
  let written = 0

  function call(id, base, args, run) {
    if (id >= seen.length) grow(id)
    seen[id] = 1
    if (depth) return run()
    let log = calls.get(id)
    if (!log) calls.set(id, log = { total: 0, text: 0, rows: new Map(), open: undefined })
    const open = why => { log.open ??= why; outside[id] = 1 }
    if (log.open) { outside[id] = 1; return run() }
    if (!ready.has(base)) { open("ran before its module finished loading"); return run() }
    if (++log.total > limit.total || log.rows.size >= limit.distinct || log.text > limit.text || written > limit.worker) { open("made too many calls to record"); return run() }
    const list = Array.from(args)
    const before = codec.encode([list])
    if (before === undefined) {
      outside[id] = 1
      log.text += 4096
      if ((log.opaque = (log.opaque ?? 0) + 1) > 64) open("received or returned something that is not plain data")
      return run()
    }
    depth++
    let after
    try { after = codec.outcome(list, run) } finally { depth-- }
    const size = before.length + (after.text?.length ?? 4096)
    log.text += size
    written += size
    if (after.text === undefined) { outside[id] = 1; log.opaque = (log.opaque ?? 0) + 1 }
    else if ((log.rows.get(before) ?? after.text) !== after.text) open("returned two results for the same arguments")
    else log.rows.set(before, after.text)
    if (after.threw) throw after.result
    return after.result
  }
  const wrappers = new WeakMap()
  Object.defineProperties(globalThis, Object.fromEntries(Object.entries({
    __w: mark,
    __wp: id => { mark(id); if (!depth) outside[id] = 1 },
    __wc: call,
    __wf(id, base, name, fn) {
      const wrapped = (...args) => call(id, base, args, () => fn(...args))
      Object.defineProperty(wrapped, "length", { value: fn.length, configurable: true })
      Object.defineProperty(wrapped, "name", { value: name, configurable: true })
      wrappers.set(wrapped, [fn, id])
      return wrapped
    },
    // Objects that module constants own. A result that hands one out has an
    // identity that a replay cannot compare.
    __wk(base, list) {
      const visit = v => {
        if (v === null || typeof v !== "object" || shared.has(v)) return
        shared.add(v)
        if (v instanceof Map) for (const [k, x] of v) { visit(k); visit(x) }
        if (v instanceof Set) for (const x of v) visit(x)
        for (const key of Reflect.ownKeys(v)) {
          const d = Object.getOwnPropertyDescriptor(v, key)
          if ("value" in d) visit(d.value)
        }
      }
      if (list) for (const v of list()) visit(v)
      ready.add(base)
    }
  }).map(([k, value]) => [k, { value, configurable: true }])))

  // Reading a function's source observes text that no other probe covers.
  const probeText = /__w(?:p\(\d+\)[;,] ?|\(\d+\)[;,] ?|c\((\d+),\d+,arguments,\(\)=>\{)/g
  const toString = Function.prototype.toString
  const patched = { toString() {
    const wrapped = wrappers.get(this)
    if (wrapped) sources.add(wrapped[1])
    const text = toString.call(wrapped ? wrapped[0] : this)
    if (!text.includes("__w")) return text
    for (const [, id] of text.matchAll(/__w[pc]?\((\d+)/g)) sources.add(Number(id))
    const inner = /return __wc\(\d+,\d+,arguments,\(\)=>\{/.test(text) ? text.replace(/\}\)(\s*\})$/, "$1").replace(/return (?=__wc)/g, "") : text
    return inner.replace(probeText, "")
  } }.toString
  Object.defineProperty(Function.prototype, "toString", { value: patched, writable: true, configurable: true })

  // A formatted stack observes the line numbers of every file it passes through.
  const positions = new Set()
  const plain = (error, sites) => String(error) + sites.map(site => "\n    at " + site).join("")
  const observer = format => (error, sites) => {
    if (armed) for (const site of sites) {
      const file = site.getFileName?.()
      const path = file?.startsWith("file:") ? fileURLToPath(file) : file
      if (path?.startsWith(root + sep) && !path.includes(sep + "node_modules" + sep)) positions.add(path.split("?")[0])
    }
    return (format ?? plain)(error, sites)
  }
  // A test may keep the current formatter, install its own and call the kept one.
  const observers = new WeakSet()
  const watched = format => { const f = observer(format); observers.add(f); return f }
  let current = watched(Error.prepareStackTrace)
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, get: () => current, set(fn) { current = observers.has(fn) ? fn : watched(typeof fn === "function" ? fn : undefined) } })

  // --- files --------------------------------------------------------------
  const ignored = /[\\/]node_modules[\\/]|^\/(?:proc|dev|sys)(?:\/|$)/
  const asPath = p => {
    try {
      if (typeof p === "string") return resolve(p)
      if (p instanceof URL) return fileURLToPath(p)
      if (Buffer.isBuffer(p)) return resolve(p.toString())
    } catch { /* not a file path */ }
    return undefined
  }
  const own = path => { for (let p = path; ; p = dirname(p)) { if (made.has(p)) return true; if (p === dirname(p)) return false } }
  // node_modules also holds links to other packages of the workspace.
  const followed = path => {
    try { return raw.real(path) } catch { /* it may be absent */ }
    try { return join(raw.real(dirname(path)), basename(path)) } catch { return path }
  }
  function saw(p, kind) {
    let path = asPath(p)
    if (path === undefined) { if (typeof p !== "number") flags.add("reads a path the recorder cannot name"); return }
    if (path.includes(sep + "node_modules" + sep)) path = followed(path)
    if (ignored.test(path + sep) || path.startsWith(out) || own(path)) return
    if (!armed && !path.startsWith(root + sep)) return
    inputs.set(path, (inputs.get(path) ?? "") + (inputs.get(path)?.includes(kind) ? "" : kind))
  }
  const wrote = p => { const path = asPath(p); if (path !== undefined && !path.startsWith(out)) made.add(path) }
  const reads = { readFile: "C", open: "C", createReadStream: "C", stat: "C", lstat: "C", access: "E", exists: "E", realpath: "E", readlink: "C",
    readdir: "L", opendir: "L", copyFile: "C", cp: "T", watch: "T", watchFile: "T", openAsBlob: "C", glob: "G" }
  const writes = { writeFile: 0, appendFile: 0, mkdir: 0, createWriteStream: 0, copyFile: 1, cp: 1, rename: 1, symlink: 1, link: 1, truncate: 0 }
  // A test that changes a file it did not create leaves a different checkout.
  const writeFlag = f => typeof f === "string" ? /[wa+]/.test(f) : typeof f === "number" && (f & 3) !== 0
  function patch(target, name, base, promise) {
    const original = target[name]
    if (typeof original !== "function") return
    const kind = Object.hasOwn(reads, base) ? reads[base] : undefined
    const at = Object.hasOwn(writes, base) ? writes[base] : undefined
    if (kind === undefined && at === undefined && base !== "mkdtemp") return
    const wrapped = function(...args) {
      if (!fault.has("files")) {
        const opening = base === "open" && writeFlag(args[1])
        if (opening) { if (!fs.existsSync(args[0])) saw(args[0], "E"); wrote(args[0]) }
        else if (kind === "G") flags.add("matches a file pattern at run time")
        else if (kind === "T") flags.add("copies or watches a directory tree")
        else if (kind) saw(args[0], kind)
        if (kind === "L" && args[1]?.recursive) flags.add("lists a directory recursively")
        if (at !== undefined) wrote(args[at])
      }
      const result = Reflect.apply(original, this, args)
      if (base === "mkdtemp") {
        if (typeof result === "string") wrote(result)
        else if (promise) return result.then(p => { wrote(p); return p })
      }
      return result
    }
    if (base === "mkdtemp" && !promise && !name.endsWith("Sync")) {
      target[name] = (prefix, ...rest) => {
        const done = rest.pop()
        return original(prefix, ...rest, (error, p) => { if (p) wrote(p); done(error, p) })
      }
      return
    }
    for (const key of Reflect.ownKeys(original)) if (!Reflect.has(wrapped, key) || key === "native") Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(original, key))
    Object.defineProperty(wrapped, "name", { value: name, configurable: true })
    target[name] = wrapped
  }
  for (const base of [...new Set([...Object.keys(reads), ...Object.keys(writes), "mkdtemp"])]) {
    patch(fs, base + "Sync", base, false)
    patch(fs, base, base, false)
    patch(fs.promises, base, base, true)
  }
  // The database engine opens its files without node:fs.
  const builtin = process.getBuiltinModule
  let sqlite
  const database = () => {
    if (sqlite) return
    sqlite = builtin("node:sqlite")
    sqlite.DatabaseSync = new Proxy(sqlite.DatabaseSync, { construct(fn, args, self) {
      const path = typeof args[0] === "string" && args[0].startsWith("file:") ? fileURLToPath(args[0].split("?")[0]) : args[0]
      if (path !== ":memory:" && path !== "" && !fault.has("files")) {
        saw(path, "C")
        if (!fs.existsSync(path)) wrote(path)
      }
      return Reflect.construct(fn, args, self)
    } })
    syncBuiltinESMExports()
  }
  process.getBuiltinModule = id => { if (/^(?:node:)?sqlite$/.test(id)) database(); return builtin(id) }
  // Modules that Node loads without Vite: a config, a script, a JSON file.
  module.registerHooks({
    load(url, context, next) {
      if (url === "node:sqlite") database()
      if (url.startsWith("file:") && !fault.has("files")) {
        const path = fileURLToPath(url)
        if (path.startsWith(root + sep) && !ignored.test(path)) inputs.set(path, "C")
      }
      return next(url, context)
    }
  })

  // --- other processes, threads and hosts ----------------------------------
  const start = (target, names, why) => {
    for (const name of names) {
      const original = target[name]
      if (typeof original !== "function") continue
      target[name] = new Proxy(original, {
        apply: (fn, self, args) => { if (armed && !fault.has("process")) flags.add(why); return Reflect.apply(fn, self, args) },
        construct: (fn, args, self) => { if (armed && !fault.has("process")) flags.add(why); return Reflect.construct(fn, args, self) }
      })
    }
  }
  start(childProcess, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"], "starts another process")
  start(worker, ["Worker"], "starts a thread")
  start(dgram, ["createSocket"], "opens a connection")
  start(net.Socket.prototype, ["connect"], "opens a connection")
  start(process, ["dlopen", "binding", "chdir"], "uses a host interface the recorder cannot follow")
  syncBuiltinESMExports()

  // --- environment ----------------------------------------------------------
  const real = process.env
  // Vitest copies the environment for its own use; only the test's copy counts.
  const internal = () => {
    const was = armed
    armed = false
    const caller = (new Error().stack ?? "").split("\n").slice(1).find(l => !/<anonymous>|probe\.mjs/.test(l)) ?? ""
    armed = was
    return /[\\/]node_modules[\\/](?:vitest|vite|@vitest[\\/][\w-]+)[\\/]/.test(caller)
  }
  const mine = new Set()
  const note = key => { if (armed && typeof key === "string" && !mine.has(key) && !fault.has("env")) env.add(key) }
  process.env = new Proxy(real, {
    get(target, key) { note(key); return Reflect.get(target, key) },
    has(target, key) { note(key); return Reflect.has(target, key) },
    set(target, key, value) { if (armed && !env.has(key)) mine.add(key); target[key] = value; return true },
    getOwnPropertyDescriptor(target, key) { note(key); return Reflect.getOwnPropertyDescriptor(target, key) },
    ownKeys(target) { if (armed && !internal() && !fault.has("env")) flags.add("copies the whole environment"); return Reflect.ownKeys(target) }
  })

  const ids = table => { const list = []; for (let i = 0; i < table.length; i++) if (table[i]) list.push(i); return list }
  globalThis.__witness = {
    arm() { armed = true },
    flush(test) {
      const record = { run: process.env.WITNESS_RUN, test, seen: ids(seen), outside: ids(outside), sources: [...sources], positions: [...positions], flags: [...flags], inputs: [...inputs], env: [...env],
        calls: [...calls].map(([id, log]) => [id, [...log.rows], log.open ?? (log.opaque ? "received or returned something that is not plain data" : null)]) }
      const path = resolve(out, createHash("sha256").update(test).digest("hex").slice(0, 24) + ".json")
      raw.writeFileSync(path + ".tmp", JSON.stringify(record))
      raw.renameSync(path + ".tmp", path)
    }
  }
}
