// Advisory, file-level selection for the two reviewed Vitest project layouts.
// Only cache syntax. Always resolve imports against the current checkout.
import { declarations, selectSymbols } from "./symbols.mjs"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const require = createRequire(import.meta.url)
const hash = text => createHash("sha256").update(text).digest("hex")
const source = /\.[cm]?[jt]sx?$/
const git = args => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 << 20 })
const paths = args => git(args).split("\0").filter(Boolean)
const read = path => JSON.parse(readFileSync(path, "utf8"))

export function syntax(path, text, symbols = false) {
  const ts = require("typescript")
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false)
  const edges = []
  const dynamic = []
  let open = file.parseDiagnostics.length > 0
  const literal = n => n && ts.isStringLiteralLike(n)
  const fs = new Set()
  const assets = new Set()
  // Trace where a function came from. Domain objects often have their own
  // readFile method (a virtual disk, editor buffer or injected FileSystem).
  for (const n of file.statements) {
    if (!ts.isImportDeclaration(n) || !literal(n.moduleSpecifier)) continue
    const name = n.moduleSpecifier.text
    const clause = n.importClause
    if (name.endsWith("?url") && clause?.name) assets.add(clause.name.text)
    if (!/^(node:)?fs(\/promises)?$/.test(name)) continue
    if (clause?.name) fs.add(clause.name.text)
    const names = clause?.namedBindings
    if (names && ts.isNamespaceImport(names)) fs.add(names.name.text)
    if (names && ts.isNamedImports(names)) {
      for (const e of names.elements) if (/^readFile(Sync)?$/.test((e.propertyName ?? e.name).text)) fs.add(e.name.text)
    }
  }
  function visit(n) {
    if (ts.isImportDeclaration(n) && literal(n.moduleSpecifier)) {
      const clause = n.importClause
      if (clause?.isTypeOnly) return
      if (!clause) dynamic.push(n.moduleSpecifier.text)
      const named = clause?.namedBindings
      const symbols = !clause?.name && named && ts.isNamedImports(named)
        ? named.elements.filter(e => !e.isTypeOnly).map(e => (e.propertyName ?? e.name).text) : undefined
      if (!symbols || symbols.length || !named.elements.length) edges.push([n.moduleSpecifier.text, symbols])
      return
    }
    if (ts.isExportDeclaration(n) && literal(n.moduleSpecifier)) {
      if (n.isTypeOnly) return
      // Only prune direct namespace re-exports from the side-effect-free
      // Effect index modules. Export *, aliases and dynamic imports stay broad.
      const name = n.exportClause && ts.isNamespaceExport(n.exportClause) ? n.exportClause.name.text : undefined
      edges.push([n.moduleSpecifier.text, null, name])
      return
    }
    if (ts.isCallExpression(n)) {
      const op = n.expression.getText(file)
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword || /^(require|require.resolve|vi\.(mock|doMock|importActual))$/.test(op)) {
        let arg = n.arguments[0]
        while (arg && (ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg))) arg = arg.expression
        if (literal(arg)) { edges.push([arg.text]); dynamic.push(arg.text) }
        // Non-code changes, including translation files, invalidate the
        // whole suite. ?url inputs already have an edge above.
        else if (!(arg && (ts.isIdentifier(arg) && assets.has(arg.text) ||
          ts.isTemplateExpression(arg) && arg.templateSpans.at(-1).literal.text.endsWith(".json")))) open = true
      }
      if (op === "import.meta.glob" && !(literal(n.arguments[0]) &&
        /^(?:\.\.\/)+node_modules\/[^.]/.test(n.arguments[0].text) && !n.arguments[0].text.split("node_modules/")[1].includes(".."))) open = true
      if (fs.has(op) || fs.has(op.split(".")[0]) && /\.readFile(Sync)?$/.test(op)) open = true
    }
    ts.forEachChild(n, visit)
  }
  visit(file)
  return symbols ? { edges, open, dynamic, symbols: declarations(ts, file) } : { edges, open }
}

