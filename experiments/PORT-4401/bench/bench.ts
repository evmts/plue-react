/**
 * Measures what a wait costs and how fast it ends, for the three designs on
 * the same engines, databases, server and proxy.
 *
 *   node bench/bench.ts idle [parents] [seconds]   what N waiting parents hold and spend
 *   node bench/bench.ts latency [rounds]           one placed child, end to end
 *   node bench/bench.ts crash [rounds]             caller killed mid-wait, child done meanwhile
 */
import { mkdtempSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { join } from "node:path"
import * as Lab from "../src/lab.ts"
import { launch, type Remote } from "../src/process.ts"
import { type Design, designs, type Row } from "../src/world.ts"

const [scenario = "latency", first, second] = process.argv.slice(2)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const spread = (values: ReadonlyArray<number>) =>
  `${median(values).toFixed(0)} (${Math.min(...values).toFixed(0)}-${Math.max(...values).toFixed(0)})`

const open = async (design: Design) => {
  const dir = mkdtempSync(join(tmpdir(), `bench-${design}-`))
  const holder = await launch("holder", join(dir, "holder.sqlite"), "0")
  const net = await Lab.front(holder.port, 60_000)
  const call = () => launch("caller", join(dir, "caller.sqlite"), design, net.url, "{}")
  return { holder, net, call, caller: await call() }
}
type Site = Awaited<ReturnType<typeof open>>
const close = (site: Site) => Promise.all([site.caller.kill(), site.holder.kill(), site.net.close()])

type Seen = (rows: ReadonlyArray<Row>) => boolean
const until = async (side: Remote, done: Seen, everyMs = 5) => {
  while (!done(await side.ask({ do: "rows" }))) await sleep(everyMs)
}
const count = (rows: ReadonlyArray<Row>, status: string) => rows.filter((row) => row.status === status).length

const idle = async (design: Design, parents: number, seconds: number) => {
  const site = await open(design)
  for (let i = 0; i < parents; i++) {
    await site.caller.ask({ do: "start", flow: "Parent", payload: { id: `gate:${i}` }, id: `p${i}` })
  }
  await until(site.holder, (rows) => count(rows, "suspended") === parents, 100)
  await sleep(3_000)
  const before = await site.caller.ask({ do: "stats" })
  const holderBefore = await site.holder.ask({ do: "stats" })
  const [requests, openNow, from] = [site.net.requests, site.net.open, performance.now()]
  await sleep(seconds * 1_000)
  const after = await site.caller.ask({ do: "stats" })
  const holderAfter = await site.holder.ask({ do: "stats" })
  const perMinute = 60_000 / (performance.now() - from)
  const asked = site.net.requests - requests
  const rows: ReadonlyArray<Row> = await site.caller.ask({ do: "rows" })
  const releasing = performance.now()
  for (const row of await site.holder.ask({ do: "rows" }) as ReadonlyArray<Row>) {
    await site.holder.ask({ do: "release", flow: "Remote", id: row.id })
  }
  await until(site.caller, (all) => count(all, "completed") === parents, 50)
  const drainedMs = performance.now() - releasing
  const result = {
    design,
    parents,
    parentsRunning: count(rows, "running"),
    openRequests: openNow,
    requestsPerMinute: Math.round(asked * perMinute),
    callerHeapMB: +(after.heapUsed / 1e6).toFixed(1),
    callerCpuMsPerMinute: Math.round((after.cpuMs - before.cpuMs) * perMinute),
    callerRowsWrittenPerMinute: Math.round((after.rowsWritten - before.rowsWritten) * perMinute),
    holderCpuMsPerMinute: Math.round((holderAfter.cpuMs - holderBefore.cpuMs) * perMinute),
    allReleasedToAllDoneMs: Math.round(drainedMs),
    peakRequests: site.net.peak
  }
  await close(site)
  return result
}

const each = async <A>(rounds: number, one: (design: Design, site: Site, round: number) => Promise<A>, warmUp = 1) => {
  const sites = {} as Record<Design, Site>
  for (const design of designs) sites[design] = await open(design)
  const seen = Object.fromEntries(designs.map((design) => [design, [] as Array<A>])) as Record<Design, Array<A>>
  for (let round = 0; round < rounds + warmUp; round++) {
    for (const design of designs) {
      const value = await one(design, sites[design], round)
      if (round >= warmUp) seen[design].push(value)
    }
  }
  await Promise.all(designs.map((design) => close(sites[design])))
  return seen
}

console.log(`load ${loadavg().map((n) => n.toFixed(1)).join(" ")}, node ${process.version}`)
if (scenario === "idle") {
  for (const design of designs) {
    console.log(JSON.stringify(await idle(design, Number(first ?? 100), Number(second ?? 15))))
  }
} else if (scenario === "latency") {
  const finished = (id: string): Seen => (rows) => rows.some((row) => row.id === id && row.status === "completed")
  const seen = await each(Number(first ?? 10), async (_, site, round) => {
    const from = performance.now()
    await site.caller.ask({ do: "start", flow: "Parent", payload: { id: `ok:${round}` }, id: `ok-${round}` })
    await until(site.caller, finished(`ok-${round}`))
    const quick = performance.now() - from
    await site.caller.ask({ do: "start", flow: "Parent", payload: { id: `gate:${round}` }, id: `gate-${round}` })
    let child: Row | undefined
    await until(site.holder, (rows) => {
      child = rows.find((row) => row.status === "suspended" && row.waiting === "event")
      return child !== undefined
    })
    await sleep(400)
    const released = performance.now()
    await site.holder.ask({ do: "release", flow: "Remote", id: child!.id })
    await until(site.caller, finished(`gate-${round}`))
    return { quick, held: performance.now() - released }
  }, 2)
  for (const design of designs) {
    console.log(JSON.stringify({
      design,
      "quick child, start to parent done, ms": spread(seen[design].map((it) => it.quick)),
      "release to parent done, ms": spread(seen[design].map((it) => it.held)),
      rounds: seen[design].length
    }))
  }
} else if (scenario === "crash") {
  const seen = await each(Number(first ?? 3), async (_, site, round) => {
    const id = `gate-${round}`
    await site.caller.ask({ do: "start", flow: "Parent", payload: { id: `gate:${round}` }, id })
    let child: Row | undefined
    await until(site.holder, (rows) => (child = rows.find((row) => row.status === "suspended")) !== undefined)
    await sleep(500)
    await site.caller.kill()
    await site.holder.ask({ do: "release", flow: "Remote", id: child!.id })
    await until(site.holder, (rows) => rows.every((row) => row.status === "completed"))
    const from = performance.now()
    site.caller = await site.call()
    await until(site.caller, (rows) => rows.some((row) => row.id === id && row.status === "completed"), 50)
    return performance.now() - from
  }, 0)
  for (const design of designs) {
    const rounds = seen[design].length
    console.log(JSON.stringify({ design, "caller restarted to parent done, ms": spread(seen[design]), rounds }))
  }
}
console.log(`load ${loadavg().map((n) => n.toFixed(1)).join(" ")}`)
