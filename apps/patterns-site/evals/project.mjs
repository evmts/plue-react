import { installPrompt } from "../site/install-prompt.mjs"

// A tool result can stay private to the model. Require delivery to the person
// through the exact live canvas prompt or a verbatim copy in the final reply.
export function projectChecks({ events, before, after, visiblePrompt, reply }) {
  const expected = installPrompt(before.flow).trimEnd()
  const shown = after.ui.dialog === "prompt" &&
    events.some(e => e.ok && e.action === "open_dialog" && e.dialog === "prompt") &&
    visiblePrompt?.trimEnd() === expected
  const returned = events.some(e => e.ok && e.action === "export_skill" && e.handoff?.trimEnd() === expected) &&
    reply.includes(expected)
  const readOnly = ["get_studio_state", "validate_workflow", "export_skill", "list_patterns", "get_pattern",
    "list_block_types", "list_templates", "search_library", "point_at", "open_dialog", "close_dialog", "notify", "zoom", "pan"]
  return {
    delivered: shown || returned,
    readOnly: events.every(e => readOnly.includes(e.action)),
    selection: before.selectedNodeIndex === after.selectedNodeIndex
  }
}
