// Advisory, file-level selection for the two reviewed Vitest project layouts.
// Only cache syntax. Always resolve imports against the current checkout.
import { selectSymbols } from "./symbols.mjs"
import { syntax } from "./syntax.mjs"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join as nativeJoin, relative, resolve, sep } from "node:path"
// Graph keys come from git ls-files and use forward slashes on every host.
import { dirname, join } from "node:path/posix"

export { syntax }
const hash = text => createHash("sha256").update(text).digest("hex")
const source = /\.[cm]?[jt]sx?$/
// JSON and Vite's static asset types never import another file, so the
// modules that name one are its only consumers.
const data = /\.(?:json|apng|bmp|png|jpe?g|jfif|pjpeg|pjp|gif|svg|ico|webp|avif|cur|jxl|mp4|webm|ogg|mp3|wav|flac|aac|opus|mov|m4a|vtt|woff2?|eot|ttf|otf|webmanifest|pdf|txt|wasm)$/
const barrel = /^packages\/effect\/src\/(.*\/)?index\.ts$/
const git = args => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 << 20 })
const paths = args => git(args).split("\0").filter(Boolean)
const read = path => JSON.parse(readFileSync(path, "utf8"))

// One sentence for each reason every test runs. The code is stable so a
// benchmark can add up the time each reason costs.
const fallbacks = {
  "deleted-input": f => f + " was deleted or is not tracked, so the tests that used it cannot be traced",
  "infrastructure-input": f => f + " is shared test infrastructure: configuration, setup, ambient types, mocks or scripts",
  "manifest-input": f => f + " changes package resolution or compiler settings",
  "outside-graph": f => f + " is outside the workspace packages that the import graph covers",
  "untraced-input": f => f + " is not a module, JSON file or static asset in a package source directory, so its consumers cannot be traced",
  "shared-input": (f, root) => f + (f === root ? " runs" : " is loaded by " + root + ", which runs") + " for every test in the reviewed configuration",
  "missing-setup": f => "the reviewed configuration names " + f + ", which is not in this checkout",
  "workspace-pattern": f => f + " uses a pattern the selector cannot read, so package boundaries are unknown"
}