function cachedSyntax(symbols) {
  const version = hash(readFileSync(new URL(import.meta.url))) + (symbols ? hash(readFileSync(new URL("./symbols.mjs", import.meta.url))) : "")
  const dir = "node_modules/.cache/smithers"
  const path = join(dir, "syntax.json")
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

function resolver(files, root) {
  const packages = new Map()
  for (const file of files) {
    if (!/^packages\/(?:[^/]+\/){1,2}package\.json$/.test(file)) continue
    const pkg = read(file)
    if (pkg.name) packages.set(pkg.name, { dir: dirname(file), exports: pkg.exports, imports: pkg.imports })
  }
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
  return (from, raw) => {
    const file = target(from, raw.replace(/(?!^)[?#].*$/, ""))
    if (file == null) return file
    if (files.has(file)) return file
    const stem = file.replace(/\.[cm]?jsx?$/, "")
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cts", ".json", "/index.ts", "/index.tsx", "/index.js"]) {
      if (files.has(stem + ext)) return stem + ext
    }
    return undefined
  }
}

export function affectedFiles(files, tests, changed, root, base) {
  const all = reason => ({ selected: tests, reason })
  const symbols = root === "packages/effect" && Boolean(base)
  const relevant = changed.filter(f => {
    if (/^(\.changeset\/|docs\/|ai-docs\/)|(^|\/)(README|CONTRIBUTING)\.md$/.test(f)) return false
    // Migration prose and performance fixtures live outside both Vitest projects.
    return !symbols || !/^(?:migration\/.*\.(?:md|yaml)$|packages\/effect\/(?:runtimeperf|typetest)\/)/.test(f)
  })
  if (!relevant.length) return { selected: [], reason: "No changes to test inputs" }
  for (const f of relevant) {
    if (!files.has(f) || !source.test(f) || /\.d\.ts$|\.config\.|\.setup\.|^packages\/shared\/src\/testing\/|^scripts\//.test(f))
      return all("Shared, deleted or unknown input " + f)
    if (!/^(packages|apps)\//.test(f) && !(symbols && f.startsWith("examples/")))
      return all("Outside the source graph " + f)
  }
  const cache = cachedSyntax(symbols)
  const lookup = resolver(files, root)
  if (symbols) {
    const existing = new Set(paths(["ls-tree", "-r", "-z", "--name-only", base, "--", root + "/src"]))
    const loadBase = f => {
      if (!existing.has(f)) return
      const text = git(["cat-file", "blob", base + ":" + f])
      const old = syntax(f, text, true)
      if (!old.open) return old.symbols
    }
    return selectSymbols({ tests, relevant, cache, lookup, loadBase, source, root })
  }
  const reverse = new Map()
  const todo = tests.map(t => [t])
  const seen = new Set()
  const impacted = new Set(relevant)
  // Keep separate importer lists per requested export. A broad importer of
  // the same barrel must not turn every named import into a wildcard.
  for (let i = 0; i < todo.length; i++) {
    const [file, names] = todo[i]
    const barrel = names?.length && /^packages\/effect\/src\/(.*\/)?index\.ts$/.test(file)
    const key = barrel ? file + "#" + names.join(",") : file
    if (seen.has(key) || !source.test(file)) continue
    seen.add(key)
    const { edges, open } = cache.get(file)
    if (open) impacted.add(key)
    for (const [spec, imported, exported] of edges) {
      if (barrel && exported && !names.includes(exported)) continue
      const dep = lookup(file, spec)
      if (dep === null) continue
      if (!dep) { impacted.add(key); continue }
      const tag = imported?.length && /^packages\/effect\/src\/(.*\/)?index\.ts$/.test(dep)
        ? dep + "#" + imported.join(",") : dep
      if (!reverse.has(tag)) reverse.set(tag, new Set())
      reverse.get(tag).add(key)
      if (relevant.includes(dep)) impacted.add(tag)
      todo.push([dep, imported])
    }
  }
  const parsed = cache.save()
  for (const f of impacted) for (const user of reverse.get(f) ?? []) impacted.add(user)
  return { selected: tests.filter(t => impacted.has(t)), parsed, reason: "Imports, changed tests and dynamic reads" }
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
  if (id === "effect" && !options.full && changed.includes("package.json") && example.setupOnly &&
    !untracked.includes("package.json") && example.setupOnly(git(["cat-file", "blob", base + ":package.json"]))) {
    changed.splice(changed.indexOf("package.json"), 1)
  }
  const plan = options.full ? { selected: tests, reason: "Full project" } : affectedFiles(files, tests, changed, root, base)
  const { selected } = plan
  const summary = { project: id, ...plan, total: tests.length, changed }
  if (options["dry-run"]) return console.log(JSON.stringify(summary))
  console.log("[smithers] " + selected.length + "/" + tests.length + " files. " + plan.reason)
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
    const ran = new Set(read(options.report).testResults.map(row => relative(".", row.name)))
    for (const file of selected) if (!ran.has(file)) throw Error("Vitest omitted " + file)
  }
}
