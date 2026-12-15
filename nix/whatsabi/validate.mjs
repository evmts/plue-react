// WhatsABI's offline edit loop. Run from the repository root with its locked dependencies.
// The online provider matrix keeps running independently on every PR.
import { createHash } from "node:crypto"
import { copyFileSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, resolve, relative } from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"

const formats = ["esm", "cjs", "types"]
const dirs = formats.map((f) => "lib." + f)
const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => resolve(e.parentPath, e.name))
    .sort()
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
const tree = (paths) => new Map(paths.map((p) => [p, digest(p)]))
const diff = (before, after) =>
  [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path))
export const products = () => tree(dirs.flatMap(files))

// Reuse compiler ASTs inside one fixed project and toolchain. The builder
// invalidates affected dependents according to TypeScript declaration shapes.
function compiler(format) {
  const config = "tsconfig." + format + ".json"
  const parsed = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(d) {
        throw Error(String(d.messageText))
      }
    }
  )
  if (parsed.errors.length) throw Error(ts.formatDiagnostics(parsed.errors, ts.createCompilerHost({})))
  const host = ts.createIncrementalCompilerHost(parsed.options)
  const load = host.getSourceFile.bind(host)
  const cache = new Map()
  host.getSourceFile = (file, ...args) => {
    const path = resolve(file)
    if (!cache.has(path)) cache.set(path, load(file, ...args))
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
    if (!previous && format !== "types")
      copyFileSync("package." + format + ".json", "lib." + format + "/package.json")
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

function startCompiler(format) {
  const worker = new Worker(new URL(import.meta.url), { workerData: format })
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

export const offlinePattern = "^(?!.*detecting zero selector)"
export async function session() {
  if (process.env.ONLINE || process.env.SKIP_CACHED !== "1") throw Error("Unset ONLINE and set SKIP_CACHED=1")
  const { createVitest } = await import("vitest/node")
  const vitest = await createVitest(
    "test",
    {
      watch: false,
      experimentalVmThreads: true,
      minThreads: 8,
      maxThreads: 8,
      reporters: [{}],
      testNamePattern: new RegExp(offlinePattern)
    },
    { server: { watch: null } }
  )

  let snapshot, outputs
  const config = tree([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "vite.config.ts",
    "tsconfig.json",
    "package.esm.json",
    "package.cjs.json",
    "tsconfig.base.json",
    ...formats.map((f) => "tsconfig." + f + ".json")
  ])
  const runners = formats.map(startCompiler)
  const tests = () => {
    const rows = []
    function visit(task, names) {
      if (task.type === "suite") {
        for (const child of task.tasks) visit(child, [...names, task.name])
      } else {
        const state = task.result?.state ?? task.mode
        if (!["pass", "skip", "todo"].includes(state)) throw Error("Test failed: " + task.name)
        rows.push([names[0], [...names.slice(1), task.name].join(" "), state])
      }
    }
    for (const file of vitest.state.getFiles()) visit(file, [])
    if (!rows.length || vitest.state.getUnhandledErrors().length || process.exitCode)
      throw Error("Vitest failed")
    return rows.sort()
  }
  return {
    close: () => Promise.all([vitest.close(), ...runners.map((r) => r.close())]),
    async validate() {
      const started = performance.now()
      if (diff(config, tree([...config.keys()])).length)
        throw Error("Configuration changed. Restart validation.")
      const next = tree(files("src"))
      const changed = diff(snapshot ?? new Map(), next)
      if (snapshot && changed.some((p) => !next.has(p) || !snapshot.has(p)))
        throw Error("Source set changed. Restart validation.")
      if (outputs && diff(outputs, products()).length)
        throw Error("Build outputs changed. Restart validation.")
      const rebuild = !snapshot || changed.some((p) => !relative(".", p).startsWith("src/__tests__/"))
      const build = Promise.all(rebuild ? runners.map((r) => r.run(changed)) : []).then((files) => ({
        emitted: files.flat(),
        buildMs: performance.now() - started
      }))
      const runTests = async () => {
        let selected
        if (!snapshot) {
          await vitest.start()
          selected = vitest.state.getFilepaths()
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
      if (diff(next, tree(files("src"))).length)
        throw Error("Inputs changed during validation. Restart validation.")
      snapshot = next
      outputs = products()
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

if (isMainThread && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.SKIP_CACHED = "1"
  const worker = await session()
  async function check() {
    const { inventory, emitted, selected, ms } = await worker.validate()
    console.log(
      JSON.stringify({
        ms,
        emitted: emitted.length,
        selected,
        passed: inventory.filter((t) => t[2] === "pass").length
      })
    )
  }
  try {
    await check()
    if (process.argv.includes("--watch")) {
      console.log("Press enter after each edit. Restart for configuration, file set or dependency changes.")
      for await (const line of createInterface({ input: process.stdin })) await check()
    }
  } finally {
    await worker.close()
  }
}
