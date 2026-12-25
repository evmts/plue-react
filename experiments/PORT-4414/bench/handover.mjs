/**
 * The tab that leads closes in the middle of a run. The other tab's watch must
 * still hear every change once and in order, its own edits sent across the
 * handover must land once, and the run must finish exactly. Today's arm has no
 * watch and no way to send a tab's edit to the leader, so it is not run here.
 *
 *   ARMS=journal,workspace node bench/handover.mjs [handovers]
 */
import { arms, finish, openArm, reached, record, start, wait } from "./lib/arms.mjs"
import { expected, judge } from "./lib/oracle.mjs"
import { launch, profile } from "./lib/serve.mjs"

const handovers = Number(process.argv[2] ?? 10)
const steps = 10
const before = expected(steps, 0)
/** Every path the task creates or changes. */
const touched = [...expected(steps)].filter(([path, text]) => before.get(path) !== text).map(([path]) => path)
const own = "/repo/person.txt"
const summary = {}
for (const arm of arms) {
  const context = await launch(profile(`handover-${arm}`))
  const mine = []
  for (let trial = 0; trial < handovers; trial++) {
    const closedIn = trial % (steps - 1)
    const leader = await openArm(context, arm, { steps, trial })
    await reached(leader)
    const viewer = await openArm(context, arm, { steps, trial })
    await viewer.evaluate(() => harness.watch("/repo"))
    // One change first, so the watch has a place in history to resume from.
    await viewer.evaluate((own) => harness.write(own, "0"), own)
    await start(viewer, steps)
    await reached(viewer, "start", closedIn)
    const edits = viewer.evaluate(async (own) => {
      for (let n = 1; n <= 10; n++) await harness.append(own, `,${n}`)
      return true
    }, own)
    await leader.close({ runBeforeUnload: false })
    const { ok } = await Promise.race([viewer.evaluate(() => harness.result("run")), wait(60000).then(() => ({ ok: false }))])
    const answered = await Promise.race([edits, wait(20000).then(() => false)])
    await wait(300)
    const files = await viewer.evaluate(() => harness.dump())
    const person = files[own]
    delete files[own]
    const heard = await viewer.evaluate(() => globalThis.heard.map(({ path, tag }) => `${tag} ${path}`))
    // The workspace keeps its history, so what the watch heard can be compared with what happened.
    const happened = arm !== "workspace" ? undefined : await viewer.evaluate(async (own) => {
      const commits = await harness.log(0)
      const names = { create: "Create", update: "Update", remove: "Remove" }
      return commits.slice(commits.findIndex(({ changes }) => changes.some(([, path]) => path === own)))
        .flatMap(({ changes }) => changes.map(([kind, path]) => `${names[kind]} ${path}`))
    }, own)
    mine.push(record({
      arm,
      closedIn,
      ok,
      answered,
      ...judge(files, steps),
      editsOnce: person === "0,1,2,3,4,5,6,7,8,9,10",
      neverHeardOf: touched.filter((path) => !heard.some((event) => event.endsWith(` ${path}`))).length,
      watchIsHistory: happened && JSON.stringify(happened) === JSON.stringify(heard)
    }))
    await viewer.close()
  }
  await context.close()
  summary[arm] = {
    handovers: mine.length,
    runExact: mine.filter((row) => row.ok && row.exact).length,
    personsEditsLandedOnce: mine.filter((row) => row.answered && row.editsOnce).length,
    heardOfEveryPath: mine.filter((row) => row.neverHeardOf === 0).length,
    watchIsHistory: arm === "workspace" ? mine.filter((row) => row.watchIsHistory).length : "no history to compare with"
  }
}
finish("handover.json", { steps }, summary)
