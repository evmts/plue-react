/**
 * What the guarantee costs when nothing goes wrong: the time per step, the
 * bytes it leaves behind, and the code the page downloads.
 *
 *   node bench/cost.mjs [steps] [rounds]
 */
import { gzipSync } from "node:zlib"
import { arms, entries, finish, openArm, quantile, reached, record, start, startsOf } from "./lib/arms.mjs"
import { judge } from "./lib/oracle.mjs"
import { bundle, launch, profile } from "./lib/serve.mjs"

const steps = Number(process.argv[2] ?? 25)
const rounds = Number(process.argv[3] ?? 7)
const directories = Object.fromEntries(arms.map((arm) => [arm, profile(`cost-${arm}`)]))
const all = Object.fromEntries(arms.map((arm) => [arm, { steps: [], rounds: [], grown: [] }]))
const usage = (page) => page.evaluate(() => navigator.storage.estimate().then(({ usage }) => usage))
for (let round = 0; round < rounds; round++) {
  for (const arm of arms) {
    const context = await launch(directories[arm])
    const page = await openArm(context, arm, { steps, trial: round })
    await reached(page)
    const before = await usage(page)
    await start(page, steps)
    const { ok } = await page.evaluate(() => harness.result("run"))
    const starts = await startsOf(page)
    const grown = (await usage(page)) - before
    if (!ok || !judge(await page.evaluate(() => harness.dump()), steps).exact) throw new Error(`${arm} did not do the task`)
    await context.close()
    const each = starts.slice(1).map((at, i) => at - starts[i])
    record({ arm, round, medianStepMs: Math.round(quantile(each, 0.5)), grownKiB: Math.round(grown / 1024) })
    all[arm].steps.push(...each)
    all[arm].rounds.push(Math.round(quantile(each, 0.5)))
    all[arm].grown.push(grown)
  }
}
const minified = await bundle(entries, { minify: true })
finish("cost.json", { steps, rounds }, Object.fromEntries(arms.map((arm) => [arm, {
  stepMs: { median: Math.round(quantile(all[arm].steps, 0.5)), p95: Math.round(quantile(all[arm].steps, 0.95)) },
  medianStepMsOfEachRound: all[arm].rounds,
  storageKiBPerStep: Math.round(quantile(all[arm].grown, 0.5) / steps / 1024),
  workerKiBGzipped: Math.round(gzipSync(minified.get(`/worker-${arm}.js`)).length / 1024)
}])))
