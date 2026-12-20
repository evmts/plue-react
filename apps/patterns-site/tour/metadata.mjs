import { writeFileSync } from "node:fs"
import { listTools, listResources } from "../mcp.mjs"
import { definitions } from "../site/live-request.mjs"
const tools = Object.fromEntries(
  [...listTools(false), ...listTools(true)].map((t) => [t.name, t.description])
)
writeFileSync("tools.json", JSON.stringify({ tools, resources: listResources(true) }))
writeFileSync(
  "samples.json",
  JSON.stringify(Object.fromEntries(definitions.map((d) => [d.id, [d.label, d.sample]])))
)
