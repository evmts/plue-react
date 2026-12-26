/**
 * Bundles the arms, serves them from loopback, and drives Chromium.
 * `PORT_4414_MODULES` is a colon-separated list of `node_modules` directories.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { availableParallelism } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const root = resolve(here, "../..")
export const modules = (process.env.PORT_4414_MODULES ?? join(root, "node_modules")).split(":").filter(Boolean)
/** Resolves `id` from the configured module directories, then from the ordinary lookup. */
export const load = (id) => {
  const require = createRequire(join(root, "package.json"))
  for (const directory of modules) {
    try {
      return createRequire(join(directory, "..", "package.json"))(id)
    } catch (error) {
      if (error?.code !== "MODULE_NOT_FOUND") throw error
    }
  }
  return require(id)
}
/** Scratch output: profiles, bundles and logs. Never inside the experiment. */
export const scratch = process.env.PORT_4414_SCRATCH ?? join(root, "..", "..", "..", "runs")
mkdirSync(scratch, { recursive: true })
export const { chromium } = load("playwright")
const esbuild = load("esbuild")

/** A tab has no `node:zlib`; just-bash imports it for gzip, which no edit here uses. */
const noZlib = {
  name: "no-zlib",
  setup: (build) => {
    build.onResolve({ filter: /^node:zlib$/ }, () => ({ path: "node:zlib", namespace: "no-zlib" }))
    build.onLoad({ filter: /.*/, namespace: "no-zlib" }, () => ({
      contents: "const no=()=>{throw new Error('no zlib')};export const constants={},gunzipSync=no,gzipSync=no"
    }))
  }
}

/** Bundles `entries` ({ output name: path from the experiment root }) for the browser. */
export const bundle = async (entries, options = {}) => {
  const { minify = false, nodePaths = modules } = options
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(Object.entries(entries).map(([name, path]) => [name, join(root, path)])),
    bundle: true,
    minify,
    format: "esm",
    platform: "browser",
    target: "es2024",
    supported: { using: false },
    tsconfigRaw: "{}",
    nodePaths,
    plugins: [noZlib],
    logLevel: "error",
    outdir: "/",
    write: false
  })
  return new Map(result.outputFiles.map((file) => [`/${file.path.split("/").at(-1)}`, file.contents]))
}

export const serve = async (entries, options) => {
  const files = await bundle(entries, options)
  const wasm = modules.map((d) => join(d, "@journeyapps/wa-sqlite/dist/wa-sqlite.wasm")).flatMap((path) => {
    try {
      return [readFileSync(path)]
    } catch {
      return []
    }
  })[0]
  const server = createServer((request, response) => {
    // Every trial has its own URL, and a cached copy of the bundles for each would fill the disk.
    response.setHeader("cache-control", "no-store")
    const { pathname, searchParams } = new URL(request.url, "http://localhost")
    if (pathname === "/wa-sqlite.wasm") return response.writeHead(200, { "content-type": "application/wasm" }).end(wasm)
    const file = files.get(pathname)
    if (file !== undefined) return response.writeHead(200, { "content-type": "text/javascript" }).end(file)
    if (pathname !== "/") return response.writeHead(404).end()
    const page = (searchParams.get("page") ?? "page").replace(/[^a-z-]/g, "")
    response.writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html><meta charset=utf-8><title>PORT-4414</title><script type=module src="/${page}.js"></script>`)
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  return { origin: `http://localhost:${server.address().port}`, files, close: () => server.close() }
}

/** A fresh browser profile directory, kept after the run. */
export const profile = (label) => mkdtempSync(join(scratch, `profile-${label}-`))
export const launch = (directory) => chromium.launchPersistentContext(directory, { headless: true })

/** Kills the whole browser process group with SIGKILL: no page, worker or storage service gets to finish anything. */
export const kill = async (context) => {
  const browser = context.browser()
  const session = await browser.newBrowserCDPSession()
  const { processInfo } = await session.send("SystemInfo.getProcessInfo")
  const pid = processInfo.find((entry) => entry.type === "browser").id
  const gone = new Promise((done) => browser.once("disconnected", done))
  process.kill(-pid, "SIGKILL")
  await gone
  await context.close().catch(() => {})
}

/** Opens a harness page and waits for it. */
export const open = async (context, address, log) => {
  const page = await context.newPage()
  if (log !== undefined) {
    page.on("console", (message) => log(`[page] ${message.text()}`))
    page.on("pageerror", (error) => log(`[error] ${error}`))
    page.on("worker", (worker) => worker.on("console", (message) => log(`[worker] ${message.text()}`)))
  }
  await page.goto(address)
  await page.waitForFunction(() => "harness" in globalThis, undefined, { timeout: 30000 })
  return page
}

/** Writes a result file with the environment it was measured in, one trial to a line. */
export const save = (name, result, rows = []) => {
  const directory = process.env.PORT_4414_RESULTS ?? join(root, "results")
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  const head = { measuredAt: new Date().toISOString(), node: process.version, cores: availableParallelism(), ...result }
  const lines = rows.map((row) => `  ${JSON.stringify(row)}`).join(",\n")
  writeFileSync(path, `${JSON.stringify(head, null, 1).slice(0, -2)},\n "notExact": [${lines && `\n${lines}\n `}]\n}\n`)
  return path
}
