/**
 * node src/cli.ts <module> [--ledger file] [--budget runs]
 *
 * The module exports `comparison`: a suite and the two versions to compare. Exits 0 for SHIP, 1 for BLOCK, 5 when it
 * cannot tell, and 2 when it could not run.
 */
import { Effect } from "effect"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { type Comparison, decide } from "./decide.ts"
import { exitCode, report } from "./report.ts"

const main = async (): Promise<number> => {
  const { positionals: [module], values } = parseArgs({
    allowPositionals: true,
    options: { ledger: { type: "string" }, budget: { type: "string", default: "400" } }
  })
  if (module === undefined) throw new Error("Usage: cli.ts <module> [--ledger file] [--budget runs]")
  const { comparison } = await import(pathToFileURL(resolve(module)).href) as { readonly comparison?: Comparison }
  if (comparison === undefined) throw new Error(`${module} does not export a comparison`)
  const decision = await Effect.runPromise(decide(comparison, { budget: Number(values.budget), ledger: values.ledger }))
  console.log(report(decision))
  return exitCode(decision)
}

process.exitCode = await main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : cause)
  return 2
})
