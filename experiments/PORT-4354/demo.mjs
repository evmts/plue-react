// Opens the prototype's own flow in this page, read straight from its source.
//   node demo.mjs <out.html> [mockups/source]
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { page } from "./build.mjs"
import { fromPrototype } from "./src/prototype.mjs"

const [out = "out/demo.html", source = resolve(import.meta.dirname, "../../docs/flow-builder/mockups/source")] = process.argv.slice(2)
const { MORNING_TRIAGE } = await import(pathToFileURL(resolve(source, "src/flow.ts")).href)
mkdirSync(dirname(resolve(out)), { recursive: true })
writeFileSync(out, page(fromPrototype(MORNING_TRIAGE, { skipped: ["bundle", "defer"] })))
console.log(resolve(out))
