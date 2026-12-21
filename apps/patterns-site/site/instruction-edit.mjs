import { instructionTemplate } from "./codegen.mjs"
import { problem, readDraft, walk } from "./flow.mjs"

// Consume exactly the generated scaffold and canonical JSON string tokens.
// Comments, interpolation plumbing and format hints regenerate from the model.
export function instructionChanges(flow, draft) {
  const { parts, fields } = instructionTemplate(flow)
  const changes = new Map()
  const literal = /"(?:[^"\\\r\n]|\\.)*"/uy
  let offset = 0
  for (const [index, { step, text }] of fields.entries()) {
    if (!draft.startsWith(parts[index], offset)) return null
    literal.lastIndex = offset + parts[index].length
    const match = literal.exec(draft)
    if (!match) return null
    offset = literal.lastIndex
    let value
    try { value = JSON.parse(match[0]) } catch { return null }
    if (JSON.stringify(value) !== match[0]) return null
    if (value === text) continue
    const suffix = text.slice(step.text.trim().length)
    if (!value.endsWith(suffix)) return null
    const next = value.slice(0, value.length - suffix.length)
    if (!next || next !== next.trim() || (changes.has(step) && changes.get(step) !== next)) return null
    changes.set(step, next)
  }
  if (draft.slice(offset) !== parts.at(-1) || !changes.size) return null
  const candidate = readDraft(JSON.stringify(flow))
  const originals = [...walk(flow.steps)]
  let index = 0
  for (const step of walk(candidate.steps)) step.text = changes.get(originals[index++]) ?? step.text
  return problem(candidate) ? null : changes
}
