/**
 * Runs the comparison in a real browser.
 *
 *   node bench/run.ts bench [--rows 1000,10000] [--rounds 5] [--slow 4] [--arms frame,live]
 *   node bench/run.ts adverse
 *   node bench/run.ts demo --out demo.html
 */
import { readFileSync, writeFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { base, browser, bundle } from "./base.ts"
import { limits } from "../src/program.ts"
import { now } from "./rows.ts"
import { watch } from "./watch.ts"

/** The sides, in the order they run. */
export const arms = ["component", "realm", "frame", "live"] as const
export type ArmName = (typeof arms)[number]

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

const built = new Map<ArmName, Promise<{ readonly script: string; readonly styles: string }>>()

/** One side's page script: the driver, the side, and what the side needs beside it. */
export const pageOf = (name: ArmName) => {
  const known = built.get(name)
  if (known !== undefined) return known
  const file = name === "component" || name === "realm" ? `${name}.tsx` : `${name}.ts`
  const page = (async () => {
    const { script, styles } = await bundle(`import "./bench/arms/${file}"; import "./bench/page.ts"`, {
      format: "iife"
    })
    const beside =
      name === "frame"
        ? { frameApp: (await bundle(`import "./bench/arms/frame-app.tsx"`, { format: "iife" })).script }
        : name === "realm"
          ? { realmView: read("./arms/realm-view.tsx") }
          : {}
    const before = Object.entries(beside)
      .map(([key, value]) => `globalThis.${key}=${JSON.stringify(value)};`)
      .join("")
    return { script: before + script, styles }
  })()
  built.set(name, page)
  return page
}

/** Opens a side in its own page. */
export const openPage = async (
  chrome: Awaited<ReturnType<typeof browser>>,
  name: ArmName,
  options: {
    readonly limits?: object
    readonly manifest?: object
    readonly dark?: boolean
    readonly locale?: string
  } = {}
) => {
  const { script, styles } = await pageOf(name)
  const context = await chrome.newContext({
    viewport: { width: 1280, height: 800 },
    locale: options.locale ?? "en-US",
    timezoneId: "UTC",
    colorScheme: options.dark === true ? "dark" : "light"
  })
  const page = await context.newPage()
  const errors: Array<string> = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript(watch)
  // Every side draws the same instant.
  await page.addInitScript((at) => void (Date.now = () => at), now)
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname
    return path === "/page.js"
      ? route.fulfill({ contentType: "text/javascript; charset=utf-8", body: script })
      : route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html lang="en"><head><title>PORT-4388</title><style>${styles}
          :root { color-scheme: light dark } body { margin: 0; padding: 16px; height: 100vh; box-sizing: border-box }
          #app { height: 100% }</style></head><body><main id="app"></main>
          <script>globalThis.realmLimits = ${JSON.stringify(options.limits ?? null)} ?? undefined
          globalThis.manifest = ${JSON.stringify(options.manifest ?? null)}</script>
          <script src="/page.js"></script></body></html>`
        })
  })
  await page.goto("http://bench.test/")
  return { page, errors, close: () => context.close() }
}

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}

const quantile = (values: ReadonlyArray<number>, at: number): number =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * at))]!

interface Sample {
  readonly arm: ArmName
  readonly task: string
  readonly ms: Array<number>
  readonly stall: Array<number>
  failed: number
}

/** Runs every side over `rows` rows, `rounds` times, and prints the table. */
const benchAt = async (
  chrome: Awaited<ReturnType<typeof browser>>,
  rows: number,
  rounds: number,
  slow: number,
  names: ReadonlyArray<ArmName>
): Promise<void> => {
  // The realm's shipped bounds stop it near 550 rows. Raised, it shows what it would cost.
  const bounds = { propsBytes: 2 ** 28, memoryBytes: 2 ** 30, renderMs: 60_000, steps: 1e9 }
  const samples = new Map<string, Sample>()
  const note = (arm: ArmName, task: string, result: { ms?: number | undefined; stall: number }): void => {
    const id = `${task},${arm}`
    const sample = samples.get(id) ?? { arm, task, ms: [], stall: [], failed: 0 }
    samples.set(id, sample)
    if (result.ms === undefined) sample.failed += 1
    else sample.ms.push(result.ms)
    sample.stall.push(result.stall)
  }
  const elements = new Map<ArmName, number>()
  const load = loadavg()[0]!
  for (let round = 0; round < rounds; round++) {
    // Sides take turns within a round, in an order that turns too, so a busy moment falls on no side alone.
    for (const name of [...names.slice(round % names.length), ...names.slice(0, round % names.length)]) {
      const { close, page } = await openPage(chrome, name, { limits: bounds })
      const devtools = await page.context().newCDPSession(page)
      await devtools.send("Emulation.setCPUThrottlingRate", { rate: slow })
      const opened = await page.evaluate((count) => bench.open(count), rows)
      note(name, "open", opened)
      if (opened.ms !== undefined) {
        elements.set(name, await page.evaluate(() => document.getElementsByTagName("*").length))
        const heavy = name === "realm" || (name === "component" && rows > 5000)
        for (let index = 0; index < (heavy ? 2 : 10); index++) {
          note(name, "1 change", await page.evaluate(() => bench.change(1)))
        }
        if (rows > 1000) note(name, "1,000 changes", await page.evaluate(() => bench.change(1000)))
        // The first-party view has no search.
        if (name !== "component") note(name, "search", await page.evaluate(() => bench.search()))
      }
      await close()
    }
  }
  const machine = `${cpus().length} × ${cpus()[0]!.model}, load ${load.toFixed(1)} to ${loadavg()[0]!.toFixed(1)}`
  console.log(`${rows} rows, chrome ${chrome.version()}, ${machine}, cpu ÷${slow}`)
  console.log("| task | side | p50 ms | p95 ms | worst stall ms | n | failed |")
  console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
  const show = (value: number | undefined): string => (value === undefined ? "-" : value.toFixed(1))
  for (const { arm, failed, ms, stall, task } of [...samples.values()].sort(
    (a, b) => a.task.localeCompare(b.task) || arms.indexOf(a.arm) - arms.indexOf(b.arm)
  )) {
    const times = ms.length === 0 ? [undefined, undefined] : [quantile(ms, 0.5), quantile(ms, 0.95)]
    const cells = [task, arm, ...times.map(show), show(Math.max(...stall)), ms.length, failed]
    console.log(`| ${cells.join(" | ")} |`)
  }
  console.log(`elements in the page: ${[...elements].map(([name, count]) => `${name} ${count}`).join(", ")}\n`)
}

const bench = async (): Promise<void> => {
  const chrome = await browser()
  const names = (flag("arms") ?? arms.join(",")).split(",") as ReadonlyArray<ArmName>
  for (const rows of (flag("rows") ?? "1000,10000").split(",").map(Number)) {
    await benchAt(chrome, rows, Number(flag("rounds") ?? 5), Number(flag("slow") ?? 1), names)
  }
  await chrome.close()
}

/**
 * As heavy a list as the loader and `check` admit together: most bounds at
 * their limits, and every template but the last one failing.
 */
const heaviest = (): object => {
  const manifest = JSON.parse(read("../demo/fleet.plugin.json"))
  const program = manifest.contributes.views[0].render.blocks[0]
  const missing = `${"{contextTokens|tokens}{lastEventAt|ago}".repeat(2)}{reason}`
  program.columns = Array.from({ length: limits.columns }, (_, index) => ({
    label: `Column ${index}`,
    text: [...Array(limits.templates - 1).fill(missing), "{title}"],
    tone: "state",
    sort: "title"
  }))
  const clause = { field: "agent", not: Array.from({ length: 8 }, (_, index) => `nobody-${index}`) }
  program.where = Array(limits.clauses).fill(clause)
  program.counts = Array(limits.counts).fill({ label: "all", where: [clause], sum: "generation" })
  program.filters = ["state", "agent", "runner", "accountLabel", "title", "number"].map((field) => ({
    field,
    label: field
  }))
  program.search = ["title", "agent", "runner", "number", "key", "repoId", "queuedAt", "lastEventAt"]
  program.sort = ["generation", "title", "runner", "queuedAt"].map((by) => ({ by }))
  return manifest
}

/** What a view does when it is broken, too big or as heavy as it may be, and to a person mid-list as rows move. */
const adverse = async (): Promise<void> => {
  const chrome = await browser()
  console.log("A plugin's code loops forever: the page's longest stall in the 5 s after")
  for (const name of ["realm", "frame"] as const) {
    const { close, page } = await openPage(chrome, name)
    await page.evaluate(() => bench.open(100))
    const stall = await page.evaluate(() => bench.hang(5000))
    const after = await page.evaluate(() => bench.change(1, 3000))
    console.log(
      `  ${name}: ${stall.toFixed(0)} ms; the next change ${after.ms === undefined ? "never shows" : "shows"}`
    )
    await close()
  }
  console.log("A view over more rows, at the realm's shipped bounds")
  for (const rows of [100, 500, 600, 1000]) {
    const { close, page } = await openPage(chrome, "realm")
    const { ms } = await page.evaluate((count) => bench.open(count, 5000), rows)
    const failure = await page.evaluate(() => realmRenders.find((render) => render.failure !== undefined)?.failure)
    console.log(`  ${rows} rows: ${ms === undefined ? `draws nothing (${failure})` : `${ms.toFixed(0)} ms`}`)
    await close()
  }
  console.log("A person is on a row while 100 snapshots of 20 changes each move 1,000 rows")
  for (const name of ["component", "live"] as const) {
    const { close, page } = await openPage(chrome, name)
    await page.evaluate(() => bench.open(1000))
    const held = await page.evaluate(async () => {
      const scroll = document.querySelector(".live-scroll") ?? document.scrollingElement!
      scroll.scrollTop = 7200
      await new Promise((resolve) => setTimeout(resolve, 100))
      const middle = document.elementFromPoint(400, 400)!.closest("tbody tr, .live-body > .live-row")!
      // The nearest numbered run: in the first-party view only those have a link to focus.
      let row = middle
      while (!/^T\d/.test(row.firstElementChild!.textContent!)) row = row.nextElementSibling!
      const target = row.querySelector<HTMLElement>("a") ?? (row as HTMLElement)
      return bench.hold(target, row.firstElementChild!.textContent!, 100)
    })
    console.log(
      `  ${name}: strayed ${held.furthest.toFixed(0)} px at most, ` +
        `${held.gone === undefined ? "never left the screen" : `left the screen at snapshot ${held.gone}`}, ` +
        `lost the focus ${held.lost} times`
    )
    await close()
  }
  console.log("The heaviest list the check admits, over 10,000 rows")
  const { close, page } = await openPage(chrome, "live", { manifest: heaviest() })
  await page.evaluate(() => bench.open(10_000, 1))
  const stalls = await page.evaluate(async () => {
    const all: Array<number> = []
    for (let index = 0; index < 20; index++) {
      const from = performance.now()
      bench.tick(1)
      document.documentElement.getBoundingClientRect()
      all.push(performance.now() - from)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return all
  })
  console.log(`  1 change: p50 ${quantile(stalls, 0.5).toFixed(1)} ms, worst ${Math.max(...stalls).toFixed(1)} ms`)
  await close()
  await chrome.close()
}

/** One file that opens in any browser: the plugin over 100,000 runs, five of them changing every second. */
const demo = async (): Promise<void> => {
  const { script } = await pageOf("live")
  const out = flag("out")
  if (out === undefined) throw new Error("demo needs --out <file.html>")
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fleet, a plugin as data</title>` +
    `<style>:root{color-scheme:light dark}body{margin:0;padding:16px;height:100vh;box-sizing:border-box}#app{height:100%}` +
    `</style></head><body><main id="app"></main><script>${script.replaceAll("</script", "<\\/script")}</script>` +
    `<script>bench.open(100000);setInterval(()=>bench.tick(5),1000)</script></body></html>`
  writeFileSync(out, html)
  console.log(`${out}: ${(html.length / 1024).toFixed(0)} KB, from ${base}`)
}

if (import.meta.filename === process.argv[1]) {
  if (process.argv[2] === "demo") await demo()
  else if (process.argv[2] === "adverse") await adverse()
  else await bench()
}
