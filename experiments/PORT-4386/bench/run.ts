/**
 * Three designs, identical input: `node --import ./register.mjs bench/run.ts [cuts|deaths|silence|overhead ...]`.
 * The provider, each host and the link are separate sockets, and the provider and the hosts separate processes.
 */
import { mkdtempSync } from "node:fs"
import { availableParallelism, cpus, loadavg, tmpdir } from "node:os"
import type { Design, Kind } from "./designs.ts"
import { makeLink } from "./link.ts"
import { measure, type Reading } from "./measure.ts"
import { type Running, spawnHost, spawnScript } from "./processes.ts"

const designs: ReadonlyArray<Design> = ["today", "shared", "log"]
const provider = await spawnScript("provider.ts", [])
const upstream = `http://127.0.0.1:${provider.port}`
const freshDir = () => mkdtempSync(`${tmpdir()}/port-4386-`)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const hostOf = (design: Design, kind: Kind, dir = freshDir(), port?: number) =>
  spawnHost({ design, kind, provider: upstream, dir, port, background: true })
const spent = async (tag: string): Promise<{ calls: number; tokens: number }> =>
  (await fetch(`${upstream}/stats?tag=${tag}`)).json()

const sorted = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)
const at = (values: ReadonlyArray<number>, q: number) =>
  sorted(values)[Math.min(values.length - 1, Math.floor(q * values.length))]!
const sum = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0)
const mean = (values: ReadonlyArray<number>) => sum(values) / values.length
const spread = (values: ReadonlyArray<number>, digits = 0) =>
  `${at(values, 0.5).toFixed(digits)} (${sorted(values)[0]!.toFixed(digits)} to ${at(values, 1).toFixed(digits)})`
