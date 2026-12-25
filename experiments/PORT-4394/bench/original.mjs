// The shipped selector, imported from the repository and called without git:
// the list of files, the tests and the changed paths are its inputs.
//   imports       affectedFiles, as the T3 Code project gets it
//   declarations  selectSymbols, today used for Effect only, here opened to any
//                 workspace
//   both          declarations, plus the tests that affectedFiles runs on every
//                 change because it cannot trace what they read. This is the
//                 safest extension of the current design.
import { globSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path/posix"
import { pathToFileURL } from "node:url"

const base = process.env.SMITHERS_BASE
if (!base) throw Error("Set SMITHERS_BASE to a checkout of smithersai/smithers with its dependencies installed.")
const from = name => import(pathToFileURL(join(base, "packages/smithers/bin/affected", name)).href)
const { affectedFiles, syntax } = await from("workspace.mjs")
const { selectSymbols } = await from("symbols.mjs")
const source = /\.[cm]?[jt]sx?$/

// Both functions read paths relative to the working directory.
function within(root, run) {
  const cwd = process.cwd()
  process.chdir(root)
  try { return run() } finally { process.chdir(cwd) }
}
export function listing(root) {
  return globSync("**/*", { cwd: root, exclude: e => e.name === "node_modules" || e.name === ".witness", withFileTypes: true })
    .filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(root.length + 1)).filter(f => !f.split("/").includes("node_modules")).sort()
}

export function imports({ root, files, tests, changed, project, shared }) {
  return within(root, () => affectedFiles(new Set(files), tests, changed, project, undefined, shared))
}

export function both(options) {
  const { selected } = declarations(options)
  if (selected.length === options.tests.length) return { selected }
  // Whatever two unrelated test edits both select runs on every change.
  const [a, b] = [options.tests[0], options.tests.at(-1)].map(t => new Set(imports({ ...options, changed: [t] }).selected))
  return { selected: options.tests.filter(t => selected.includes(t) || a.has(t) && b.has(t)) }
}

export function declarations({ root, files, tests, changed, project, shared, before, memo = new Map() }) {
  const known = new Set(files)
  if (changed.some(f => !known.has(f) || !source.test(f))) return { selected: tests, reason: "not a module" }
  // Changes that select everything today still do.
  const today = imports({ root, files, tests, changed, project, shared })
  if (today.code !== "selected") return today
  return within(root, () => {
    const packages = new Map(files.filter(f => /^(?:packages|apps)\/.*\/package\.json$/.test(f)).map(f => [JSON.parse(readFileSync(f, "utf8")).name, dirname(f)]))
    const manifest = new Map()
    const lookup = (file, raw) => {
      const spec = raw.replace(/(?!^)[?#].*$/, "")
      let target
      if (spec.startsWith(".")) target = join(dirname(file), spec)
      else {
        const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/")
        const dir = packages.get(name)
        if (!dir) return null
        if (!manifest.has(dir)) manifest.set(dir, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports ?? {})
        const key = "." + spec.slice(name.length)
        const entry = manifest.get(dir)[key] ?? manifest.get(dir)["./*"]
        const value = typeof entry === "string" ? entry : entry?.import ?? entry?.default
        if (typeof value !== "string") return undefined
        target = join(dir, value.replace("*", key.slice(2)))
      }
      for (const path of [target, ...[".ts", ".tsx", ".js", ".mjs", ".json", "/index.ts"].map(e => target.replace(/\.[cm]?jsx?$/, "") + e)]) if (known.has(path)) return path
      return undefined
    }
    const facts = (file, text) => {
      const key = file + "\0" + text
      if (!memo.has(key)) memo.set(key, syntax(file, text, true))
      return memo.get(key)
    }
    const cache = { get: file => facts(file, readFileSync(file, "utf8")), save: () => 0 }
    const loadBase = file => {
      const text = before(file)
      const old = text === undefined ? undefined : facts(file, text)
      if (old && !old.open) return old.symbols
    }
    return selectSymbols({ tests, relevant: changed, cache, lookup, loadBase, source, root: project })
  })
}
