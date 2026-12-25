/** The process `Host.test.ts` kills: it records failures one at a time and says which are recorded. */
import { Host } from "../src/Host.ts"
import * as Situation from "../src/Situation.ts"

const start = 1_800_000_000_000
let now = start
const host = Host.open({ path: process.argv[2]!, next: () => Infinity, now: () => now, settle: 0 })
host.register(Situation.make({
  id: "ci-broken",
  flowId: "ci/diagnose",
  by: "branch",
  when: Situation.count("ci.failed", 3, Situation.minutes(1))
}))
const more = (index: number): void => {
  now += Situation.seconds(1)
  const id = `f${index}`
  host.ingest([{ id, type: "ci.failed", at: now, data: { branch: `b${Math.floor(index / 5)}` } }])
  process.send!(id, () => setImmediate(more, index + 1))
}
more(0)