const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string | number>>) =>
  console.log([head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n") + "\n")
const load = () => `load ${loadavg()[0]!.toFixed(2)}`

/** Cut times of a Poisson process, the same for every design. */
const schedule = (seed: number, meanMs: number, untilMs: number): Array<number> => {
  let state = seed * 7_919 + 1
  const random = () => (state = state * 48_271 % 2_147_483_647) / 2_147_483_647
  random()
  const cuts: Array<number> = []
  for (let time = 0; Number.isFinite(meanMs);) {
    time -= Math.log(random()) * meanMs
    if (time > untilMs) break
    cuts.push(time)
  }
  return cuts
}

const cuts = async () => {
  const [tokens, rate, calls] = [600, 150, 16]
  const answerMs = tokens / rate * 1_000
  console.log(`### Cut links: ${calls} answers of ${tokens} tokens in ${answerMs / 1_000} s, 100 ms outages, ${load()}`)
  console.log("`today` waits 150 ms before asking again, not its real 1 to 16 s: in its favor.\n")
  const hosts = Object.fromEntries(
    await Promise.all(designs.map(async (design) => [design, await hostOf(design, "anthropic")] as const))
  ) as Record<Design, Running>
  const rows: Array<ReadonlyArray<string | number>> = []
  for (const [round, expected] of [0, 0.5, 1, 2, 4, 8].entries()) {
    for (let turn = 0; turn < 3; turn++) {
      const design = designs[(round + turn) % 3]!
      const readings = await Promise.all(Array.from({ length: calls }, async (_, index) => {
        const tag = `cuts${round}${design}${index}`
        const link = await makeLink(hosts[design].port, {
          cutsAt: schedule(round * 100 + index + 1, answerMs / expected, 60_000),
          downMs: 100
        })
        link.start()
        const reading = await measure({
          design,
          port: link.port,
          modelId: `syn-n${tokens}-r${rate}-t${tag}`,
          id: tag,
          waitMs: 150
        })
        link.close()
        return { ...reading, ...await spent(tag), down: link.bytes.down }
      }))
      const model = 1 - (1 - Math.exp(-expected)) ** 6
      rows.push([
        expected,
        design,
        `${readings.filter(({ whole }) => whole).length}/${calls}` +
        (design === "today" ? ` (theory ${(model * calls).toFixed(1)})` : ""),
        mean(readings.map(({ calls }) => calls)).toFixed(2),
        (sum(readings.map(({ tokens }) => tokens)) / (tokens * calls)).toFixed(2),
        spread(readings.map(({ ms }) => ms / 1_000), 1),
        mean(readings.map(({ restarts }) => restarts)).toFixed(2),
        (at(readings.map(({ down }) => down), 0.5) / 1_024).toFixed(0)
      ])
    }
  }
  table([
    "cuts expected per answer",
    "design",
    "whole answers",
    "provider calls",
    "output tokens paid / needed",
    "seconds, median (range)",
    "restarts shown",
    "KiB down"
  ], rows)
  for (const host of Object.values(hosts)) await host.kill()
}

const deaths = async () => {
  const [tokens, rate, runs] = [600, 200, 5]
  console.log(`### SIGKILL halfway through an answer of ${tokens / rate} s, ${runs} runs each, ${load()}`)
  console.log("Seconds count from the new caller's start when the caller dies, else over the whole call.")
  console.log("`today` waits as it really does.\n")
  const rows: Array<ReadonlyArray<string | number>> = []
  for (const who of ["caller", "host"] as const) {
    for (const kind of ["anthropic", "openai"] as const) {
      for (const design of designs) {
        const readings = await Promise.all(Array.from({ length: runs }, async (_, run) => {
          const tag = `death${who}${kind}${design}${run}`
          const dir = freshDir()
          const modelId = `syn-n${tokens}-r${rate}-t${tag}`
          let host = await hostOf(design, kind, dir)
          let reading: Reading
          if (who === "caller") {
            const first = await spawnScript("caller.ts", [design, String(host.port), modelId, tag])
            while ((await spent(tag)).tokens < tokens / 2) await sleep(20)
            await first.kill()
            reading = await measure({ design, port: host.port, modelId, id: tag })
          } else {
            const answer = measure({ design, port: host.port, modelId, id: tag })
            while ((await spent(tag)).tokens < tokens / 2) await sleep(20)
            await host.kill()
            host = await hostOf(design, kind, dir, host.port)
            reading = await answer
          }
          const cost = await spent(tag)
          await host.kill()
          return { ...reading, ...cost }
        }))
        rows.push([
          who,
          kind,
          design,
          `${readings.filter(({ whole }) => whole).length}/${runs}`,
          mean(readings.map(({ calls }) => calls)).toFixed(1),
          (sum(readings.map(({ tokens }) => tokens)) / (tokens * runs)).toFixed(2),
          mean(readings.map(({ restarts }) => restarts)).toFixed(1),
          spread(readings.map(({ ms }) => ms / 1_000), 1)
        ])
      }
    }
  }
  table([
    "killed",
    "provider",
    "design",
    "whole answers",
    "provider calls",
    "output tokens paid / needed",
    "restarts shown",
    "seconds"
  ], rows)
}

const silence = async () => {
  const [tokens, rate] = [600, 200]
  console.log(`### A link that goes silent halfway through a 3 s answer without closing, seen for 20 s, ${load()}\n`)
  const rows = await Promise.all(designs.map(async (design) => {
    const host = await hostOf(design, "anthropic")
    const link = await makeLink(host.port, { silentAt: 1_500 })
    link.start()
    const tag = `silent${design}`
    const modelId = `syn-n${tokens}-r${rate}-t${tag}`
    const reading = await measure({ design, port: link.port, modelId, id: tag, giveUpMs: 20_000 })
    link.close()
    await host.kill()
    return [
      design,
      reading.whole ? "yes" : "no, still waiting",
      (reading.ms / 1_000).toFixed(1),
      (reading.stallMs / 1_000).toFixed(1),
      (await spent(tag)).calls
    ]
  }))
  table(["design", "whole answer", "seconds", "longest wait, s", "provider calls"], rows)
}

const overhead = async () => {
  const rounds = 9
  const hosts = Object.fromEntries(
    await Promise.all(designs.map(async (design) => [design, await hostOf(design, "anthropic")] as const))
  ) as Record<Design, Running>
  const usage = async (design: Design): Promise<{ rss: number; cpu: { user: number; system: number } }> =>
    (await fetch(`http://127.0.0.1:${hosts[design].port}/memory`)).json()
  type Row = { first: number; p50: number; p99: number; cpu: number; rate: number }
  const all: Record<Design, Array<Row>> = { today: [], shared: [], log: [] }
  const before = load()
  for (let round = -1; round < rounds; round++) {
    for (let turn = 0; turn < 3; turn++) {
      const design = designs[(round + 1 + turn) % 3]!
      const { port } = hosts[design]
      const name = `over${design}${round + 1}`
      const cpu = async () => {
        const { cpu } = await usage(design)
        return (cpu.user + cpu.system) / 1_000
      }
      const cpuBefore = await cpu()
      const paced = await Promise.all(Array.from({ length: 32 }, (_, index) =>
        measure({ design, port, modelId: "syn-n200-r50", id: `${name}p${index}` })))
      const cpuAfter = await cpu()
      const flat = await measure({ design, port, modelId: "syn-n20000-r0", id: `${name}f` })
      if (![...paced, flat].every(({ whole }) => whole)) throw new Error(`${design} lost a token without a fault`)
      // Round -1 warms every process up.
      if (round < 0) continue
      const delays = paced.flatMap(({ delays }) => delays)
      all[design].push({
        first: at(paced.map(({ firstMs }) => firstMs), 0.5),
        p50: at(delays, 0.5),
        p99: at(delays, 0.99),
        cpu: (cpuAfter - cpuBefore) / (32 * 200) * 1_000,
        rate: 20_000 / flat.ms
      })
    }
  }
  console.log("### No faults: 32 answers at once at 50 tokens/s, then one of 20,000 tokens flat out")
  console.log(`${rounds} rounds, ${before}\n`)
  const rows = await Promise.all(designs.map(async (design) => {
    const of = (key: keyof Row) => all[design].map((row) => row[key])
    return [
      design,
      spread(of("first"), 1),
      spread(of("p50"), 2),
      spread(all[design].map(({ p50 }, round) => p50 - all.today[round]!.p50), 2),
      spread(of("p99"), 1),
      spread(of("cpu")),
      spread(of("rate"), 1),
      ((await usage(design)).rss / 2 ** 20).toFixed(0)
    ]
  }))
  table([
    "design",
    "first token, ms",
    "provider to caller per token, p50 ms",
    "of that, over today in the same round",
    "p99 ms",
    "host CPU per token, µs",
    "flat out, tokens/ms",
    "host MiB after"
  ], rows)
  for (const host of Object.values(hosts)) await host.kill()
}

const parts = { cuts, deaths, silence, overhead }
const wanted = process.argv.slice(2) as Array<keyof typeof parts>
console.log(`Node ${process.version}, ${cpus()[0]!.model}, ${availableParallelism()} cores, median (min to max)\n`)
for (const name of wanted.length === 0 ? Object.keys(parts) as Array<keyof typeof parts> : wanted) await parts[name]()
await provider.kill()
process.exit(0)
