// node apps/patterns-site/export.mjs draft.json [--trigger]
import { readFileSync } from "node:fs"
import { exportSkill, readDraft } from "./site/flow.mjs"

const skill = exportSkill(readDraft(readFileSync(process.argv[2] === "-" ? 0 : process.argv[2], "utf8")))
process.stdout.write(process.argv[3] === "--trigger" ? JSON.stringify(skill.trigger, null, 2) + "\n" : skill.markdown)