// Vite glob syntax: *, **, ? and {a,b}. A template lists the literal text
// around its expressions, which may span directories at run time.
function matcher(pattern) {
  const escape = text => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
  if (Array.isArray(pattern)) return new RegExp("^" + pattern.map(escape).join(".*") + "$")
  if (/\[|[!+@?*]\(/.test(pattern)) return undefined
  let out = ""
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (pattern.startsWith("**/", i)) { out += "(?:.*/)?"; i += 2 }
    else if (pattern.startsWith("**", i)) { out += ".*"; i++ }
    else if (c === "*") out += "[^/]*"
    else if (c === "?") out += "[^/]"
    else if (c === "{") { out += "(?:"; depth++ }
    else if (c === "}" && depth) { out += ")"; depth-- }
    else if (c === "," && depth) out += "|"
    else out += escape(c)
  }
  return depth ? undefined : new RegExp("^" + out + "$")
}

function cachedSyntax(symbols) {
  const own = name => hash(readFileSync(new URL(name, import.meta.url)))
  const version = own("./workspace.mjs") + own("./syntax.mjs") + (symbols ? own("./symbols.mjs") : "")
  const dir = "node_modules/.cache/smithers"
  const path = nativeJoin(dir, "syntax.json")
  let prev = {}
  if (existsSync(path)) {
    try {
      const cache = read(path)
      if (cache.version === version && hash(cache.data) === cache.digest) prev = JSON.parse(cache.data)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      console.warn("[smithers] Rebuilding damaged syntax cache.")
    }
  }
  const next = Object.create(null)
  let parsed = 0
  return {
    get(file) {
      if (next[file]) return next[file]
      const text = readFileSync(file, "utf8")
      const digest = hash(text)
      if (prev[file]?.digest === digest) return next[file] = prev[file]
      parsed++
      return next[file] = { digest, ...syntax(file, text, symbols) }
    },
    save() {
      if (parsed) {
        mkdirSync(dir, { recursive: true })
        const data = JSON.stringify(next)
        const tmp = path + "." + process.pid
        writeFileSync(tmp, JSON.stringify({ version, digest: hash(data), data }), { flag: "wx" })
        renameSync(tmp, path)
      }
      return parsed
    }
  }
}

// pnpm-workspace.yaml defines the package boundaries. Without one, and for
// the reviewed Effect layout, packages/ holds them.
function manifests(files, legacy) {
  const found = [...files].filter(f => f.endsWith("/package.json"))
  const globs = []
  if (!legacy && files.has("pnpm-workspace.yaml")) {
    let inside = false
    for (const line of readFileSync("pnpm-workspace.yaml", "utf8").split(/\r?\n/)) {
      const item = inside && /^\s+-\s+(['"]?)(.+?)\1\s*(?:#.*)?$/.exec(line)
      if (item) globs.push(item[2].replace(/^\.\//, "").replace(/\/$/, ""))
      else if (/^[^\s#]/.test(line)) inside = /^packages:\s*(?:#.*)?$/.test(line)
    }
  }
  if (!globs.length) return found.filter(f => /^packages\/(?:[^/]+\/){1,2}package\.json$/.test(f))
  const match = sign => globs.filter(g => g.startsWith("!") === sign).map(g => matcher(sign ? g.slice(1) : g))
  const include = match(false)
  const exclude = match(true)
  // An unsupported pattern cannot be allowed to hide a package.
  if ([...include, ...exclude].includes(undefined)) return undefined
  return found.filter(f => include.some(g => g.test(dirname(f))) && !exclude.some(g => g.test(dirname(f))))
}

function resolver(files, root, legacy) {
  const packages = new Map()
  const members = manifests(files, legacy)
  if (!members) return undefined
  for (const file of members) {
    const pkg = read(file)
    if (pkg.name) packages.set(pkg.name, { name: pkg.name, dir: dirname(file), exports: pkg.exports, imports: pkg.imports })
  }
  const dirs = [...packages.values()].sort((a, b) => b.dir.length - a.dir.length)
  function target(from, spec) {
    if (spec.startsWith("/")) return undefined
    if (spec.startsWith("#")) {
      const pkg = [...packages.values()].find(p => from.startsWith(p.dir + "/"))
      const entry = pkg?.imports?.[spec]
      return entry?.default && !/--(?:conditions|require|import|loader|experimental-loader)|(?:^| )-C/.test(process.env.NODE_OPTIONS ?? "") ? join(pkg.dir, entry.default) : undefined
    }
    if (spec.startsWith(".")) return join(dirname(from), spec)
    if (spec.startsWith("~/")) return join(root, "src", spec.slice(2))
    const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/")
    const workspace = packages.get(name)
    if (!workspace) return null
    const key = "." + spec.slice(name.length)
    const entry = workspace.exports?.[key] ?? (key === "." ? undefined : workspace.exports?.["./*"])
    const value = typeof entry === "string" ? entry : entry?.import ?? entry?.default
    if (typeof value !== "string") return undefined
    return join(workspace.dir, value.replace("*", key.slice(2)))
  }
  const lookup = (from, raw) => {
    const file = target(from, raw.replace(/(?!^)[?#].*$/, ""))
    if (file == null) return file
    if (files.has(file)) return file
    const stem = file.replace(/\.[cm]?jsx?$/, "")
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cts", ".json", "/index.ts", "/index.tsx", "/index.js"]) {
      if (files.has(stem + ext)) return stem + ext
    }
    return undefined
  }
  lookup.owner = file => dirs.find(p => file.startsWith(p.dir + "/"))
  return lookup
}

export function affectedFiles(files, tests, changed, root, base, shared = []) {
  const symbols = root === "packages/effect" && Boolean(base)
  const relevant = changed.filter(f => {
    if (/^(\.changeset\/|docs\/|ai-docs\/)|(^|\/)(README|CONTRIBUTING)\.md$/.test(f)) return false
    // Migration prose and performance fixtures live outside both Vitest projects.
    return !symbols || !/^(?:migration\/.*\.(?:md|yaml)$|packages\/effect\/(?:runtimeperf|typetest)\/)/.test(f)
  })
  if (!relevant.length) return { selected: [], code: "unchanged", reason: "No changes to test inputs" }
  const all = (code, file, extra) => ({
    selected: tests, code, reason: "Every test runs because " + fallbacks[code](file, extra?.root) + ".",
    inputs: extra?.inputs ?? [{ file, code }]
  })
  const lookup = resolver(files, root, symbols)
  if (!lookup) return all("workspace-pattern", "pnpm-workspace.yaml")
  // Every test runs unless each input is a module or a traceable data file.
  // A data file must sit below the root of a workspace package, where no
  // tool finds it by name, and outside hidden directories.
  function fallback(f) {
    if (!files.has(f)) return "deleted-input"
    if (/\.d\.ts$|\.config\.|\.setup\.|(^|\/)__mocks__\/|^packages\/shared\/src\/testing\/|^scripts\//.test(f)) return "infrastructure-input"
    if (!/^(packages|apps)\//.test(f) && !(symbols && f.startsWith("examples/"))) return "outside-graph"
    if (source.test(f)) return undefined
    if (/(^|\/)(?:package|[jt]sconfig[^/]*)\.json$/.test(f)) return "manifest-input"
    const owner = !symbols && data.test(f) && lookup.owner(f)
    const inner = owner ? f.slice(owner.dir.length + 1).split("/") : []
    return inner.length > 1 && !inner.some(part => part.startsWith(".")) ? undefined : "untraced-input"
  }
  const wide = relevant.map(file => ({ file, code: fallback(file) })).filter(input => input.code)
  if (wide.length) return all(wide[0].code, wide[0].file, { inputs: wide })
  const missing = shared.find(f => !files.has(f))
  if (missing) return all("missing-setup", missing)
  const cache = cachedSyntax(symbols)
  if (symbols) {
    const existing = new Set(paths(["ls-tree", "-r", "-z", "--name-only", base, "--", root + "/src"]))
    const loadBase = f => {
      if (!existing.has(f)) return
      const text = git(["cat-file", "blob", base + ":" + f])
      const old = syntax(f, text, true)
      if (!old.open) return old.symbols
    }
    return { code: "selected", ...selectSymbols({ tests, relevant, cache, lookup, loadBase, source, root }) }
  }
  const reverse = new Map()
  let todo
  const seen = new Set()
  const always = new Map()
  const edited = new Set(relevant)
  const aliases = new Map()
  const tracked = [...files]
  const expansions = new Map()
  const expand = (from, pattern) => {
    const [head, ...rest] = Array.isArray(pattern) ? pattern : [pattern]
    // Vite reads a leading slash as the project root.
    const start = head.startsWith("/") ? join(root, head) : join(dirname(from), head)
    const full = [start + (head.endsWith("/") && !start.endsWith("/") ? "/" : ""), ...rest]
    const key = JSON.stringify(full)
    if (!expansions.has(key)) {
      const test = matcher(Array.isArray(pattern) ? full : full[0])
      expansions.set(key, test && tracked.filter(f => test.test(f)))
    }
    return expansions.get(key)
  }
  // Keep separate importer lists per requested export. A broad importer of
  // the same barrel must not turn every named import into a wildcard.
  const link = (key, dep, imported) => {
    const tag = imported?.length && barrel.test(dep) ? dep + "#" + imported.join(",") : dep
    if (!reverse.has(tag)) reverse.set(tag, new Set())
    reverse.get(tag).add(key)
    if (edited.has(dep)) aliases.set(dep, (aliases.get(dep) ?? new Set([dep])).add(tag))
    todo.push([dep, imported])
  }
  const unresolved = (key, why) => { if (!always.has(key)) always.set(key, why) }
  function walk(roots, everyTest) {
    todo = roots.map(t => [t])
    for (let i = 0; i < todo.length; i++) {
      const [file, names] = todo[i]
      const named = names?.length && barrel.test(file)
      const key = named ? file + "#" + names.join(",") : file
      if (seen.has(key) || !source.test(file)) continue
      seen.add(key)
      const { edges, open, cause, globs = [], refs = [], hints = [] } = cache.get(file)
      if (open) unresolved(key, cause ?? "reads files the import graph cannot see")
      for (const [spec, imported, exported] of edges) {
        if (named && exported && !names.includes(exported)) continue
        const dep = lookup(file, spec)
        if (dep === null) continue
        if (!dep) unresolved(key, "imports " + spec + ", which does not resolve to a tracked file")
        else link(key, dep, imported)
      }
      // A test module with an untraced read already runs on every change.
      if (!everyTest && always.has(key)) continue
      for (const pattern of globs) {
        const deps = expand(file, pattern)
        if (!deps) unresolved(key, "globs " + pattern + ", which uses unsupported syntax")
        else for (const dep of deps) link(key, dep)
      }
      for (const ref of refs) {
        const path = join(dirname(file), ref).replace(/\/$/, "")
        if (/(^|\/)node_modules\//.test(path)) continue
        const deps = files.has(path) ? [path] : tracked.filter(f => f.startsWith(path + "/"))
        if (!deps.length) unresolved(key, "names " + ref + ", which is not a tracked file or directory")
        else for (const dep of deps) link(key, dep)
      }
      // A helper may open a plain path string from the module, from the
      // project root or from the checkout. Only a data file can match.
      for (const hint of hints) {
        for (const path of new Set([join(dirname(file), hint), join(root, hint), join(hint)])) {
          if (files.has(path) && !source.test(path)) link(key, path)
        }
      }
    }
  }
  // Configuration and setup modules come first: every test consumes what they
  // import, glob or name. Their untraced reads belong to the reviewed
  // configuration and select nothing on their own.
  walk(shared, true)
  walk(tests, false)
  const parsed = cache.save()
  const reach = starts => {
    const out = new Set(starts)
    for (const key of out) for (const user of reverse.get(key) ?? []) out.add(user)
    return out
  }
  const count = users => tests.filter(t => users.has(t)).length
  const inputs = relevant.map(file => {
    const users = reach(aliases.get(file) ?? [file])
    const input = { file, tests: count(users) }
    const loader = shared.find(s => users.has(s))
    if (loader) return { ...input, code: "shared-input", root: loader }
    if (source.test(file)) return input
    const consumers = [...reverse.get(file) ?? []]
    return { ...input, consumers: consumers.slice(0, 5), why: consumers.length
      ? "Named by an import, glob, file URL or path string in " + consumers.length + " module" + (consumers.length > 1 ? "s" : "")
      : "No import, glob, file URL or path string in the tests, their setup or the configuration names this " +
        lookup.owner(file).name + " file. Tests with untraced reads still run" }
  })
  const global = inputs.find(input => input.root)
  if (global) return { ...all("shared-input", global.file, { root: global.root, inputs }), parsed }
  const open = reach(always.keys())
  const impacted = reach([...relevant, ...[...aliases.values()].flatMap(tags => [...tags]), ...open])
  // These modules run on every change: the graph cannot bound what they read.
  const modules = [...always].map(([module, cause]) => ({ module, cause, tests: count(reach([module])) })).filter(entry => entry.tests)
  const widest = inputs.reduce((best, input) => input.tests > (best?.tests ?? 0) ? input : best, undefined)
  return {
    selected: tests.filter(t => impacted.has(t)), parsed, code: "selected", reason: "Imports, changed tests and dynamic reads",
    ...(widest && { widest: { file: widest.file, tests: widest.tests } }), inputs,
    untraced: { tests: count(open), modules: modules.slice(0, 20) }
  }
}

export async function workspace(example, options) {
  const { id, root, tests: prefix, args, bin } = example
  const base = git(["rev-parse", "--verify", "--end-of-options", (options.base ?? "HEAD") + "^{commit}"]).trim()
  const untracked = paths(["ls-files", "--others", "--exclude-standard", "-z"])
  const deleted = new Set(paths(["ls-files", "--deleted", "-z"]))
  const files = new Set([...paths(["ls-files", "-z"]), ...untracked].filter(f => !f.startsWith(".repos/") && !deleted.has(f)))
  const tests = [...files].filter(f => f.startsWith(prefix + "/") && /\.test\.tsx?$/.test(f) &&
    !/(\.browser|\.integration)\.test\.|\/test\/(utils|cluster-integration)\//.test(f)).sort()
  if (!tests.length) throw Error("No tests found for " + example.label)
  const changed = [...new Set([...paths(["diff", "--no-renames", "--name-only", "-z", base, "--"]), ...untracked])]
  // A fresh setup may be the only working-tree edit during a committed
  // comparison. Keep every real manifest change, including a newly added file.
  if (!options.full && changed.includes("package.json") && example.setupOnly && !untracked.includes("package.json")) {
    const prior = spawnSync("git", ["cat-file", "blob", base + ":package.json"], { encoding: "utf8" })
    if (prior.status === 0 && example.setupOnly(prior.stdout)) changed.splice(changed.indexOf("package.json"), 1)
  }
  const plan = options.unreviewed
    ? { selected: tests, code: "unreviewed-config", reason: "Every test runs because " + example.config + " differs from the reviewed configuration." }
    : options.full ? { selected: tests, code: "full", reason: "Full project" }
    : affectedFiles(files, tests, changed, root, base, example.setup ? [example.config, ...example.setup] : [])
  const { selected } = plan
  const summary = { project: id, ...plan, total: tests.length, changed }
  if (options["dry-run"]) return console.log(JSON.stringify(summary))
  // Name the input behind an expensive selection that is not a fallback.
  const wide = plan.code === "selected" && selected.length * 2 > tests.length && plan.widest
  console.log("[smithers] " + selected.length + "/" + tests.length + " files. " + plan.reason +
    (wide ? ". " + wide.file + " alone reaches " + wide.tests + "." : ""))
  if (options.explain) console.log(JSON.stringify(summary))
  if (options.report && existsSync(options.report)) throw Error("Report already exists. Use a fresh output path.")
  if (!selected.length) return
  const cwd = id === "t3code" ? root : "."
  const filter = selected.length === tests.length ? [] : selected.map(f => relative(cwd, f))
  const report = options.report ? ["--reporter=json", "--outputFile=" + resolve(options.report)] : []
  const result = spawnSync(resolve("node_modules/.bin", bin), [...args, ...filter, ...report], {
    cwd, stdio: "inherit", env: { ...process.env, CI: "true" }
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
  if (process.exitCode === 0 && options.report) {
    const ran = new Set(read(options.report).testResults.map(row => relative(".", row.name).split(sep).join("/")))
    for (const file of selected) if (!ran.has(file)) throw Error("Vitest omitted " + file)
  }
}
