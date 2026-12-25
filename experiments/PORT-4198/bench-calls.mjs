/**
 * Labelled by execution: every export of `fixtures/calls.mjs` is called on each
 * real host, and each design is asked beforehand whether it will run.
 *
 *   node experiments/PORT-4198/bench-calls.mjs [--json]
 */
import { fileURLToPath } from "node:url"
import { settledReads, today } from "./src/baseline.mjs"
import { hostNames, HostProfile, openHost } from "./src/host.mjs"
import { prove } from "./src/prove.mjs"
import { bundle } from "./src/toolchain.mjs"

const entry = fileURLToPath(new URL("./fixtures/calls.mjs", import.meta.url))
const names = Object.keys(await import(entry))
const rows = []
for (const hostName of hostNames) {
  const host = openHost(hostName)
  const profile = new HostProfile(host)
  const proof = await prove(entry, host, profile)
  const proved = new Map(proof.exports.map((each) => [each.name, each]))
  for (const name of names) {
    const from = JSON.stringify(entry)
    const outcome = await host.run(
      (await bundle(hostName, { contents: `import { ${name} as only } from ${from}\nexport const hostproof = async () => { await only(); return true }` })).code
    )
    const { code } = await bundle(hostName, { contents: `export { ${name} } from ${from}` })
    const loads = (await host.run(code)).loaded
    const mine = proved.get(name)
    rows.push({
      host: hostName,
      name,
      ran: outcome.value === true,
      error: outcome.error,
      answers: {
        // The gate promises a browser and a Worker, so it has no answer for Node or Bun.
        today: hostName === "workerd" ? await today(code) ? "runs" : "breaks" : undefined,
        improved: loads && (await settledReads(code, profile)).length === 0 ? "runs" : "breaks",
        prototype: mine.load ? mine.call : "breaks"
      }
    })
  }
}

const designs = ["today", "improved", "prototype"]
const score = (design, all) => {
  const among = all.filter((row) => row.answers[design] !== undefined)
  const count = (ran, answer) => among.filter((row) => row.ran === ran && row.answers[design] === answer).length
  return {
    design,
    questions: among.length,
    correct: count(true, "runs") + count(false, "breaks"),
    "said runs, broke": count(false, "runs"),
    "said breaks, ran": count(true, "breaks"),
    unknown: count(true, "unknown") + count(false, "unknown")
  }
}
if (process.argv.includes("--json")) console.log(JSON.stringify(rows, undefined, 1))
else {
  for (const hostName of hostNames) {
    console.log(hostName)
    console.table(designs.map((design) => score(design, rows.filter(({ host }) => host === hostName))))
  }
  console.log("every host, without the exports named blind*")
  const seen = rows.filter(({ name }) => !name.startsWith("blind"))
  console.table(designs.map((design) => score(design, seen)))
  for (const row of rows) {
    if ((row.answers.prototype === "runs") !== row.ran) {
      console.log(`prototype wrong: ${row.host} ${row.name}: said ${row.answers.prototype}, ${row.ran ? "ran" : row.error}`)
    }
  }
}
