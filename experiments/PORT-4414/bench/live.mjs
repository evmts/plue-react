/**
 * The person's side of an agent at work: a second tab already open on the
 * project while the leader's worker, or the tab itself, changes files.
 *
 *   node bench/live.mjs [writes per kind]
 */
import { arms, finish, openArm, quantile, reached, wait } from "./lib/arms.mjs"
import { launch, profile } from "./lib/serve.mjs"

const writes = Number(process.argv[2] ?? 20)
const patience = 2000
/** Files each side creates while the other does too. */
const both = 100
const kinds = { "edits of a file the tab has read": () => "/repo/src/index.ts", "new files": (i) => `/repo/new/n${i}.txt` }

/** Polls `path` in `page` until it holds `text`; the milliseconds since `from` on the machine's clock, or null. */
const seen = (page, path, text, from) =>
  page.evaluate(async ([path, text, from, patience]) => {
    while (Date.now() - from < patience) {
      if ((await harness.read(path).catch(() => undefined)) === text) return Date.now() - from
      await new Promise((done) => setTimeout(done, 4))
    }
    return null
  }, [path, text, from, patience])

const summary = {}
for (const arm of arms) {
  const context = await launch(profile(`live-${arm}`))
  const query = { steps: 5, trial: "live" }
  const leader = await openArm(context, arm, query)
  await reached(leader)
  const viewer = await openArm(context, arm, query)
  await viewer.evaluate(() => harness.read("/repo/src/index.ts"))
  await viewer.evaluate(() => harness.watch("/repo"))
  await wait(200)
  const visible = {}
  for (const [kind, pathOf] of Object.entries(kinds)) {
    const delays = []
    for (let i = 0; i < writes; i++) {
      const [path, text] = [pathOf(i), `${kind} ${i} ${"x".repeat(200)}`]
      const from = await leader.evaluate(async ([path, text]) => {
        const from = Date.now()
        await harness.inWorker([[path, text]])
        return from
      }, [path, text])
      delays.push(await seen(viewer, path, text, from))
    }
    const arrived = delays.filter((delay) => delay !== null)
    visible[kind] = { writes, seen: arrived.length, medianMs: quantile(arrived, 0.5), p95Ms: quantile(arrived, 0.95) }
  }
  const watch = await viewer.evaluate(() => ({ eventsHeard: heard.length, refused: refused[0]?.slice(0, 120) }))

  // Both sides create their own files at once, in a directory each has seen since it opened; then every tab
  // closes and a fresh one counts what is left.
  const files = (side) => Array.from({ length: both }, (_, i) => [`/repo/src/${side}${i}.txt`, `${side} ${i}`])
  const [, refusedToPerson] = await Promise.all([
    leader.evaluate((list) => harness.inWorker(list), files("agent")),
    viewer.evaluate(async (list) => {
      let refused = 0
      for (const [path, text] of list) await harness.write(path, text).catch(() => refused++)
      return refused
    }, files("person"))
  ])
  await wait(300)
  await leader.close()
  await viewer.close()
  const fresh = await openArm(context, arm, query)
  const intact = (list) =>
    fresh.evaluate(async (list) => {
      let intact = 0
      for (const [path, text] of list) if ((await harness.read(path).catch(() => undefined)) === text) intact++
      return intact
    }, list)
  const left = { agent: await intact(files("agent")), person: await intact(files("person")) }
  await context.close()
  summary[arm] = { visible, watch, bothWrite: { each: both, refusedToPerson, intactAfterReopening: left } }
}
finish("live.json", { patienceMs: patience }, summary)
