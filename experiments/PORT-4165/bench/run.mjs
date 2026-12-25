/**
 * Measures every arm in headless Chrome over one OPFS database per variant, each run a new browser process.
 *
 *   node experiments/PORT-4165/bench/run.mjs [--scale 1] [--runs 5] [--each 40] [--work <new empty directory>]
 *
 * Needs `chrome` on PATH as google-chrome (or CHROME), and the repository's dependencies installed.
 */
import { build } from "esbuild"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { parseArgs } from "node:util"
import { make, questions } from "./corpus.ts"

const { values } = parseArgs({
  options: {
    scale: { type: "string", default: "1" },
    runs: { type: "string", default: "5" },
    each: { type: "string", default: "40" },
    work: { type: "string" }
  }
})
const here = dirname(fileURLToPath(import.meta.url))
const checkout = resolve(here, "../../..")
const work = values.work ?? mkdtempSync(join(tmpdir(), "port-4165-"))
mkdirSync(work, { recursive: true })

const corpus = make(checkout, Number(values.scale))
const asked = questions(corpus, Number(values.each))
const first = asked.find((question) => question.kind === "comment").text
const textBytes = Buffer.from(JSON.stringify([corpus.items, corpus.comments]))

const bundle = await build({
  entryPoints: { page: join(here, "browser/page.ts"), worker: join(here, "browser/worker.ts") },
  absWorkingDir: checkout,
  bundle: true,
  format: "esm",
  outdir: work,
  write: false,
  external: ["module"],
  alias: { "#access-handle-pool-vfs": "@journeyapps/wa-sqlite/src/examples/AccessHandlePoolVFS.js" },
  logLevel: "error"
})
const files = new Map(bundle.outputFiles.map((file) => [`/${file.path.split("/").at(-1)}`, ["text/javascript", file.contents]]))
files.set("/", ["text/html", "<!doctype html><title>PORT-4165</title><input aria-label=Search><ol></ol><script type=module src=/page.js></script>"])
files.set("/wa-sqlite.wasm", ["application/wasm", readFileSync(createRequire(import.meta.url).resolve("@journeyapps/wa-sqlite/dist/wa-sqlite.wasm"))])
files.set("/corpus.json", ["application/json", JSON.stringify(corpus)])
files.set("/questions.json", ["application/json", JSON.stringify(asked)])

let settle
const server = createServer((request, response) => {
  if (request.method === "POST") {
    let body = ""
    request.on("data", (part) => body += part).on("end", () => {
      response.end()
      settle(JSON.parse(body))
    })
    return
  }
  const file = files.get(new URL(request.url, "http://localhost").pathname)
  response.writeHead(file ? 200 : 404, { "content-type": file?.[0] ?? "text/plain" }).end(file?.[1])
})
await new Promise((done) => server.listen(0, "127.0.0.1", done))
// OPFS belongs to the origin, port included: every run of one invocation shares this server.
const origin = `http://127.0.0.1:${server.address().port}`

const visit = async (profile, search) => {
  const answered = new Promise((done) => settle = done)
  const chrome = spawn(process.env.CHROME ?? "google-chrome", [
    "--headless=new", "--no-first-run", "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--enable-precise-memory-info", "--js-flags=--expose-gc", `--user-data-dir=${join(work, profile)}`,
    `${origin}/?${new URLSearchParams(search)}`
  ], { stdio: "ignore" })
  const exited = new Promise((done) => chrome.once("exit", done))
  const timeout = new Promise((_, fail) => setTimeout(() => fail(new Error(`no answer: ${JSON.stringify(search)}`)), 400_000).unref())
  try {
    const result = await Promise.race([answered, timeout, exited.then(() => { throw new Error("chrome exited early") })])
    if (result.error) throw new Error(result.error)
    await new Promise((done) => setTimeout(done, 700))
    return result.value
  } finally {
    chrome.kill("SIGTERM")
    await exited
  }
}

const report = {
  scale: Number(values.scale), items: corpus.items.length, comments: corpus.comments.length,
  textMb: textBytes.length / 1e6, textGzipMb: gzipSync(textBytes).length / 1e6, firstQuestion: first, arms: {}
}
report.syncPlain = await visit("plain", { mode: "seed" })
report.syncIndexed = await visit("indexed", { mode: "seed", recall: "1" })
const arms = [["today", "plain"], ["heap", "plain"], ["sql", "plain"], ["recall", "indexed"]]
const runs = Object.fromEntries(arms.map(([arm]) => [arm, []]))
for (let run = 0; run < Number(values.runs); run++) {
  // A different arm goes first each time, so none always meets a warmer machine.
  for (let i = 0; i < arms.length; i++) {
    const [arm, profile] = arms[(i + run) % arms.length]
    runs[arm].push(await visit(profile, { mode: arm, q: first }))
  }
}
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
for (const [arm, list] of Object.entries(runs)) {
  const of = (read) => ({ median: median(list.map(read)), min: Math.min(...list.map(read)), max: Math.max(...list.map(read)) })
  report.arms[arm] = {
    firstAnswerShown: list[0].first, coldMs: of((run) => run.coldMs), heapMb: of((run) => run.heapMb),
    questionP50: of((run) => run.question.p50), questionP95: of((run) => run.question.p95),
    typingP50: of((run) => run.typing.p50), typingP95: of((run) => run.typing.p95), typingMax: of((run) => run.typing.max),
    common: Object.fromEntries(Object.keys(list[0].common).map((text) => [text, of((run) => run.common[text])])), kinds: list[0].kinds
  }
}
report.churnPlain = await visit("plain", { mode: "churn" })
report.churnIndexed = await visit("indexed", { mode: "churn" })
report.fillExisting = await visit("plain", { mode: "fill" })
server.close()
const round = (_, value) => typeof value === "number" ? Math.round(value * 100) / 100 : value
writeFileSync(join(work, "report.json"), JSON.stringify(report, round, 2))
console.log(JSON.stringify(report, round, 2))
