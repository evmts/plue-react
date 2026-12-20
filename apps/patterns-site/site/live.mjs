import { definitions } from "./live-request.mjs"
import { patternFlow } from "./patterns.mjs"

// Match every field except the display title. A changed instruction, key,
// trigger, permission or path must never inherit an installed implementation.
const canonical = value => JSON.stringify(value, (_, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
const signature = ({ name, ...program }) => canonical(program)
const programs = new Map(definitions.map(entry => [signature(patternFlow(entry)), entry]))

export function liveDefinition(flow) {
  const program = programs.get(signature(flow))
  // Never present one installed program under another program's name.
  if (program && !definitions.some(entry => entry !== program && entry.name === flow.name)) return program
}
