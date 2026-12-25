/**
 * One small run on today's chain and on the candidate: release a version and
 * mail six people, with the fifth mail failing once. Prints what the outside
 * world saw.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scenarios } from "./bench/scenarios.ts"
import { run } from "./bench/stacks.ts"
import { open } from "./bench/world.ts"

const scenario = scenarios[0]!
for (const stack of ["original", "candidate"] as const) {
  const world = open(mkdtempSync(join(tmpdir(), "port-4379-demo-")))
  scenario.prepare?.(world)
  const ended = await run(stack, scenario, world, 0)
  const ledger = world.ledger()
  console.log(`\n${stack}: ${ended}`)
  for (const { outcome, tool, what } of ledger) {
    const again = outcome === "ran" && ledger.filter((l) => l.outcome === "ran" && l.tool === tool && l.what === what).length > 1
    if (tool !== "model") console.log(`  ${outcome === "failed" ? "FAILED" : again ? "twice " : "      "} ${tool} ${what}`)
    else console.log("  the model writes a script")
  }
  const wrong = scenario.wrong(world, ledger)
  console.log(wrong.length === 0 ? "  nothing is wrong" : `  wrong: ${wrong.join("; ")}`)
}
