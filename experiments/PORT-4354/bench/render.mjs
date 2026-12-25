// Opens the same workflows in three pages and times what a person waits for.
//   PROTOTYPE=<mockups/source, installed> node bench/render.mjs <out dir> [sizes] [rounds]
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import { page as candidatePage } from "../build.mjs"
import { asPrototype, graph } from "../test/graphs.mjs"

const prototype = resolve(process.env.PROTOTYPE), out = resolve(process.argv[2]), here = import.meta.dirname
const sizes = (process.argv[3] ?? "14,500,2000,10000").split(",").map(Number), rounds = Number(process.argv[4] ?? 5)
const need = createRequire(resolve(prototype, "package.json"))
const load = async name => import(pathToFileURL(need.resolve(name)).href)
mkdirSync(out, { recursive: true })

const { build } = await import(pathToFileURL(resolve(prototype, "node_modules/vite/dist/node/index.js")).href)
const single = (await load("vite-plugin-singlefile")).viteSingleFile, react = (await load("@vitejs/plugin-react")).default
const pages = { candidate: resolve(out, "candidate.html") }
writeFileSync(pages.candidate, candidatePage().replace("</body>", () => `<script>${readFileSync(resolve(here, "candidate.mjs"), "utf8")}</script></body>`))
for (const name of ["original", "improved"]) {
  const root = resolve(out, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(resolve(root, "index.html"), `<!doctype html><meta charset="utf-8"><title>${name}</title><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div><script type="module" src="${resolve(here, name + ".tsx")}"></script>`)
  const modules = ["react", "react-dom", "@xyflow/react", "dagre"].map(item => ({ find: new RegExp(`^${item}(?=/|$)`), replacement: resolve(prototype, "node_modules", item) }))
  await build({ configFile: false, root, logLevel: "error", plugins: [react(), single()], server: { fs: { strict: false } }, build: { outDir: resolve(root, "dist"), emptyOutDir: false, target: "es2022" },
    resolve: { alias: [{ find: /^prototype/, replacement: resolve(prototype, "src") }, ...modules] } })
  pages[name] = resolve(root, "dist/index.html")
}

const browsers = createRequire(process.env.PLAYWRIGHT_FROM ? resolve(process.env.PLAYWRIGHT_FROM, "package.json") : import.meta.url)("playwright")
const rows = [], limit = Number(process.env.LIMIT ?? 60_000)
const inside = async ({ run, spec, target, near }) => {
  // A frame has been handed to the screen when a task runs right after its callbacks.
  const painted = () => new Promise(done => requestAnimationFrame(() => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => done(performance.now()); port2.postMessage(0) }))
  const settle = async () => { for (let i = 0; i < 3; i++) await painted(); await new Promise(done => setTimeout(done, 900)); await painted() }
  const { bench } = window, result = {}
  await painted()
  gc(); const before = performance.memory.usedJSHeapSize
  let at = performance.now()
  bench.open(run, spec)
  result.openBlocked = performance.now() - at
  while (!bench.shown()) await painted()
  result.open = await painted() - at
  await settle()
  if (near) { bench.near(target); await settle() }
  result.picks = []
  for (const id of [target, "n0", target]) {
    at = performance.now(); bench.pick(id); result.picks.push(await painted() - at)
    if (bench.ranged) { while (!bench.ranged()) await painted(); (result.ranged ??= []).push(performance.now() - at) }
    await settle()
  }
  result.answered = bench.answered(); result.mounted = bench.shown()
  gc(); result.heap = (performance.memory.usedJSHeapSize - before) / 1e6
  result.elements = document.querySelectorAll("*").length
  result.stops = [...document.querySelectorAll("a[href],button,input,select,textarea,[tabindex]")].filter(item => item.tabIndex >= 0 && !item.disabled && item.checkVisibility()).length
  return result
}
// Whole: the full workflow fits the window. Near: one screenful at reading size, which only the last two can hold still.
const cases = [["original", false], ["improved", false], ["candidate", false], ["improved", true], ["candidate", true]], skip = new Set()
for (const size of sizes) {
  const run = graph(size, 7), spec = asPrototype(run), target = "n" + Math.floor(size * .4)
  for (let round = 0; round < rounds; round++) {
    // Turn about, so a slow minute on this machine is shared by all three.
    for (let k = 0; k < cases.length; k++) {
      const [name, near] = cases[(k + round) % cases.length], key = `${name}/${size}/${near}`
      if (skip.has(key)) continue
      const browser = await browsers.chromium.launch({ args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"] })
      let timer
      try {
        const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } })
        await tab.goto(pathToFileURL(pages[name]).href)
        const late = new Promise((_, stop) => { timer = setTimeout(() => stop(new Error("limit")), limit) })
        rows.push({ name, near, size, round, ...await Promise.race([tab.evaluate(inside, { run, spec, target, near }), late]) })
      } catch (error) { rows.push({ name, near, size, round, failed: /limit/.test(error.message) ? `over ${limit / 1000}s` : error.message.slice(0, 160) }); skip.add(key) }
      clearTimeout(timer)
      await browser.close()
    }
  }
}
const middle = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
const span = list => list.length ? { median: +middle(list).toFixed(1), min: +Math.min(...list).toFixed(1), max: +Math.max(...list).toFixed(1) } : null
const summary = sizes.flatMap(size => cases.map(([name, near]) => {
  const mine = rows.filter(row => row.name === name && row.near === near && row.size === size), good = mine.filter(row => !row.failed), last = good.at(-1)
  return { size, name, view: near ? "near" : "whole", runs: good.length, failed: mine.find(row => row.failed)?.failed, open: span(good.map(row => row.open)), pick: span(good.flatMap(row => row.picks)), ...(good[0]?.ranged ? { range: span(good.flatMap(row => row.ranged)) } : {}), heapMB: span(good.map(row => row.heap)),
    elements: last?.elements, stops: last?.stops, answered: last?.answered }
}))
const bytes = Object.fromEntries(Object.entries(pages).map(([name, path]) => [name, { bytes: statSync(path).size, gzip: gzipSync(readFileSync(path)).length }]))
writeFileSync(resolve(out, "render.json"), JSON.stringify({ bytes, summary, rows }, null, 1))
console.log(JSON.stringify(bytes)); for (const row of summary) console.log(JSON.stringify(row))
