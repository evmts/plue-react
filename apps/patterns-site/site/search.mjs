// Use the same task vocabulary in the visible library and the agent's catalog.
const aliases = new Map([
  ["Dreaming", "dreams consolidate agent memories sleep time reflection overnight deduplicate merge stale preferences learn from past conversations"],
  ["CI failure doctor", "failing checks failed build intermittent tests flaky CI flakiness broken build"],
  ["Meeting notes to action items", "meeting follow-up meeting minutes commitments owners due dates"],
  ["Financial & ledger reconciliation", "match invoices bank reconciliation accounts payable"],
  ["Service-desk dispatcher", "support triage ticket routing help desk customer tickets"],
  ["Friday update bot", "weekly digest weekly recap status update"]
])

export function matchesTask(card, query, text) {
  if (text.includes(query)) return true
  const extra = aliases.get(card.name)
  if (!extra) return false
  const terms = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const content = text + " " + extra.toLowerCase()
  return terms.length > 0 && terms.every(term => content.includes(term))
}
