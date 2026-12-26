/**
 * Every design, the same jobs, the same faults.
 *   node bench/run.ts            the full comparison
 *   node bench/run.ts --quick    fewer jobs per cell
 */
import { fork } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { setTimeout as sleep } from "node:timers/promises"
import { type Arm, once, settled, today, type Told } from "./arms.ts"

const JOBS = process.argv.includes("--quick") ? 5 : 20
const HORIZON = 2500
const scratch = mkdtempSync(join(tmpdir(), "port-4168-"))
let ledgers = 0

const inputs: Record<string, (job: string) => Record<string, unknown>> = {
  linear: (title) => ({ teamId: "11111111-1111-4111-8111-111111111111", title }),
  "jira-software": (summary) => ({ projectKey: "OPS", issueType: "Task", summary }),
  trello: (cardId) => ({ cardId, listId: "done" }),
  twilio: (body) => ({ accountSid: `AC${"0".repeat(32)}`, to: "+15005550006", from: "+15005550001", body }),
  telegram: (text) => ({ chatId: 1, text })
}
const services = Object.keys(inputs)

const withProvider = async <A>(body: (url: string) => Promise<A>): Promise<A> => {
  const child = fork(new URL("./provider.ts", import.meta.url).pathname, { stdio: ["ignore", "inherit", "inherit", "ipc"] })
  const url = await new Promise<string>((done) => child.once("message", (m) => done(String(m))))
  try {
    return await body(url)
  } finally {
    child.disconnect()
  }
}

type Build = (url: string) => Promise<Arm>
const candidate = (settleMs: number): Build => (url) => settled(url, join(scratch, `l${ledgers++}.db`), settleMs)
const arms: Record<string, Build> = {
  "today, stop on unknown": (url) => today(url, false),
  "today, retry anyway": (url) => today(url, true),
  "Action.once adapters": (url) => once(url),
  "Action.once, cautious": (url) => once(url, HORIZON),
  "settled (candidate)": candidate(HORIZON),
  "control: settled, no horizon": candidate(0)
}

interface Score {
  jobs: number
  right: number
  asks: number
  duplicate: number
  overwrote: number
  wrong: number
  ms: Array<number>
}
const empty = (): Score => ({ jobs: 0, right: 0, asks: 0, duplicate: 0, overwrote: 0, wrong: 0, ms: [] })
const quantile = (values: ReadonlyArray<number>, q: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))] ?? 0

/** Runs `faults` on `over` and scores what the user was told against what the provider holds. */
const measure = async (build: Build, over: ReadonlyArray<string>, faults: ReadonlyArray<string>, jobs = JOBS, workers = 100) =>
  withProvider(async (url) => {
    const arm = await build(url)
    const told = new Map<string, { service: string; fault: string; told: Told; ms: number }>()
    const queue = faults.flatMap((fault) =>
      over.flatMap((service) => Array.from({ length: jobs }, (_, i) => ({ fault, service, job: `[${fault}] ${service} ${i}` })))
    )
    await Promise.all(Array.from({ length: workers }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const at = performance.now()
        const answer = await arm.run(next.job, next.service, inputs[next.service]!(next.job))
        told.set(next.job, { service: next.service, fault: next.fault, told: answer, ms: performance.now() - at })
      }
    }))
    await sleep(4500) // let every late write land before counting
    arm.close()
    const truth = await (await fetch(`${url}/__truth`)).json() as any
    const scores = new Map<string, Score>()
    for (const [job, seen] of told) {
      const cell = `${seen.service}|${seen.fault}`
      const score = scores.get(cell) ?? empty()
      scores.set(cell, score)
      score.jobs++
      score.ms.push(seen.ms)
      const card = truth.cards[job]
      const effects = card ? (card.writes > 0 ? 1 : 0) : truth.effects[job] ?? 0
      if (card?.clobbered) score.overwrote++
      else if (effects > 1) score.duplicate++
      else if (seen.told === "unknown") score.asks++
      else if ((seen.told === "done") === (effects === 1)) score.right++
      else score.wrong++
    }
    return { scores, requests: truth.requests as number }
  })

const sum = (scores: Iterable<Score>): Score => {
  const total = empty()
  for (const s of scores) {
    for (const k of ["jobs", "right", "asks", "duplicate", "overwrote", "wrong"] as const) total[k] += s[k]
    total.ms.push(...s.ms)
  }
  return total
}
const line = (label: string, s: Score) =>
  console.log(
    `${label.padEnd(30)} ${String(s.right).padStart(5)}/${String(s.jobs).padEnd(5)} asks ${String(s.asks).padStart(4)}  dup ${
      String(s.duplicate).padStart(4)}  overwrote ${String(s.overwrote).padStart(3)}  wrong ${
      String(s.wrong).padStart(3)}  p50 ${quantile(s.ms, 0.5).toFixed(0).padStart(5)} ms  p95 ${
      quantile(s.ms, 0.95).toFixed(0).padStart(5)} ms`
  )

console.log(`node ${process.version}, ${JOBS} jobs per service and fault, client timeout 200 ms, horizon ${HORIZON} ms`)

console.log("\n1. No faults, all five services, one at a time (requests per write in brackets)")
for (const [name, build] of Object.entries(arms).slice(0, 5)) {
  // The cautious design waits out the horizon on every write, so it gets fewer.
  const jobs = name.endsWith("cautious") ? 6 : 80
  const { requests, scores } = await measure(build, services, ["ok"], jobs, 1)
  line(`${name} [${(requests / (jobs * services.length)).toFixed(2)}]`, sum(scores.values()))
}

const adverse = ["drop-before", "drop-after", "503-before", "503-after", "late:700", "late:1500", "lag:1200", "outage:1500", "throttle", "refuse"]
console.log("\n2. Every fault, all five services")
const kept = new Map<string, Map<string, Score>>()
for (const [name, build] of Object.entries(arms)) {
  const { scores } = await measure(build, services, adverse)
  const { scores: taken } = await measure(build, ["trello"], ["taken-over"])
  for (const [cell, score] of taken) scores.set(cell, score)
  kept.set(name, scores)
  line(name, sum(scores.values()))
}
for (const service of services) {
  console.log(`   ${service}`)
  for (const [name, scores] of kept) {
    line(`     ${name}`.slice(0, 30), sum([...scores].filter(([cell]) => cell.startsWith(`${service}|`)).map(([, s]) => s)))
  }
}
console.log("   cells where a design duplicated, overwrote or misreported")
for (const [name, scores] of kept) {
  const bad = [...scores].filter(([, s]) => s.duplicate + s.overwrote + s.wrong > 0)
  console.log(`     ${name}: ${bad.map(([cell, s]) => `${cell} ${s.duplicate + s.overwrote + s.wrong}/${s.jobs}`).join(", ") || "none"}`)
}

console.log("\n3. How late can a write land? jira-software, duplicates by delay of the lost write")
const delays = [100, 400, 800, 1500, 2200, 3500]
console.log(`   ${"delay after the request, ms".padEnd(30)}${delays.map((d) => String(d).padStart(7)).join("")}`)
for (const name of ["today, retry anyway", "Action.once adapters", "Action.once, cautious", "settled (candidate)", "control: settled, no horizon"]) {
  const { scores } = await measure(arms[name]!, ["jira-software"], delays.map((d) => `late:${d}`))
  console.log(`   ${name.padEnd(30)}${delays.map((d) => {
    const s = scores.get(`jira-software|late:${d}`)!
    return `${s.duplicate}/${s.jobs}`.padStart(7)
  }).join("")}`)
}
