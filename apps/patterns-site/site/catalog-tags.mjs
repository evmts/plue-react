// Job-to-be-done topic and trigger classification for the Patterns catalog.
import { liveDefinition } from "./live.mjs"
import { walk } from "./flow.mjs"
import { patternFlow } from "./patterns.mjs"

export const TOPICS = [
  { key: "all", label: "All topics" },
  { key: "code", label: "Code & PRs" },
  { key: "ops", label: "Ops & Incidents" },
  { key: "research", label: "Research & Docs" },
  { key: "data", label: "Data & Finance" },
  { key: "marketing", label: "Marketing" },
  { key: "business", label: "Sales & Support" },
  { key: "orchestration", label: "Orchestration" }
]

export const TRIGGER_FILTERS = [
  { key: "all", label: "Any trigger" },
  { key: "manual", label: "Manual" },
  { key: "github", label: "GitHub" },
  { key: "schedule", label: "Scheduled" },
  { key: "approval", label: "Approval-gated" },
  { key: "installed", label: "Ready to run" }
]

function inferTopic(card, sectionKey) {
  if (card.name === "Dreaming" || sectionKey === "primitive" || sectionKey === "composite") return "orchestration"
  if (card.name.endsWith(" video") || card.name === "Localized app screenshots") return "marketing"
  const text = `${card.name} ${card.description}`.toLowerCase()
  if (/\b(invoice|financial|receipt|sql|etl|form filler|survey|compliance|document exception|extract|schema|csv|ledger|reconciliation|due diligence|contract|redline)\b/.test(text)) {
    return "data"
  }
  if (/\b(lead|revenue|sales|support|service-desk|rfp|social inbox|meeting|calendar|feedback|tweet|customer|crm|onboarding|competitor|pricing|repurposing)\b/.test(text)) {
    return "business"
  }
  if (/\b(incident|postmortem|slo|canary|rollback|alert|ransomware|threat|log digest|trace|error cluster|watchdog|benchmark|probe|mcp|config diff|dstack|smoketest|trust & safety|security|secret-isolated|deploy|migration safety)\b/.test(text)) {
    return "ops"
  }
  if (/\b(doc|blog|changelog|friday update|morning brief|chief of staff|learning miner|intent extractor|visual diff|research|wiki|digest)\b/.test(text)) {
    return "research"
  }
  return "code"
}

export function tagCard(card, sectionKey, flow = patternFlow(card)) {
  const triggerKind = flow.trigger.kind
  const triggerGroup = (triggerKind === "pull" || triggerKind === "push") ? "github" : triggerKind
  const hasApproval = [...walk(flow.steps)].some(step => step.kind === "approve")
  const topic = inferTopic(card, sectionKey)
  return { topic, triggerKind, triggerGroup, hasApproval, installed: !!liveDefinition(flow) }
}
