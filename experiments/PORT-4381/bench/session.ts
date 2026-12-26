/** Runs every scenario against one arm and prints one JSON line. Usage: session.ts <original|improved|live|restart> */
import * as path from "node:path"
import type { Arm } from "../arms/arm.ts"
import { scenarios } from "./scenarios.ts"
import { temporary } from "./trees.ts"

const name = process.argv[2]!
const { open } = await import(new URL(`../arms/${name}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
const results = []
for (const scenario of scenarios) {
  const root = path.join(temporary(), "flows")
  scenario.setup(root)
  let arm: Arm | undefined
  let failure = ""
  try {
    arm = await open({ root })
  } catch (error) {
    failure = `the catalog did not open (${(error as { code?: string }).code ?? (error as Error).message})`
  }
  for (const step of scenario.steps) {
    step.act?.(root)
    const start = performance.now()
    let got = failure
    if (arm !== undefined) {
      try {
        got = await step.ask(arm)
      } catch (error) {
        got = `threw ${(error as Error).message}`
      }
    }
    const ms = performance.now() - start
    results.push({ scenario: scenario.name, kind: scenario.kind, step: step.label, expect: step.expect, got, ms })
    // Let a save this step started finish before the next one.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 120 - ms)))
  }
  await arm?.close()
}
process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit(0))
