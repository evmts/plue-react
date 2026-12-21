// node apps/patterns-site/export.mjs draft.json [--manifest | --prompt | --trigger | --ts | --install <target>]
// node apps/patterns-site/export.mjs - --describe [--draft | --manifest | --prompt | --trigger | --ts | --install <target>]
// node apps/patterns-site/export.mjs SKILL.md --from-skill [--draft | --manifest | --prompt | --ts | --trigger]
import { readFileSync } from "node:fs"
import { readCatalog } from "./catalog.mjs"
import { flowManifest, exportTypeScript, installCommand, installPrompt, installTargets } from "./site/codegen.mjs"
import { exportSkill, readDraft } from "./site/flow.mjs"
import { describe } from "./site/generate.mjs"
import { importSkill } from "./site/import-skill.mjs"

const source = process.argv[2]
if (!source || source === "-h" || source === "--help") {
  process.stderr.write(
    "Usage:\n" +
    "  node apps/patterns-site/export.mjs <draft.json | -> [--manifest | --prompt | --trigger | --ts | --install claude|codex|antigravity|smithers]\n" +
    "  node apps/patterns-site/export.mjs <description.txt | -> --describe [--draft | --manifest | --prompt | --trigger | --ts | --install <target>]\n" +
    "  node apps/patterns-site/export.mjs <SKILL.md | -> --from-skill [--draft | --manifest | --prompt | --trigger | --ts]\n" +
    "  --prompt prints the Add to project prompt to paste into a coding agent.\n"
  )
  process.exit(source ? 0 : 1)
}
const input = readFileSync(source === "-" ? 0 : source, "utf8")
const argv = process.argv.slice(3)
const options = new Set(argv)
const installIdx = argv.indexOf("--install")
const installTarget = installIdx !== -1 ? argv[installIdx + 1] : undefined
if (installTarget !== undefined && !Object.hasOwn(installTargets, installTarget)) {
  process.stderr.write(`Unknown --install target "${installTarget}". Use one of: ${Object.keys(installTargets).join(", ")}\n`)
  process.exit(1)
}

const flow = options.has("--from-skill")
  ? importSkill(input)
  : options.has("--describe")
  ? describe(input, readCatalog(readFileSync(new URL("./site/index.html", import.meta.url), "utf8")).sections.flatMap(s => s.items))
  : readDraft(input)

if (options.has("--draft")) {
  process.stdout.write(JSON.stringify(flow, null, 2) + "\n")
} else if (options.has("--manifest")) {
  process.stdout.write(JSON.stringify(flowManifest(flow), null, 2) + "\n")
} else if (options.has("--ts")) {
  process.stdout.write(exportTypeScript(flow))
} else if (options.has("--prompt")) {
  process.stdout.write(installPrompt(flow))
} else {
  const skill = exportSkill(flow)
  if (installTarget) {
    process.stdout.write(installCommand(skill, installTarget))
  } else if (options.has("--trigger")) {
    process.stdout.write(JSON.stringify(skill.trigger, null, 2) + "\n")
  } else {
    process.stdout.write(skill.markdown)
  }
}
