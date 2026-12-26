/**
 * One bad day in half a minute: real changes, real processes, one target.
 *
 *   node demo.ts [scratch directory]
 *
 * It prints what each author would be told, then has the auditor read the result.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { audit } from "./real/audit.ts"
import { days, freshStore, regressions, runEvidence } from "./real/bench.ts"

const scratch = process.argv[2] ?? mkdtempSync(join(tmpdir(), "evidence-queue-"))
const store = freshStore(scratch, "demo")
const { day, rate } = days.bad
const names = new Map(store.checks(store.target()[0]!.tree).map((check) => [check.id, check.name]))
const titles = new Map(day.changes.map(({ change }) => [change.id, `#${change.id} ${change.title} (${change.author})`]))
const approved = new Map<number, number>()
const began = Date.now()
const say = (at: number, text: string): void => {
  process.stdout.write(`${((at - began) / 1000).toFixed(1).padStart(5)} s  ${text}\n`)
}

let [positions, outcomes, letters] = [1, 0, 0]
const watch = setInterval(() => {
  for (const letter of store.letters().slice(letters)) {
    letters++
    if (letter._tag !== "approve") continue
    approved.set(letter.id, letter.at)
    say(letter.at, `approved   ${titles.get(letter.id)}`)
  }
  for (const outcome of store.outcomes().slice(outcomes)) {
    outcomes++
    if (outcome.kind === "held") {
      say(outcome.at, `waits      ${titles.get(outcome.id)}: ${outcome.check} already fails on the target without it`)
      continue
    }
    say(
      outcome.at,
      `sent back  ${titles.get(outcome.id)}: ${outcome.check ?? "it"} ${
        outcome.check === undefined ? "does not apply" : "fails with it, twice, and passes without it"
      }`
    )
  }
  for (const position of store.target().slice(positions)) {
    positions++
    if (position.foreign) {
      say(position.at, `PUSHED     past the queue: ${store.change(position.landed[0]!.digest).title}`)
      continue
    }
    const passed = position.certificate!.filter((line) => line.ground === "passed").map((line) => names.get(line.check))
    for (const { id } of position.landed) {
      say(position.at, `landed     ${titles.get(id)} after ${((position.at - approved.get(id)!) / 1000).toFixed(1)} s`)
    }
    say(
      position.at,
      `           because ${passed.join(", ")} passed; the other ${names.size - passed.length} checks read nothing new`
    )
  }
}, 50)
await runEvidence(store, day, `1:${rate}`)
await new Promise((resolve) => setTimeout(resolve, 100))
clearInterval(watch)
const worse = await regressions(store)
const problems = audit(store)
process.stdout.write(
  `\n${
    store.target().length - 1
  } moves. Checks made worse by the queue: ${worse}. Problems found by the auditor: ${problems.length}.\n${store.root}\n`
)
