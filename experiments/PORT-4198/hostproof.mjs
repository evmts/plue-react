#!/usr/bin/env node
/**
 * Which of an entry point's exports run on a host, and what stops the others.
 *
 *   node experiments/PORT-4198/hostproof.mjs <entry> [--host workerd|node|bun] [--only Name.prefix] [--json]
 */
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { hostNames, HostProfile, openHost } from "./src/host.mjs"
import { prove } from "./src/prove.mjs"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: "string", default: "workerd" },
    only: { type: "string" },
    json: { type: "boolean", default: false }
  }
})
if (positionals.length !== 1 || !hostNames.includes(values.host)) {
  console.error("usage: hostproof.mjs <entry> [--host workerd|node|bun] [--only <export>] [--json]")
  process.exit(2)
}
const host = openHost(values.host)
const report = await prove(resolve(positionals[0]), host, new HostProfile(host))
const shown = report.exports.filter(({ name }) =>
  values.only === undefined || name === values.only || name.startsWith(`${values.only}.`)
)
if (shown.length === 0) {
  console.error(`no export named ${values.only}`)
  process.exit(2)
}
if (values.json) console.log(JSON.stringify({ ...report, exports: shown }, undefined, 2))
else {
  if (!report.load.ok) console.log(`does not load on ${values.host}: ${report.load.error}\n  at ${report.load.at}\n`)
  const count = (test) => shown.filter(test).length
  for (const each of shown) {
    if (each.load && each.call === "runs") continue
    console.log(`${each.load ? each.call : "does not load"}  ${each.name}`)
    for (const problem of [...each.breaks, ...each.unknowns].slice(0, 3)) {
      console.log(`  ${problem.kind ?? "cannot read"}: ${problem.needs ?? problem.why}`)
      console.log(`    ${problem.chain.join("\n    > ")}`)
    }
  }
  console.log(
    `${values.host}: ${count((each) => each.load && each.call === "runs")} of ${shown.length} run, ` +
      `${count((each) => !each.load)} do not load, ${count((each) => each.load && each.call === "breaks")} may break when called, ` +
      `${count((each) => each.load && each.call === "unknown")} unknown`
  )
}
process.exitCode = shown.every((each) => each.load && each.call === "runs") ? 0 : 1
