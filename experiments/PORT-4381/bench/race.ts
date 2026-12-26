/**
 * Calls a flow without pause while another process keeps saving it and its helper. Usage: race.ts <arm> [ms] [pace]
 *
 * An answer is right when its pair of versions was on disk at some moment between the request and the reply. One that
 * pairs versions which never coexisted, or that was already replaced when the request was sent, is wrong.
 */
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { call } from "./client.ts"
import { build } from "./workload.ts"

const [arm = "live", duration = "5000", pace = "1"] = process.argv.slice(2)
const { root } = build("grove:20")
const { open } = await import(new URL(`../arms/${arm}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
const served = await open({ root })
await call(served, "zz-agent", { number: 1 })
const now = () => Number(process.hrtime.bigint()) / 1e6
const before = process.memoryUsage().rss
const child = spawn(process.execPath, [
  "--import",
  fileURLToPath(new URL("../hooks.mjs", import.meta.url)),
  fileURLToPath(new URL("./writer.ts", import.meta.url)),
  root,
  duration,
  pace
], { stdio: ["ignore", "pipe", "inherit"] })
let output = ""
child.stdout.on("data", (chunk) => output += chunk)
let running = true
child.on("close", () => running = false)
const replies: Array<{ text: string; ok: boolean; from: number; to: number }> = []
while (running) {
  const from = now()
  const reply = await call(served, "zz-agent", { number: 1 })
  replies.push({ text: reply.text, ok: reply.ok, from, to: now() })
  await new Promise((resolve) => setImmediate(resolve))
}
const states: ReadonlyArray<{ said: string; from: number; to: number }> = JSON.parse(output)
const ever = new Set(states.map((state) => state.said))
let right = 0
let stale = 0
let impossible = 0
let refused = 0
for (const reply of replies) {
  if (!reply.ok) refused++
  else if (states.some((state) => state.said === reply.text && state.from <= reply.to && state.to >= reply.from)) right++
  else if (ever.has(reply.text)) stale++
  else impossible++
}
await served.close()
const versions = new Set(replies.filter((reply) => reply.ok).map((reply) => reply.text)).size
const grew = Math.round((process.memoryUsage().rss - before) / 1e5) / 10
console.log(JSON.stringify({ arm, pace: Number(pace), saves: states.length, replies: replies.length, versions, right, stale, impossible, refused, grewMB: grew }))
process.exit(0)
