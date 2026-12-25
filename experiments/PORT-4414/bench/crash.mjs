/**
 * Kills the whole browser with SIGKILL while an agent edits files, opens it
 * again, lets the engine finish, and compares the project byte for byte with
 * the one in which every edit landed exactly once.
 *
 *   node bench/crash.mjs points           every crash point of every kind of edit
 *   node bench/crash.mjs random 40        40 kills at seeded random moments of random edits
 *   node bench/crash.mjs reload 40        the same moments, but the person presses reload
 */
import { prng } from "./app/project.ts"
import { address, arms, finish, openArm, reached, record, start, startsOf, wait } from "./lib/arms.mjs"
import { judge } from "./lib/oracle.mjs"
import { kill, launch, profile } from "./lib/serve.mjs"

const mode = process.argv[2] ?? "points"
const trials = Number(process.argv[3] ?? 40)
const steps = mode === "points" ? 5 : 10

const trial = async (arm, directory, id, { after, edit, hold, reload }) => {
  const query = { steps, trial: id }
  let context = await launch(directory)
  let page = await openArm(context, arm, hold ? { ...query, hold } : query)
  await reached(page)
  await start(page, steps)
  let last
  if (hold) {
    const [point, index] = hold.split(":")
    await reached(page, point, Number(index))
    // The step is stopped for good at this point; give queued writes a moment, as a real pause would.
    await wait(100)
  } else if (edit !== undefined) {
    await reached(page, "start", edit)
    await wait(after)
    last = await page.evaluate(() => harness.phases.at(-1)).then(({ index, point }) => `${point}:${index}`)
  }
  if (reload) {
    await page.goto(address(arm, query))
    await page.waitForFunction(() => "harness" in globalThis)
  } else if (hold || edit !== undefined) {
    await kill(context)
    context = await launch(directory)
    page = await openArm(context, arm, query)
  }
  const { ok, value } = await Promise.race([
    page.evaluate(() => harness.result("run")),
    wait(40000).then(() => ({ ok: false, value: "no result in 40 s" }))
  ])
  // A tree that cannot be read is as wrong as one with other bytes.
  const files = await Promise.race([page.evaluate(() => harness.dump()).catch(() => ({})), wait(20000).then(() => ({}))])
  const starts = await startsOf(page)
  await context.close()
  return { last, ...judge(files, steps), ok, value: ok ? undefined : value.slice(0, 90), starts }
}

const next = prng(4414)
const moments = Array.from({ length: trials }, () => ({ edit: next() % steps, fraction: next() / 2 ** 32 }))
const points = { today: ["start", "mid", "done"], sabotage: ["committed"] }
const summary = {}
for (const arm of arms) {
  const directory = profile(`crash-${mode}-${arm}`)
  // Undisturbed first: the control that this arm can do the task at all, and how long its steps take.
  const control = await trial(arm, directory, "control", {})
  if (!control.exact || !control.ok) throw new Error(`${arm} cannot do the task undisturbed: ${JSON.stringify(control)}`)
  const stepMs = (control.starts.at(-1) - control.starts[0]) / (steps - 1)
  const crashes = mode === "points"
    ? [0, 1, 2, 3, 4].flatMap((i) =>
      (points[arm] ?? ["start", "mid", "done", "committed"]).map((point) => ({ hold: `${point}:${i}` })))
    : moments.map(({ edit, fraction }) => ({ edit, after: Math.round(fraction * stepMs), reload: mode === "reload" }))
  const mine = []
  for (const [index, crash] of crashes.entries()) {
    const { starts: _, ...outcome } = await trial(arm, directory, String(index), crash)
    mine.push(record({ arm, ...crash, ...outcome }))
  }
  summary[arm] = {
    trials: mine.length,
    undisturbedStepMs: Math.round(stepMs),
    exact: mine.filter((row) => row.ok && row.exact).length,
    runFailedForGood: mine.filter((row) => !row.ok).length,
    reportedSuccessButWrong: mine.filter((row) => row.ok && !row.exact).length,
    appliedAnEditTwice: mine.filter((row) => row.twice > 0).length
  }
}
finish(`crash-${mode}${process.env.SUFFIX ?? ""}.json`, { mode, steps }, summary)
