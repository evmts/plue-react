import { readFileSync } from "node:fs"
import { decode } from "./recordings.ts"
import { gate, policies, type PolicyName, type Recording, score } from "./replay.ts"
import { generate, type ScenarioName, scenarios } from "./synthetic.ts"

const SEED = 29
const REPEATS = 500
const names = Object.keys(policies) as Array<PolicyName>

const show = (title: string, recordings: ReadonlyArray<Recording>) => {
  console.log(`\n${title}: ${recordings.length} commands`)
  console.table(Object.fromEntries(names.map((name) => [name, score(recordings, policies[name])])))
  console.log(JSON.stringify(gate(recordings)))
}

const file = process.argv[2]
if (file !== undefined) {
  show("recordings", decode(readFileSync(file, "utf8")))
} else {
  for (const name of Object.keys(scenarios) as Array<ScenarioName>) {
    const pilot = generate(scenarios[name], SEED)
    show(`synthetic ${name}`, pilot)
    if (name === "typical") show("synthetic typical, focused references only", pilot.filter((r) => r.reference.kind === "focused"))
    const met = { speechEnd: 0, zeroWrong: 0, asks: 0, beats: 0, all: 0 }
    const totals = Object.fromEntries(names.map((policy) => [policy, { wrong: 0, asked: 0 }]))
    for (let seed = 1; seed <= REPEATS; seed++) {
      const recordings = generate(scenarios[name], seed)
      const { conditions, conditionsMet } = gate(recordings)
      met.speechEnd += +conditions.speechEndWrongAtLeast2Percent
      met.zeroWrong += +conditions.captureZeroWrong
      met.asks += +conditions.captureAsksAtMost10Percent
      met.beats += +conditions.captureBeatsFocusLock
      met.all += +conditionsMet
      for (const policy of names) {
        const result = score(recordings, policies[policy])
        totals[policy]!.wrong += result.wrong
        totals[policy]!.asked += result.asked
      }
    }
    const percent = (n: number) => `${(n / (REPEATS * 2)).toFixed(2)}%`
    console.log(`${REPEATS} seeds, sets meeting each condition: ${JSON.stringify(met)}`)
    console.log(`pooled wrong/asked: ${names.map((p) => `${p} ${percent(totals[p]!.wrong)}/${percent(totals[p]!.asked)}`).join(", ")}`)
  }
}
