// node apps/patterns-site/export.mjs draft.json [--trigger]
// node apps/patterns-site/export.mjs - --describe [--draft | --trigger]
import { readFileSync } from "node:fs"
import { readCatalog } from "./catalog.mjs"
import { exportSkill, readDraft } from "./site/flow.mjs"
import { describe } from "./site/generate.mjs"

const input = readFileSync(process.argv[2] === "-" ? 0 : process.argv[2], "utf8")
const options = new Set(process.argv.slice(3))
const flow = options.has("--describe")
  ? describe(input, readCatalog(readFileSync(new URL("./site/index.html", import.meta.url), "utf8")).sections.flatMap(s => s.items))
  : readDraft(input)
const skill = exportSkill(flow)
const json = options.has("--draft") ? flow : options.has("--trigger") ? skill.trigger : undefined
process.stdout.write(json ? JSON.stringify(json, null, 2) + "\n" : skill.markdown)
