import { research } from "./research.mjs"

// This exact phrase lists every research-backed program.
const collection = "research workflows"
const researched = new Set(research.map(({ name }) => name))

// Use the same task vocabulary in the visible library and the agent's catalog.
const aliases = new Map([
  ["Dreaming", "dreams consolidate agent memories sleep time reflection overnight deduplicate merge stale preferences learn from past conversations"],
  ["CI failure doctor", "failing checks failed build intermittent tests flaky CI flakiness broken build"],
  ["Meeting notes to action items", "meeting follow-up meeting minutes commitments owners due dates"],
  ["Financial & ledger reconciliation", "match invoices bank reconciliation accounts payable"],
  ["Service-desk dispatcher", "support triage ticket routing help desk customer tickets"],
  ["Friday update bot", "weekly digest weekly recap status update"],
  ["Meeting commitment tracker", "overdue action items unowned follow-ups promises"],
  ["Support request assignment", "assign tickets agents help desk skills routing workload"],
  ["Supplier invoice matching", "three-way match purchase order goods receipt accounts payable"],
  ["Sales prospect routing", "lead assignment territory account owner"],
  ["Sales forecast risk review", "pipeline review stale deals slipped close dates revenue"],
  ["Flaky test quarantine", "flake skip intermittent tests expiry"],
  ["Canary health gate", "progressive rollout canary analysis latency error budget"],
  ["Visual regression check", "screenshot diff pixel comparison"],
  ["Flaky test repair validation", "flake fix proof repeated runs"],
  ["Localized app screenshots", "app store screenshots localization translations captions"]
])

export function matchesTask(card, query, text) {
  if (text.includes(query) || (query === collection && researched.has(card.name))) return true
  const extra = aliases.get(card.name)
  if (!extra) return false
  const terms = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const content = text + " " + extra.toLowerCase()
  return terms.length > 0 && terms.every(term => content.includes(term))
}
