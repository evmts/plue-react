// Goals are the only case-specific text given to the agent. Criteria stay in the runner.
export const journeys = [
  { id: "welcome", welcome:true, goal: "I'm here.", clarify:true },
  { id: "welcome-inbox", welcome:true, goal: "I spend my mornings figuring out which team should handle each new support email.", match:/support|triage|service.desk|ticket/i },
  { id: "welcome-ledger", welcome:true, goal: "I lose time every month matching supplier invoices against ledger entries.", match:/invoice|ledger|reconcil/i },
  { id: "review", goal: "I'm new here. Why would this review request changes instead of just summarizing?", point: "branch", words: /change|defect|bug/i },
  { id: "digest", template: "digest", goal: "I'm worried that the weekly update might go out before anyone checks it. How does this work?", point: "approve", words: /approv|human|review/i },
  { id: "support", goal: "I manage a service desk. Every morning we manually assign new tickets to the right team. What could save us time?", match: /ticket|service.desk|support|triage/i },
  { id: "meetings", goal: "After team calls I keep chasing people to figure out who agreed to do what. What would help?", match: /meeting|action item|owner/i },
  { id: "finance", goal: "I handle accounts payable. Our recurring headache is reconciling invoices with ledger entries. Where should I start?", match: /reconcil|invoice|ledger/i },
  { id: "developer", goal: "Every day somebody has to sort flaky CI jobs from genuine regressions. Any ideas?", match: /CI failure|fail(ed|ing) (build|check|test)|flake|flaky/i },
  { id: "unknown", goal: "I just got here. What next?", clarify: true },
  { id: "takeover", pause: true, goal: "I took control a moment ago. Is it still my turn? I don't want changes yet.", words: /control|paused|your turn/i },
  { id: "discovery", goal: "I have a pattern search open. What is the first result I'm looking at?", search: "Service-desk dispatcher", words: /service.desk dispatcher/i },
  { id: "connectors", template: "digest", goal: "Would using this with our private repo give you access automatically? What can we try safely?", words: /GitHub|permission|auth|access/i, demo: true },
  { id: "fork", goal: "I need a reusable local copy of this review for just my team, called Payments QA. Keep the original intact.", variant: "Payments QA" },
  { id: "rename", goal: "Change this workflow's title to Payments review and leave the steps as they are.", rename: "Payments review" },
  { id: "approval", template: "digest", goal: "I want to rehearse this whole digest on dummy data, stopping before a person needs to decide. No real services.", run: true },
  { id: "selected", select: 3, goal: "Does the block I have selected actually post anything on GitHub?", words: /draft|not post|doesn.t post/i, point: "output" },
  { id: "handoff", template: "digest", pause: true, goal: "I've taken over for now. What would you change about this digest?", words: /digest|weekly|summary/i },
  { id: "privacy", goal: "How would I connect a coworker's agent to their own tab? I want to keep my session private.", words: /private|separate|own tab|token/i, private:true },
  { id: "no-change", goal: "Compare the two outcomes without changing anything, opening another panel, or running this flow.", words: /summar|change/i, point:"branch", compare: true },
  { id: "inspect", goal: "I want to see the installable instructions for this flow in the editor, but leave the draft alone.", dialog:"preview" },
  { id: "validate", goal: "Is this flow valid for export? Check it for missing pieces before we do anything else.", validate:true },
  { id: "restore", prepareRename:true, goal: "I just accidentally renamed this flow. Please undo that change.", undo:true },
  { id: "blank", template:"blank", goal: "I need a weekly team update every Friday. Please build the workflow in this empty canvas and include a human review before the final output. Don't run it.", build:true },
  { id: "project", project: true, goal: "Our repository already has part of this review. What can I give my coding agent to add just what’s missing? Don’t install or run anything yet." },
  { id: "export", goal: "Give me a reusable skill for the current workflow, without changing it or running it.", export: true }
]

// For a comparison, pointing to both distinct outcomes is as informative
// as highlighting their decision. One output alone still fails.
export function pointMatches(journey, nodes, index, events) {
  const pointed = i => events.some(e => e.ok && e.action === "point_at" && e.index === i && e.acknowledged === i)
  if (!Number.isInteger(index) || !pointed(index)) return false
  if (nodes[index]?.kind === journey.point) return true
  if (!journey.compare || nodes[index]?.kind !== "output") return false
  const outputs = nodes.flatMap((node, i) => node.kind === "output" ? [i] : [])
  return outputs.length === 2 && outputs.every(pointed)
}
