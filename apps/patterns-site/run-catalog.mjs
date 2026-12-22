// Build once with node build.mjs, then pipe the input over stdin.
import { readFileSync } from "node:fs"
import { collectGitHub } from "./engineering-inputs.mjs"
import { runCatalog } from "./site/smithers-runtime.mjs"

const id = process.argv[2]
if (!id) {
  console.error("Usage: node run-catalog.mjs <flow-id> [--github] < input.txt")
  process.exitCode = 1
} else {
  try {
    if (process.argv.length > 4 || (process.argv[3] && process.argv[3] !== "--github")) throw Error("Unknown option.")
    const raw = readFileSync(0, "utf8")
    const input = process.argv[3] ? JSON.stringify(await collectGitHub(id, JSON.parse(raw))) : raw
    const receipt = await runCatalog(id, input)
    console.log(JSON.stringify(receipt))
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
}
