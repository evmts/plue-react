/**
 * Opening a project that is already there: a cold browser, then the time until
 * the person's tab reads one file and until the engine's worker can take a
 * step, and the memory the page's process holds afterwards.
 *
 *   node bench/scale.mjs [files] [cold opens]
 */
import { readFileSync } from "node:fs"
import { prng, text } from "./app/project.ts"
import { address, arms, finish, openArm, reached, record, rows, spread, wait } from "./lib/arms.mjs"
import { launch, profile } from "./lib/serve.mjs"

const count = Number(process.argv[2] ?? 2000)
const opens = Number(process.argv[3] ?? 7)
const query = { steps: 0, trial: "scale" }

/** 4 KiB of text per file, forty to a directory; the same files for every arm. */
const files = Array.from({ length: count }, (_, i) => [`/repo/d${Math.floor(i / 40)}/f${i}.txt`, text(prng(i + 1), 4096)])
const [probe, content] = files[Math.floor(count / 2)]

/** Proportional memory of the browser's renderer processes, in MiB. */
const memory = async (context) => {
  const session = await context.browser().newBrowserCDPSession()
  const { processInfo } = await session.send("SystemInfo.getProcessInfo")
  const kilobytes = processInfo.filter((entry) => entry.type === "renderer").map(({ id }) =>
    Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${id}/smaps_rollup`, "utf8"))[1])
  )
  return kilobytes.reduce((a, b) => a + b, 0) / 1024
}

const directories = {}
const imported = {}
for (const arm of arms) {
  const context = await launch(directories[arm] = profile(`scale-${arm}`))
  const page = await openArm(context, arm, query)
  await reached(page)
  let ms = 0
  for (let at = 0; at < count; at += 500) ms += await page.evaluate((list) => harness.inWorker(list), files.slice(at, at + 500))
  const stored = await page.evaluate(() => navigator.storage.estimate().then(({ usage }) => usage / 2 ** 20))
  imported[arm] = { importMs: Math.round(ms), storedMiB: Math.round(stored * 10) / 10 }
  await context.close()
}
// Interleaved, so a busy moment on this shared machine falls on every arm.
for (let round = 0; round < opens; round++) {
  for (const arm of arms) {
    const context = await launch(directories[arm])
    const page = await context.newPage()
    await page.goto(address(arm, query))
    await page.waitForFunction(() => "harness" in globalThis, undefined, { polling: 5 })
    const read = await page.evaluate(async (path) => ({ text: await harness.read(path), ms: performance.now() }), probe)
    if (read.text !== content) throw new Error(`${arm} read the wrong bytes`)
    await reached(page)
    const workerMs = await page.evaluate(() => harness.phases.find((phase) => phase.point === "ready").at)
    const listing = await page.evaluate(() => harness.list("/repo"))
    if (listing.length !== Math.ceil(count / 40)) throw new Error(`${arm} lists ${listing.length} directories`)
    await wait(300)
    const row = { arm, round, firstReadMs: read.ms, workerReadyMs: workerMs, memoryMiB: await memory(context) }
    record(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "number" ? Math.round(value) : value])))
    await context.close()
  }
}
finish(`scale-${count}.json`, { files: count, bytesPerFile: 4096, opens }, Object.fromEntries(arms.map((arm) => {
  const of = (key) => spread(rows.filter((row) => row.arm === arm).map((row) => row[key]))
  return [arm, { firstReadMs: of("firstReadMs"), workerReadyMs: of("workerReadyMs"), memoryMiB: of("memoryMiB"), ...imported[arm] }]
})))
