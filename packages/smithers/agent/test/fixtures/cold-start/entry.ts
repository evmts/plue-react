/**
 * One cold process: load the agent, build its services, run a cell.
 *
 * Nothing but types is imported statically, so the first line runs before any
 * package code is loaded and the import below holds all of it. The process
 * writes one line when its first cell settles, for the parent to time from
 * outside, and its receipt as the last.
 */
import type { Receipt, Wasm } from "./receipt.ts"

const bootMs = performance.now()
const boot = process.memoryUsage.rss()

// Counts, and forwards untouched. A runtime rebuilt for each run or cell is
// slower by a few milliseconds, which a loaded machine hides; the count is exact.
const counts = { compile: 0, instantiate: 0 }
for (const name of ["compile", "instantiate"] as const) {
  const forward = WebAssembly[name] as (...args: ReadonlyArray<unknown>) => unknown
  Object.defineProperty(WebAssembly, name, {
    configurable: true,
    writable: true,
    value: (...args: ReadonlyArray<unknown>) => {
      counts[name]++
      return forward(...args)
    }
  })
}
let read = { ...counts }
const since = (): Wasm => {
  const before = read
  read = { ...counts }
  return { compile: read.compile - before.compile, instantiate: read.instantiate - before.instantiate }
}

const [coldCells, warmCells] = process.argv.slice(2).map(Number)
if (coldCells === undefined || warmCells === undefined) throw new Error("expected the cells of a cold and a warm run")

const importing = performance.now()
const { openHost } = await import("./host.ts")
const importMs = performance.now() - importing
const imported = process.memoryUsage.rss()
since()

const building = performance.now()
const host = await openHost()
const servicesMs = performance.now() - building
const services = process.memoryUsage.rss()
const servicesWasm = since()

let firstCell = 0
const cold = await host.run("cold", coldCells, () => {
  if (firstCell !== 0) return
  process.stdout.write("first-cell\n")
  firstCell = process.memoryUsage.rss()
})
const coldWasm = since()
const reused = await host.run("reused", warmCells)
const reusedWasm = since()
await host.close()

const rebuilding = performance.now()
const again = await openHost()
const rebuiltServicesMs = performance.now() - rebuilding
const rebuiltServicesWasm = since()
const rebuilt = await again.run("rebuilt", warmCells)
const rebuiltWasm = since()
await again.close()

const receipt: Receipt = {
  bootMs,
  importMs,
  servicesMs,
  cold,
  reused,
  rebuiltServicesMs,
  rebuilt,
  wasm: {
    services: servicesWasm,
    cold: coldWasm,
    reused: reusedWasm,
    rebuiltServices: rebuiltServicesWasm,
    rebuilt: rebuiltWasm
  },
  // `maxRSS` is in kilobytes on every platform Node reports it for.
  rssBytes: { boot, imported, services, firstCell, peak: process.resourceUsage().maxRSS * 1024 }
}
process.stdout.write(JSON.stringify(receipt) + "\n")
