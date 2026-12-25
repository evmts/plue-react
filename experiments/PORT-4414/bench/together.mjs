/**
 * A person edits the same files while the agent's step is running on them:
 * the step waits half a second half way, and the person adds to a file the
 * step reads or writes. Both edits must be there at the end.
 */
import { arms, finish, openArm, reached, record, start } from "./lib/arms.mjs"
import { judge } from "./lib/oracle.mjs"
import { launch, profile } from "./lib/serve.mjs"

const steps = 5
/** Per kind of edit, files that step reads or writes: one it already touched, one it is yet to. */
const targets = [
  [0, "/repo/CHANGELOG.md"],
  [0, "/repo/src/todo.ts"],
  [1, "/repo/packages/p0/package.json"],
  [1, "/repo/packages/p3/package.json"],
  [2, "/repo/src/index.ts"],
  [3, "/repo/src/a3.ts"],
  [3, "/repo/CHANGELOG.md"],
  [4, "/repo/src/todo.ts"]
]
/** The person's edit keeps a manifest valid JSON, or the agent would be right to fail on it. */
const additionTo = (path) =>
  path.endsWith(".json") ? { before: "}\n", added: `,"person":true` } : { before: "", added: "// a person was here\n" }

const summary = {}
for (const arm of arms) {
  const context = await launch(profile(`together-${arm}`))
  const mine = []
  for (const [trial, [edit, path]] of targets.entries()) {
    const { added, before } = additionTo(path)
    const page = await openArm(context, arm, { steps, trial, pause: "mid" })
    await reached(page)
    await page.evaluate(() => harness.read("/repo/LICENSE_HEADER"))
    await start(page, steps)
    await reached(page, "mid", edit)
    const refused = await page.evaluate(async ([path, before, added]) => {
      try {
        const text = await harness.read(path)
        const at = text.length - before.length
        await harness.write(path, text.slice(0, at) + added + text.slice(at))
      } catch (error) {
        return String(error).slice(0, 120)
      }
    }, [path, before, added])
    const { ok } = await page.evaluate(() => harness.result("run"))
    await page.close()
    // A fresh tab, so no arm is judged by a cache.
    const fresh = await openArm(context, arm, { steps, trial })
    const files = await fresh.evaluate(() => harness.dump())
    await fresh.close()
    const personKept = files[path]?.includes(added) === true
    for (const at of Object.keys(files)) files[at] = files[at].replace(added, "")
    mine.push(record({ arm, edit, path, refused, ok, personKept, ...judge(files, steps) }))
  }
  await context.close()
  summary[arm] = {
    trials: mine.length,
    bothKept: mine.filter((row) => row.ok && row.personKept && row.exact).length,
    personLostSilently: mine.filter((row) => !row.personKept && !row.refused).length,
    personRefused: mine.filter((row) => row.refused).length,
    agentWrong: mine.filter((row) => !row.exact || !row.ok).length
  }
}
finish("together.json", { steps }, summary)
