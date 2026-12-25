/**
 * What the engine offers today for a step that changes files: the documented
 * `compensable` tier, whose undo needs a repository snapshot. Runs the task
 * with that tier on the unmodified browser engine and records what happens.
 *
 *   ARMS=today node bench/tier.mjs
 */
import { finish, openArm, startsOf } from "./lib/arms.mjs"
import { launch, profile } from "./lib/serve.mjs"

const context = await launch(profile("tier"))
const summary = {}
for (const tier of ["irreversible", "compensable"]) {
  const page = await openArm(context, "today", { steps: 5, trial: tier, tier })
  const outcome = await page.evaluate(() => harness.start("run", 5).then(() => harness.result("run")).catch(String))
  summary[tier] = { outcome, bodiesRun: (await startsOf(page)).length }
  await page.close()
}
await context.close()
finish("tier.json", {}, summary)
