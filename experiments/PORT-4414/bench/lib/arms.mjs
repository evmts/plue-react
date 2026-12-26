/** What every benchmark needs of the arms it compares. `ARMS=today,journal,workspace` chooses them. */
import { open, save, serve } from "./serve.mjs"

export const arms = (process.env.ARMS ?? "today,journal,workspace").split(",")
/** `sabotage` is the candidate's worker with its receipts out of reach. */
export const entries = {
  page: "bench/app/page.ts",
  ...Object.fromEntries(arms.map((arm) => [`worker-${arm}`, `bench/app/worker-${arm === "sabotage" ? "workspace" : arm}.ts`]))
}
const server = await serve(entries)

/** The page's address for one trial of `arm`. The journal arm mounts ZenFS without its preload. */
export const address = (arm, query) =>
  `${server.origin}/?${new URLSearchParams({ arm, ...(arm === "journal" ? { mirror: 0 } : {}), ...query })}`

const log = process.env.LOG ? (line) => console.log(line.slice(0, 300)) : undefined
export const openArm = (context, arm, query) => open(context, address(arm, query), log)
export const wait = (ms) => new Promise((done) => setTimeout(done, ms))

/** Waits until edit `index` reported `point`; without one, until the worker leads and its files are open. */
export const reached = (page, point = "ready", index = -1) =>
  page.waitForFunction(
    ([point, index]) => harness.phases.some((phase) => phase.point === point && phase.index === index),
    [point, index],
    { timeout: 120000, polling: 2 }
  )
export const start = (page, steps) => page.evaluate((steps) => harness.start("run", steps), steps)
/** When each step began, on the page's clock. */
export const startsOf = (page) =>
  page.evaluate(() => harness.phases.filter((phase) => phase.point === "start").map((phase) => phase.at))

/** `values` in order, with the one at fraction `p`. */
export const quantile = (values, p) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
export const spread = (values) => ({
  median: Math.round(quantile(values, 0.5)),
  min: Math.round(Math.min(...values)),
  max: Math.round(Math.max(...values))
})

export const rows = []
/** Keeps one trial. */
export const record = (row) => {
  rows.push({ ...row, ...(row.wrong ? { wrong: row.wrong.length, first: row.wrong[0] } : {}) })
  if (process.env.VERBOSE) console.log(JSON.stringify(rows.at(-1)))
  return row
}
/** Prints and saves what the trials add up to, with each one that did not end exactly, and stops serving. */
export const finish = (name, conditions, summary) => {
  for (const [arm, line] of Object.entries(summary)) console.log(arm, JSON.stringify(line))
  console.log(save(name, { ...conditions, summary }, rows.filter((row) => row.exact === false || row.ok === false)))
  server.close()
}
