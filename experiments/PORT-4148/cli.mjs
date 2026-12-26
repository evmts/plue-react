#!/usr/bin/env node
// Verdicts from recorded behaviour. Record first: add the plugin to vitest.config.ts and run
//   RECORD=1 npx vitest run && node cli.mjs index
// `index --trace` also reruns the tests that start child processes under strace, to learn what those opened.
// then, after an edit:
//   node cli.mjs check           one verdict; exit 1 names the test files to run
//   node cli.mjs watch           stay warm and answer each save
// A project with its own transforms exports them from behavior.config.mjs as `plugins`.
import { existsSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { compiler, sources } from "./compile.mjs"
import { Engine, mergeRecordings, writeRecords } from "./engine.mjs"
import { openEngine, openProject } from "./load.mjs"
import { digest } from "./plugin.mjs"
import { narrow } from "./trace.mjs"

const root = process.cwd()
const at = (name) => join(root, ".behavior", name)
const config = join(root, "behavior.config.mjs")
const plugins = async () => existsSync(config) ? (await import(pathToFileURL(config).href)).plugins() : []

const { project, digests } = openProject(root)

/** Digest of any other input, or undefined for a directory or a missing file. */
const content = (p) => { try { return digest(readFileSync(join(root, p))) } catch { return undefined } }
// A change to any of these can alter every module, so nothing recorded survives it.
const setup = () => readdirSync(root).filter((n) => /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|bun\.lockb?|yarn\.lock|tsconfig.*\.json|vite.*\.config\..*|behavior\.config\.mjs|\.npmrc)$/.test(n))

const [command] = process.argv.slice(2)
if (command === "index") {
  const data = mergeRecordings(root)
  if (process.argv.includes("--trace")) narrow(root, data.files)
  const engine = new Engine(root, project, data, writeRecords(root, data))
  const c = await engine.calibrate()
  const { blobs, records, ...rest } = data
  const other = new Set(Object.values(data.files).flatMap((f) => [...f.modules, ...f.reads]))
  rest.inputs = [...setup(), ...[...other].filter((p) => !digests.has(p))].map((p) => [p, content(p)])
  writeFileSync(at("index.json"), JSON.stringify({ ...rest, records: records.map(({ id, parents, files, unstable }) => [id, parents, files, unstable ? 1 : 0]) }))
  console.log(`${c.records} calls of ${c.functions} functions replay outside the tests. ${c.unstable} do not and will not be used.`)
  await engine.replayer.close()
} else {
  const { engine, inputs } = await openEngine(root, project)
  const c = await compiler(root, await plugins())
  const check = async () => {
    const start = performance.now()
    const now = sources(root)
    const edits = new Map()
    const broken = [...digests.keys()].filter((p) => !now.includes(p))
    for (const p of now) {
      if (digests.get(p) === digest(readFileSync(join(root, p)))) continue
      try { edits.set(p, await c.module(p)) } catch { broken.push(p) }
    }
    const known = new Map(inputs)
    const moved = [...new Set([...known.keys(), ...setup()])].filter((p) => known.get(p) !== content(p))
    if (!edits.size && !broken.length && !moved.length) { console.log("Nothing changed"); return true }
    const v = await engine.verdict(edits)
    const run = new Set(v.selected)
    if (moved.some((p) => setup().includes(p) || !p.includes("/"))) for (const t of engine.tests) run.add(t)
    broken.push(...moved)
    for (const p of broken) for (const t of engine.loaders(p)) run.add(t)
    // New since the recording, or it did not pass then.
    for (const p of now) if (!engine.tests.includes(p) && /\.(test|spec)\./.test(p)) run.add(p)
    const ms = (performance.now() - start).toFixed(0)
    console.log(`${engine.tests.filter((t) => !run.has(t)).length} of ${engine.tests.length} recorded test files still hold (${v.replayed} calls replayed, ${ms} ms)`)
    for (const x of v.examples.slice(0, 3)) {
      const cut = (s) => s.length > 100 ? s.slice(0, 100) + "…" : s
      console.log(`  ${x.id}(${cut(x.input.join(" "))})\n    was ${cut(x.before)}\n    now ${cut(x.after)}`)
    }
    for (const t of [...run].sort()) console.log("  run " + t)
    return run.size === 0
  }
  if (command === "watch") {
    console.log("ready")
    let timer
    watch(join(root, "src"), { recursive: true }, () => { clearTimeout(timer); timer = setTimeout(check, 10) })
  } else {
    const ok = await check()
    await c.close()
    await engine.replayer.close()
    process.exit(ok ? 0 : 1)
  }
}
