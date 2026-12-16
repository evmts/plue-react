// A project-local TypeScript and Vitest engine shared by the CLI and replay.
import { copyFileSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, resolve, relative, join, sep } from "node:path"
import { availableParallelism } from "node:os"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { diff, tree, files, profile, fingerprint, settings, vitestManifest } from "./inputs.mjs"

const require = createRequire(resolve("package.json"))
const ts = require("typescript")
const { projects, env, testTimeout, testNamePattern, vitest: target } = settings()
if (!Array.isArray(projects) || !projects.length || projects.some((p) =>
  !/^[-.\w]+\.json$/.test(p?.config) || (p.manifest !== undefined && !/^[-.\w]+\.json$/.test(p.manifest))))
  throw Error("Expected projects with root tsconfig and optional manifest filenames in " + profile)
export const offlinePattern = testNamePattern ?? ""
// Reuse compiler ASTs inside one fixed project and toolchain. The builder
// invalidates affected dependents according to TypeScript declaration shapes.
const source = resolve("src")
const canonical = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames)
const dependency = resolve("node_modules") + sep
const physical = realpathSync("node_modules") + sep
function checkSource(file) {
  if (!resolve(file).startsWith(source + sep)) throw Error("Expected input under src/: " + file)
}

function parse({ config }) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      readFile(file) {
        if (dirname(resolve(file)) !== process.cwd() || !file.endsWith(".json"))
          throw Error("Expected a root tsconfig: " + file)
        return ts.sys.readFile(file)
      },
      onUnRecoverableConfigFileDiagnostic(d) {
        throw Error(String(d.messageText))
      }
    }
  )
  if (parsed.errors.length) throw Error(ts.formatDiagnostics(parsed.errors, ts.createCompilerHost({})))
  parsed.fileNames.forEach(checkSource)
  // An empty include outside src could acquire its first file on a warm hit.
  for (const dir of Object.keys(parsed.wildcardDirectories ?? {})) {
    const path = canonical(resolve(dir))
    if (path !== canonical(source) && !path.startsWith(canonical(source) + sep))
      throw Error("Expected input under src/: " + dir)
  }
  const { outDir, declarationDir, emitDeclarationOnly } = parsed.options
  const out = emitDeclarationOnly ? declarationDir ?? outDir : outDir
  const dirs = declarationDir && declarationDir !== out ? [out, declarationDir] : [out]
  for (const dir of dirs) {
    if (!dir || !dir.startsWith(process.cwd() + sep) || dir.startsWith(source + sep) || dir === source)
      throw Error("Expected a dedicated output directory in " + config)
  }
  return { parsed, out, dirs }
}
const parsedProjects = projects.map(parse)
const dirs = parsedProjects.flatMap(({ dirs }) => dirs)
const roots = new Set(parsedProjects.flatMap(({ parsed }) => parsed.fileNames.map((p) => resolve(p))))
export const products = () => tree(dirs.flatMap(files))

function compiler(project) {
  const { parsed, out } = parse(project)
  const host = ts.createIncrementalCompilerHost(parsed.options)
  const load = host.getSourceFile.bind(host)
  const cache = new Map()
  host.getSourceFile = (file, ...args) => {
    const path = resolve(file)
    if (!cache.has(path)) {
      const loaded = load(file, ...args)
      if (loaded && !path.startsWith(dependency) && !path.startsWith(physical)) checkSource(path)
      cache.set(path, loaded)
    }
    return cache.get(path)
  }
  let previous
  return (changed) => {
    for (const path of changed) cache.delete(path)
    const program = ts.createEmitAndSemanticDiagnosticsBuilderProgram(
      parsed.fileNames,
      parsed.options,
      host,
      previous
    )
    const errors = [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics()
    ]
    if (errors.length) throw Error(ts.formatDiagnostics(errors, host))
    const emitted = []
    const result = program.emit(undefined, (path, data, bom) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, (bom ? "\uFEFF" : "") + data)
      emitted.push(relative(".", path))
    })
    if (result.emitSkipped || result.diagnostics.length)
      throw Error(ts.formatDiagnostics(result.diagnostics, host))
    if (!previous && project.manifest) copyFileSync(project.manifest, join(out, "package.json"))
    previous = program
    return emitted
  }
}

// One resident compiler per output format. Each owns its ASTs, type
// signatures and output tree. No cross-project build info is restored.
if (!isMainThread) {
  const run = compiler(workerData)
  parentPort.on("message", (paths) => parentPort.postMessage(run(paths)))
}

function startCompiler(project) {
  const worker = new Worker(new URL(import.meta.url), { workerData: project })
  return {
    run: (paths) =>
      new Promise((accept, reject) => {
        worker.once("error", reject)
        worker.once("message", (emitted) => {
          worker.off("error", reject)
          accept(emitted)
        })
        worker.postMessage(paths)
      }),
    close: () => worker.terminate()
  }
}

