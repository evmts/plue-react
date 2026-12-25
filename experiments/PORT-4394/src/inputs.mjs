// The state of files outside the module graph: content, existence or listing.
import { createHash, createHmac, randomBytes } from "node:crypto"
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"

const hash = data => createHash("sha256").update(data).digest("hex").slice(0, 32)
export const key = (root, path) => path.startsWith(root + sep) ? relative(root, path).split(sep).join("/") : path

export function look(path, kind, cache) {
  const id = kind + path
  if (cache?.has(id)) return cache.get(id)
  let value
  try {
    const info = statSync(path)
    if (info.isDirectory()) value = kind.includes("L") ? "listing:" + hash(readdirSync(path, { withFileTypes: true }).map(e => e.name + (e.isDirectory() ? "/" : "")).sort().join("\0")) : "directory"
    else value = kind.includes("C") || kind.includes("L") ? (info.isFile() ? hash(readFileSync(path)) : "special") : "file"
  } catch (error) {
    value = error.code === "ENOENT" || error.code === "ENOTDIR" ? "absent" : "unreadable"
  }
  cache?.set(id, value)
  return value
}

// Which files a pattern names now, relative to the module or to the root.
export function matching(root, module, pattern) {
  const cwd = pattern.startsWith("/") ? root : join(root, module, "..")
  return hash(globSync(pattern.replace(/^!?\/?/, ""), { cwd }).sort().join("\0"))
}

// package.json and tsconfig.json files that decide how the modules in these
// directories are resolved and compiled.
export function manifests(root, paths) {
  const out = new Map()
  const extend = path => {
    if (out.has(path)) return
    out.set(path, "C")
    if (!path.includes("tsconfig") || !existsSync(path)) return
    for (const [, list] of readFileSync(path, "utf8").matchAll(/"extends"\s*:\s*("[^"]+"|\[[^\]]*\])/g))
      for (const [, target] of list.matchAll(/"(\.[^"]+)"/g)) extend(resolve(path, "..", target.endsWith(".json") ? target : target + ".json"))
  }
  const seen = new Set()
  for (const path of paths) for (let dir = join(path, ".."); !seen.has(dir); dir = join(dir, "..")) {
    seen.add(dir)
    if (dir === ".") break
    extend(join(root, dir, "package.json"))
    extend(join(root, dir, "tsconfig.json"))
  }
  return [...out]
}

export function observe(root, list, since) {
  const values = {}
  let moved = false
  for (const [path, kind] of list) {
    values[key(root, path)] = [kind, look(path, kind)]
    // A file written after the run began may not be what the test read.
    if (kind.includes("C") && existsSync(path) && statSync(path).isFile() && statSync(path).ctimeMs >= since) moved = true
  }
  return { values, moved }
}

export const hostKeys = entry => ({ node: process.version, platform: process.platform + "-" + process.arch, vitest: entry,
  locale: [process.env.LC_ALL, process.env.LANG, process.env.TZ].join("|"), options: process.env.NODE_OPTIONS ?? "" })

export function inventory(root, settings) {
  const cwd = join(root, settings.dir)
  return globSync(settings.include, { cwd, exclude: settings.exclude }).map(f => key(root, resolve(cwd, f))).filter(f => !f.split("/").includes("node_modules")).sort()
}

const format = "witness/1"
export function openState(root, dir) {
  const path = join(dir, "state.json")
  const fresh = () => ({ format, salt: randomBytes(16).toString("hex"), modules: {}, tests: {}, calls: {}, global: {}, host: {} })
  let data = fresh()
  let note
  if (existsSync(path)) {
    try {
      const text = readFileSync(path, "utf8")
      const cut = text.indexOf("\n")
      const body = text.slice(cut + 1)
      if (text.slice(0, cut) === format + " " + hash(body)) data = JSON.parse(body)
      else note = "The saved records are damaged or from another version. Every test runs."
    } catch { note = "The saved records are unreadable. Every test runs." }
  }
  return {
    dir, data, note,
    // Values of variables may be secrets. Keep only a keyed digest of each.
    secret: value => value === undefined ? null : createHmac("sha256", data.salt).update(value).digest("hex").slice(0, 16),
    save() {
      const used = new Set(Object.values(data.tests).flatMap(t => [t.self, ...(t.modules ?? []).map(m => m[0])]))
      for (const id of Object.keys(data.modules)) if (!used.has(id)) delete data.modules[id]
      const rows = new Map()
      for (const t of Object.values(data.tests)) for (const [fn, { rows: list }] of Object.entries(t.calls ?? {})) {
        if (!rows.has(fn)) rows.set(fn, new Set())
        for (const r of list) rows.get(fn).add(r)
      }
      for (const [fn, table] of Object.entries(data.calls)) {
        if (!rows.has(fn)) { delete data.calls[fn]; continue }
        for (const r of Object.keys(table)) if (!rows.get(fn).has(r)) delete table[r]
      }
      const body = JSON.stringify(data)
      mkdirSync(dir, { recursive: true })
      const temporary = path + "." + process.pid
      writeFileSync(temporary, format + " " + hash(body) + "\n" + body)
      renameSync(temporary, path)
    }
  }
}
