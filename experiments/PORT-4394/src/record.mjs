// Run test files under Vitest with the probes in place, then turn what each
// one executed and read into a record that a later check can verify.
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { digest } from "./regions.mjs"
import { instrument } from "./instrument.mjs"
import { hostKeys, inventory, manifests, matching, observe } from "./inputs.mjs"
import { code, extensions, purity } from "./workspace.mjs"

const here = name => fileURLToPath(new URL(name, import.meta.url))
const mocks = /\b(?:vi|vitest|jest)\s*\.\s*(?:mock|doMock|hoisted|spyOn|stubGlobal|importActual|importMock|setSystemTime)\b|@vitest-environment/
// A test that measures time can fail although every result is the same.
const clocks = /\b(?:performance|hrtime|Date\s*\.\s*now)\b/

// Vitest hands compiled modules to its workers through files of its own.
const compiled = /[\\/][\w-]{21}[\\/]\w+[\\/][\da-f]{40}$/

export async function record({ root, state, files, config, vitest: vitestEntry, analyze, reporter = false, instrumented = true, calls = state.data.vitest?.calls ?? false }) {
  const started = Date.now()
  // One directory, overwritten by each run. The run's name marks its own files.
  const run = randomUUID()
  const out = join(state.dir, "traces")
  mkdirSync(out, { recursive: true })
  const { createVitest } = await import(pathToFileURL(vitestEntry).href)
  const setup = here("./setup.mjs")
  const inside = path => path === root || path.startsWith(root + sep)
  const local = id => {
    const path = id.split("?")[0]
    if (!isAbsolute(path) || !inside(path) || path.split(sep).includes("node_modules")) return undefined
    return relative(root, path).split(sep).join("/")
  }

  // What this run transformed. Identifiers are dense and belong to one run.
  const modules = new Map()
  const bases = []
  let next = 0
  const pending = new Map()
  async function load(context, path) {
    if (!pending.has(path)) {
      pending.set(path, (async () => {
        const text = readFileSync(join(root, path), "utf8")
        const analysis = code.test(path) && !path.endsWith(".d.ts") ? analyze(path, text) : { opaque: "is not JavaScript or TypeScript" }
        const edges = {}
        if (!analysis.opaque) for (const spec of analysis.specs) {
          const found = await context.resolve(spec, join(root, path))
          edges[spec] = found ? local(found.id) ?? null : undefined
        }
        const module = { path, text, hash: digest(text), analysis, edges, base: next, wrapped: false }
        next += 1 + (analysis.regions?.length ?? 0)
        bases.push(module)
        modules.set(path, module)
        return module
      })())
    }
    return pending.get(path)
  }
  async function graph(context, path) {
    const todo = [path]
    const seen = new Set()
    for (const p of todo) {
      if (seen.has(p) || !code.test(p)) continue
      seen.add(p)
      const m = await load(context, p)
      for (const target of Object.values(m.edges)) if (target) todo.push(target)
    }
  }
  const tests = new Set()
  const probes = {
    name: "witness:probes",
    enforce: "pre",
    async resolveId(source, importer) {
      if (source === "vitest" && importer?.split("?")[0] === setup) return { id: join(dirname(vitestEntry), "index.js"), external: true }
    },
    async transform(text, id) {
      const path = local(id)
      if (path === undefined || !code.test(path) || !instrumented) return
      await graph(this, path)
      const m = modules.get(path)
      // Another plugin may already have rewritten this module. Its regions
      // then do not describe the code that runs, so watch it as a whole.
      if (m.analysis.opaque || m.text !== text || id.includes("?")) { m.whole = true; return }
      if (tests.has(path)) return
      const pure = purity(p => modules.get(p))
      const names = !calls ? new Set() : new Set(Object.keys(m.analysis.decls).filter(n => m.analysis.decls[n].pure?.fn && pure(path, n)))
      return { code: instrument(text, m.analysis, m.base, names), map: null }
    }
  }
  const whole = {
    name: "witness:whole",
    enforce: "post",
    async transform(text, id) {
      const path = local(id)
      if (path === undefined || !instrumented) return
      const m = modules.get(path) ?? await load(this, path)
      if (tests.has(path) || !m.whole && !m.analysis.opaque) return
      return { code: "globalThis.__w(" + m.base + ");" + text, map: null }
    }
  }

  // The global setup runs in this process, not in a worker. All tests depend
  // on every module it loads.
  const early = new Set()
  const inMain = { __w: id => early.add(id), __wp: id => early.add(id), __wc: (id, _base, _args, run) => { early.add(id); return run() }, __wf: (id, _base, _name, fn) => { early.add(id); return fn }, __wk() {} }
  if (instrumented) Object.assign(globalThis, inMain)

  const execArgv = instrumented ? ["--import", pathToFileURL(here("./probe.mjs")).href] : []
  const ctx = await createVitest("test", {
    root, config, watch: false, passWithNoTests: true, reporters: reporter ? ["default"] : [{}], coverage: { enabled: false },
    env: instrumented ? { WITNESS_ROOT: root, WITNESS_OUT: out, WITNESS_RUN: run, ...(process.env.WITNESS_FAULT && { WITNESS_FAULT: process.env.WITNESS_FAULT }) } : {}
  }, {
    plugins: [probes, whole, { name: "witness:setup", enforce: "post", config(user) {
      if (!instrumented) return
      const t = user.test ??= {}
      t.setupFiles = [setup, ...[t.setupFiles ?? []].flat()]
      t.execArgv = [...execArgv, ...(t.execArgv ?? [])]
    } }]
  })
  let results
  let settings
  // Tests see the project root as their working directory, whoever calls.
  const cwd = process.cwd()
  const code0 = process.exitCode
  process.chdir(root)
  try {
    const specs = await ctx.globTestSpecifications()
    for (const s of specs) tests.add(relative(root, s.moduleId).split(sep).join("/"))
    const wanted = files ? new Set(files) : tests
    const c = ctx.config
    settings = {
      // Records assume one fresh worker per test file and hooks that unwind.
      unsupported: c.isolate === false ? "Vitest shares one worker between test files" : !["forks", "threads"].includes(c.pool) ? "the " + c.pool + " pool is not supported"
        : c.sequence.hooks !== "stack" ? "hooks do not run as a stack"
        : ctx.projects.length > 1 ? "the configuration has several projects" : undefined,
      include: c.include, exclude: c.exclude, dir: c.dir ? relative(root, c.dir) : "", setup: c.setupFiles.filter(f => f !== setup).map(f => local(f)).filter(Boolean),
      config: [...new Set([config, ctx.vite.config.configFile, ...ctx.vite.config.configFileDependencies ?? [], ...[c.globalSetup ?? []].flat()])].filter(Boolean)
        .flatMap(f => reach(resolve(root, f), analyze)).filter(f => existsSync(f) && !f.includes(sep + "node_modules" + sep))
    }
    if (inventory(root, settings).join() !== [...tests].sort().join()) settings.unsupported ??= "the list of test files could not be reproduced"
    await ctx.runTestSpecifications(specs.filter(s => wanted.has(relative(root, s.moduleId).split(sep).join("/"))), !files)
    results = ctx.state.getFiles()
    if (process.env.WITNESS_DEBUG) for (const e of ctx.state.getUnhandledErrors()) console.error(e, e.cause)
    if (ctx.state.getUnhandledErrors().length) settings.unhandled = String(ctx.state.getUnhandledErrors()[0]?.message ?? "unhandled error")
  } finally {
    await ctx.close()
    process.chdir(cwd)
    process.exitCode = code0
    for (const name of Object.keys(inMain)) delete globalThis[name]
  }

  const owner = id => {
    let lo = 0
    let hi = bases.length - 1
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bases[mid].base <= id) lo = mid; else hi = mid - 1 }
    return [bases[lo], id - bases[lo].base]
  }
  const grouped = list => { const by = new Map(); for (const id of list) { const [m, i] = owner(id); if (!by.has(m)) by.set(m, []); by.get(m).push(i) } return by }

  // Merge into the state. A module's facts are stored by content, because two
  // records may have seen different versions of it.
  const s = state.data
  settings.config = [...new Set([...settings.config, ...[...grouped([...early]).keys()].map(m => join(root, m.path))])]
  s.vitest = { settings, entry: vitestEntry, calls }
  s.global = observe(root, globals(root, settings), started).values
  s.host = hostKeys(vitestEntry)
  const version = m => {
    const key = m.path + "@" + m.hash
    s.modules[key] ??= { path: m.path, hash: m.hash, analysis: m.analysis, edges: m.edges, whole: Boolean(m.whole), siblings: siblings(root, m),
      globs: (m.analysis.globs ?? []).map(g => [g ?? null, g === undefined ? null : matching(root, m.path, g)]) }
    return key
  }
  const traces = new Map()
  for (const name of readdirSync(out)) {
    if (!name.endsWith(".json")) continue
    const t = JSON.parse(readFileSync(join(out, name), "utf8"))
    if (t.run === run) traces.set(relative(root, t.test).split(sep).join("/"), t)
  }
  const summary = []
  for (const f of results) {
    const path = relative(root, f.filepath).split(sep).join("/")
    const ok = f.result?.state === "pass" || f.mode === "skip"
    const ms = f.result?.duration ?? 0
    const t = traces.get(path)
    summary.push({ path, ok, ms, error: ok ? undefined : firstError(f) })
    const entry = s.tests[path] = { ok, ms: Math.round(ms + (f.collectDuration ?? 0) + (f.setupDuration ?? 0)) }
    if (!instrumented) { delete s.tests[path]; continue }
    if (!ok) { entry.unproven = "failed when it last ran"; continue }
    if (settings.unsupported) { entry.unproven = settings.unsupported; continue }
    if (settings.unhandled) { entry.unproven = "an unhandled error ended the run"; continue }
    if (!t) { entry.unproven = "left no record"; continue }
    const testModule = modules.get(path) ?? { path, text: readFileSync(f.filepath, "utf8") }
    testModule.hash ??= digest(testModule.text)
    const seen = grouped(t.seen)
    const outside = grouped(t.outside)
    const sources = grouped(t.sources)
    entry.flags = t.flags
    entry.mocks = [testModule, ...[...seen.keys()].filter(m => settings.setup.includes(m.path))].some(m => mocks.test(m.text))
    entry.timed = clocks.test(testModule.text)
    entry.self = testModule.analysis ? version(testModule) : null
    if (!entry.self) { entry.unproven = "is loaded in a way the recorder cannot see"; continue }
    entry.modules = [...seen].map(([m, list]) => [version(m), list.filter(i => i > 0), outside.get(m) ?? []])
    entry.sources = [...sources.keys()].map(m => m.path)
    entry.positions = t.positions.map(p => relative(root, p).split(sep).join("/"))
    const inputs = observe(root, [...manifests(root, [path, ...[...seen.keys()].map(m => m.path)]), ...t.inputs.filter(([p]) => !compiled.test(p))], started)
    entry.inputs = inputs.values
    if (inputs.moved || [...seen.keys(), testModule].some(m => contents(join(root, m.path)) !== m.hash)) { entry.unproven = "an input changed while it ran"; continue }
    entry.env = Object.fromEntries(t.env.filter(k => !/^(?:VITEST|WITNESS_|TEST$|NODE_ENV$|DEV$|PROD$|MODE$|SSR$|BASE_URL$)/.test(k)).map(k => [k, state.secret(process.env[k])]))
    // Without this table every change to code that ran is a reason to run.
    if (calls) entry.calls = {}
    for (const [id, rows, open] of t.calls) {
      const [m, i] = owner(id)
      const region = m.analysis.regions[i - 1]
      const key = version(m) + "#" + region.owner
      const table = s.calls[key] ??= {}
      const refs = rows.map(([input, output]) => {
        const row = digest(input + "\0" + output)
        table[row] ??= [input, output]
        return row
      })
      entry.calls[key] = { rows: refs, open }
    }
  }
  state.save()
  return { results: summary, wall: Date.now() - started, settings }
}

