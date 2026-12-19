// Build once with node build.mjs, then pipe the input over stdin.
import { readFileSync } from "node:fs"
import { runCatalog } from "./site/smithers-runtime.mjs"

const id = process.argv[2]
if (!id) {
  console.error("Usage: node run-catalog.mjs <flow-id> < input.txt")
  process.exitCode = 1
} else {
  try {
    const receipt = await runCatalog(id, readFileSync(0, "utf8"))
    console.log(JSON.stringify(receipt))
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
}