export async function session(config = fingerprint()) {
  Object.assign(process.env, env)
  // Load the checkout’s fingerprinted runner, even when the CLI ships with a different Vitest.
  const manifest = realpathSync(vitestManifest)
  const pkg = JSON.parse(readFileSync(manifest, "utf8"))
  if (!["0.34.5", "0.34.6"].includes(pkg.version)) throw Error("The affected adapter requires Vitest 0.34.5 or 0.34.6")
  const entry = join(dirname(manifest), pkg.exports["./node"].import)
  const { createVitest } = await import(pathToFileURL(entry).href)
  const threads = Math.min(8, availableParallelism())
  const vitest = await createVitest(
    "test",
    {
      watch: false,
      experimentalVmThreads: true,
      ...(target ? { environment: "node" } : { config: false, testTimeout, testNamePattern: new RegExp(offlinePattern) }),
      cache: false,
      minThreads: threads,
      maxThreads: threads,
      reporters: [{}]
    },
    { server: { watch: null } }
  )

  let snapshot, outputs
  const runners = projects.map(startCompiler)
  const tests = () => {
    const rows = []
    function visit(task, names) {
      if (task.type === "suite") {
        if (task.result?.errors?.length) throw Error("Vitest failed: " + task.name + "\n" + task.result.errors[0].message)
        for (const child of task.tasks) visit(child, [...names, task.name])
      } else {
        const state = task.result?.state ?? task.mode
        if (!["pass", "skip", "todo"].includes(state)) throw Error("Test failed: " + [...names, task.name].join(" ") + "\n" + (task.result?.errors?.[0]?.message ?? state))
        rows.push([names[0], [...names.slice(1), task.name].join(" "), state])
      }
    }
    for (const file of vitest.state.getFiles()) visit(file, [])
    if (!rows.length || vitest.state.getUnhandledErrors().length || process.exitCode)
      throw Error("Vitest failed")
    return rows.sort()
  }
  return {
    intact: () => {
      try {
        return !outputs || diff(outputs, products()).length === 0
      } catch {
        return false
      }
    },
    close: () => Promise.all([vitest.close(), ...runners.map((r) => r.close())]),
    async validate() {
      const started = performance.now()
      if (config !== fingerprint())
        throw Error("Configuration changed. Restart validation.")
      const next = tree(files("src"))
      const changed = diff(snapshot ?? new Map(), next)
      if (snapshot && changed.some((p) => !next.has(p) || !snapshot.has(p)))
        throw Error("Source set changed. Restart validation.")
      if (outputs && diff(outputs, products()).length)
        throw Error("Build outputs changed. Restart validation.")
      const rebuild = !snapshot || changed.some((p) => roots.has(p) || !p.startsWith(resolve("src/__tests__") + sep))
      const build = Promise.all(rebuild ? runners.map((r) => r.run(changed)) : []).then((files) => ({
        emitted: files.flat(),
        buildMs: performance.now() - started
      }))
      const runTests = async () => {
        let selected
        if (!snapshot) {
          for (const file of vitest.config.setupFiles ?? []) checkSource(file)
          await vitest.start()
          selected = vitest.state.getFilepaths()
          selected.forEach(checkSource)
        } else {
          // Use Vite's actual runtime importers. Unknown modules invalidate the suite.
          let all = false
          for (const path of changed) {
            const modules = vitest.server.moduleGraph.getModulesByFile(path)
            if (!modules?.size) all = true
            for (const mod of modules ?? []) vitest.server.moduleGraph.invalidateModule(mod)
            vitest.handleFileChanged(path)
          }
          selected = all ? vitest.state.getFilepaths() : [...vitest.changedTests]
          vitest.changedTests.clear()
          if (selected.length) await vitest.rerunFiles(selected)
        }
        return { inventory: tests(), selected }
      }
      const [{ emitted, buildMs }, { inventory, selected }] = await Promise.all([build, runTests()])
      if (config !== fingerprint() || diff(next, tree(files("src"))).length)
        throw Error("Inputs changed during validation. Restart validation.")
      outputs = products()
      if (!snapshot) {
        // Never claim a successful build with leftover files from deleted
        // sources, or delete unrelated files in a checkout to make it pass.
        const expected = new Set(emitted.map((path) => resolve(path)))
        projects.forEach((project, index) => {
          if (project.manifest) expected.add(join(parsedProjects[index].out, "package.json"))
        })
        for (const file of outputs.keys()) {
          if (!expected.has(file)) throw Error("Unexpected build output " + file + ". Clean generated directories and retry.")
        }
      }
      snapshot = next
      return {
        ms: performance.now() - started,
        buildMs,
        emitted,
        inventory,
        selected: selected.map((path) => relative(".", path)).sort()
      }
    }
  }
}
