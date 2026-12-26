/**
 * A durable run that reads a 19 MB log, killed with SIGKILL between its two
 * steps and resumed by a new process, on the published host and on the
 * in-process one. `PORT4417_BUN=<path>` also resumes a Node run under Bun and
 * a Bun run under Node. `node demo/demo.ts [output.json]`
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import * as nodefs from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { directory } from "../test/support.ts"

const worker = fileURLToPath(new URL("./worker.ts", import.meta.url))
const line = (index: number) =>
  `2026-01-01T00:00:00Z ${index % 1000 === 0 ? "ERROR" : "info "} request ${String(index).padStart(8, "0")} served from cache\n`
const log = Array.from({ length: 330_000 }, (_, index) => line(index)).join("")
const describe = (text: string) => ({
  errors: text.split("ERROR").length - 1,
  bytes: text.length,
  sha256: createHash("sha256").update(text).digest("hex")
})

interface Ended {
  readonly signal: NodeJS.Signals | null
  readonly result: { readonly completed?: object; readonly failed?: string } | undefined
  readonly errors: string
}

/** Runs one incarnation, killing it once its second step has begun if asked to. */
const incarnation = (runtime: string, host: string, at: string, phase: string): Promise<Ended> =>
  new Promise((resolve, reject) => {
    const flags = runtime === process.execPath ? ["--no-warnings"] : []
    const child = spawn(runtime, [...flags, worker, host, at, phase], { stdio: ["ignore", "pipe", "pipe"] })
    let [output, errors] = ["", ""]
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk
      if (output.includes("PUBLISHING\n")) child.kill("SIGKILL")
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => errors += chunk)
    child.once("error", reject)
    child.once("close", (_code, signal) => {
      const found = output.split("\n").find((text) => text.startsWith("RESULT="))
      resolve({ signal, result: found === undefined ? undefined : JSON.parse(found.slice(7)), errors: errors.slice(-600) })
    })
  })

const scenario = async (name: string, host: string, first: string, second: string, content = log) => {
  const at = directory("demo")
  nodefs.mkdirSync(join(at, "workspace"))
  nodefs.mkdirSync(join(at, "state"))
  nodefs.writeFileSync(join(at, "workspace/app.log"), content)
  const started = await incarnation(first, host, at, "start")
  const resumed = started.signal === "SIGKILL" ? await incarnation(second, host, at, "resume") : undefined
  const report = join(at, "workspace/report.json")
  const written = nodefs.existsSync(report) ? JSON.parse(nodefs.readFileSync(report, "utf8")) : undefined
  const outcome = {
    name,
    firstEnded: started.signal ?? started.result ?? started.errors,
    resumed: resumed?.result ?? resumed?.errors ?? "not reached",
    executions: nodefs.readFileSync(join(at, "executions.log"), "utf8").trim().split("\n"),
    reportIsRight: JSON.stringify(written) === JSON.stringify(describe(content))
  }
  console.log(JSON.stringify(outcome, null, 1))
  return outcome
}

const node = process.execPath
const bun = process.env.PORT4417_BUN
const outcomes = [
  // Control: the published host runs this same flow when the log is small.
  await scenario("published host, node, 1 MB log", "original", node, node, log.slice(0, 1_000_000)),
  await scenario("published host, node", "original", node, node),
  await scenario("in-process host, node", "in-process", node, node),
  ...(bun === undefined ? [] : [
    await scenario("in-process host, node then bun", "in-process", node, bun),
    await scenario("in-process host, bun then node", "in-process", bun, node)
  ])
]
if (process.argv[2] !== undefined) {
  nodefs.writeFileSync(process.argv[2], `${JSON.stringify({ node: process.version, log: describe(log), outcomes })}\n`)
}
// The candidate must finish every run, and must have scanned the log only once.
const good = outcomes.every((outcome) =>
  outcome.name === "published host, node" || outcome.reportIsRight && outcome.executions.join() === "scan,publish,publish"
)
process.exit(good ? 0 : 1)