// A module that a test wrote, loaded and removed is gone by now.
function contents(path) {
  try { return digest(readFileSync(path, "utf8")) } catch { return undefined }
}

function firstError(f) {
  const visit = t => t.result?.errors?.[0]?.message ?? t.tasks?.map(visit).find(Boolean)
  return visit(f)
}

// A setup or configuration file and what it imports by relative path.
function reach(file, analyze) {
  const out = new Set([file])
  for (const f of out) {
    if (!code.test(f) || !existsSync(f)) continue
    for (const spec of analyze(f, readFileSync(f, "utf8")).specs ?? []) {
      if (!/^\.\.?\//.test(spec)) continue
      const target = join(dirname(f), spec)
      const found = [target, target.replace(/\.([cm]?)js(x?)$/, ".$1ts$2"), ...extensions.map(e => target + e), ...extensions.map(e => join(target, "index" + e))].find(p => existsSync(p) && statSync(p).isFile())
      if (found) out.add(found)
    }
  }
  return [...out]
}

// Files that would win over the current target of an import without an extension.
function siblings(root, m) {
  const out = {}
  for (const [spec, target] of Object.entries(m.edges)) {
    if (!/^\.\.?\//.test(spec) || !target) continue
    const stem = join(dirname(m.path), spec).split(sep).join("/")
    if (stem === target) continue
    for (const path of [stem, ...extensions.map(e => stem + e), ...extensions.map(e => stem + "/index" + e)]) if (path !== target) out[path] = existsSync(join(root, path)) && statSync(join(root, path)).isFile()
  }
  return out
}

// Files every test depends on: the runner's configuration and the lockfile.
function globals(root, settings) {
  const names = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json", "yarn.lock", "bun.lock", "tsconfig.json", "tsconfig.base.json", ".npmrc", ".env", ".env.local", ".env.test", ".env.test.local"]
  return [...names.map(n => [join(root, n), "C"]), ...settings.config.map(f => [f, "C"]), ...settings.setup.map(f => [join(root, f), "E"])]
}
