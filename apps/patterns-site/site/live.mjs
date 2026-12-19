import { definitions } from "./live-request.mjs"
import { patternFlow } from "./patterns.mjs"

// A title alone must never turn an edited or imported draft into executable code.
// Compare the whole definition, including the trigger, nested paths and output keys.
const canonical = value => JSON.stringify(value, (_, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
const originals = new Map(definitions.map(entry => [entry.name, canonical(patternFlow(entry))]))

export function liveDefinition(flow) {
  const item = definitions.find(entry => entry.name === flow.name)
  return item && originals.get(flow.name) === canonical(flow) ? item : undefined
}
