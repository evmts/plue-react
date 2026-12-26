/**
 * An incident, start to finish, on the real engine: `node demo/Demo.ts <directory> <sql|index> [out.json]`.
 *
 * 1. Forty orders run. Payments is down for one region and stock files are
 *    missing in another, so half of them fail.
 * 2. Today's list shows twenty failed runs; triage shows two causes,
 *    what each has in common, and which runs resuming it would start.
 * 3. Payments comes back. The payments cause is resumed; the resuming process
 *    is killed with SIGKILL partway and started again.
 * 4. The run records and the steps' own log are checked: every broken order
 *    is finished once, nothing already done ran again, and the other cause's
 *    runs were left alone.
 */

import * as Effect from "effect/Effect"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { type Approach, Triage, triage as store } from "./host.ts"

const directory = resolve(process.argv[2]!)
const approach = process.argv[3] as Approach
const workspace = join(directory, "workspace")
mkdirSync(workspace, { recursive: true })
const filename = join(directory, "demo.db")
const say = (line: string) => process.stdout.write(`${line}\n`)

const payments = () => createServer((socket) => socket.end())
const listen = (server: ReturnType<typeof payments>, port: number) =>
  new Promise<number>((done) => server.listen(port, "127.0.0.1", () => done((server.address() as AddressInfo).port)))
const reserved = payments()
const port = await listen(reserved, 0)
await new Promise((done) => reserved.close(done))

/** One host process; `killAfter` sends it SIGKILL once that many runs are resumed. */
const host = (command: string, argument: string, killAfter = Infinity) =>
  new Promise<{ readonly output: string; readonly signal: string | null }>((done, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", fileURLToPath(new URL("./host.ts", import.meta.url)), filename, workspace, String(port), approach, command, argument],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    let output = ""
    child.stdout.on("data", (chunk) => {
      output += chunk
      if (output.split("\nresumed ").length > killAfter) child.kill("SIGKILL")
    })
    child.on("error", reject)
    child.on("exit", (code, signal) => code === 0 || signal === "SIGKILL" ? done({ output, signal }) : reject(new Error(`host exited ${code}`)))
  })

const triage = () =>
  Effect.runPromise(Effect.gen(function*() {
    const index = yield* Triage
    const { causes } = yield* index.causes()
    return yield* Effect.forEach(causes, (cause) => Effect.map(index.explain(cause.id), ({ differences }) => ({ ...cause, differences })))
  }).pipe(Effect.provide(store(filename, approach)), Effect.scoped))

const show = (listed: Awaited<ReturnType<typeof triage>>) => {
  for (const { action, differences, failed, id, open, text } of listed) {
    say(`  ${id}  ${open} of ${failed} to resume  ${action}: ${text}`)
    for (const { expected, facet, share, value } of differences) {
      say(`                ${(share * 100).toFixed(0)}% in ${facet} ${value}, where ${(expected * 100).toFixed(0)}% would be expected`)
    }
  }
}

interface Row {
  readonly run_id: string
  readonly status: string
  readonly source: string | null
}
const rows = (): ReadonlyArray<Row> => {
  const db = new DatabaseSync(filename, { readOnly: true })
  const found = db.prepare("SELECT run_id, status, json_extract(state_json, '$.retryFrom.source') AS source FROM flows_runs ORDER BY created_at_ms, run_id").all()
  db.close()
  return found as unknown as ReadonlyArray<Row>
}
const log = () => readFileSync(join(workspace, "steps.log"), "utf8").trim().split("\n")

await host("order", "40")
const failed = rows().filter(({ status }) => status === "failed").map(({ run_id }) => run_id)
say(`today: ${failed.length} failed runs, one row each`)
const before = await triage()
say(`by cause: ${before.length} rows`)
show(before)
const broken = before.find(({ text }) => text.includes("ECONNREFUSED"))!
const other = before.find(({ id }) => id !== broken.id)!

await listen(payments(), port)
say(`payments is back; resuming ${broken.id}`)
const first = await host("resume", broken.id, 3)
const interrupted = rows().filter(({ source }) => source !== null)
say(`the resuming process was killed (${first.signal}) with ${interrupted.length} retries started, ${interrupted.filter(({ status }) => status === "completed").length} finished`)
const second = await host("resume", broken.id)
say(`started again: ${/^resuming \d+$/m.exec(second.output)![0]}`)
const after = await triage()
show(after)

const last = rows()
const retries = last.filter(({ source }) => source !== null)
const steps = log()
const count = (line: string) => steps.filter((one) => one === line).length
const orders = [...Array(40).keys()].map((index) => `o${index}`)
const result = {
  approach,
  failedRuns: failed.length,
  causes: before.length,
  killed: first.signal,
  startedBeforeKill: interrupted.length,
  finishedBeforeKill: interrupted.filter(({ status }) => status === "completed").length,
  retries: retries.length,
  retriesCompleted: retries.filter(({ status }) => status === "completed").length,
  loadsPerOrder: Math.max(...orders.map((order) => count(`load ${order}`))),
  brokenLeft: after.find(({ id }) => id === broken.id)!.open,
  otherLeft: after.find(({ id }) => id === other.id)!.open
}
say(JSON.stringify(result))
if (process.argv[4] !== undefined) writeFileSync(process.argv[4], `${JSON.stringify(result)}\n`)

assert.equal(first.signal, "SIGKILL")
assert.equal(failed.length, 20)
assert.equal(before.length, 2)
assert.deepEqual(retries.map(({ source }) => source).sort(), failed.filter((id) => Number(id.slice(6)) % 4 === 1).sort())
assert.ok(retries.every(({ status }) => status === "completed"), "every resumed order is finished")
assert.ok(orders.every((order) => count(`load ${order}`) === 1 && count(`reserve ${order}`) === 1), "no finished step ran again")
assert.equal(result.otherLeft, 10)
say("checked: each broken order finished once, no finished step ran again, the other cause was left alone")
process.exit(0)
