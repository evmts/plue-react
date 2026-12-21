// A draft is an outline of one Markdown prompt flow. Its nested lists are
// the editable steps in SKILL.md, never a separate executor or run graph.
export const types = {
  manual: { label: "Manual", group: "Triggers", color: "orange", field: "Expected input", text: "The user's request and any supporting material." },
  schedule: { label: "Schedule", group: "Triggers", color: "orange", field: "Scheduled request", text: "Summarize changes since the previous run.", time: "09:00", days: "1-5" },
  pull: { label: "Pull request", group: "Triggers", color: "orange", field: "Base branch", text: "main", event: "opened" },
  push: { label: "Push", group: "Triggers", color: "orange", field: "Branch", text: "main" },
  agent: { label: "AI agent", group: "Actions", color: "violet", field: "Instructions", role: "Assistant", text: "Analyze the input and summarize the key findings." },
  tool: { label: "Use tool", group: "Actions", color: "violet", field: "Instructions", role: "Search", text: "Search the project for relevant examples and return their paths." },
  approve: { label: "Human approval", group: "Actions", color: "amber", field: "Approval request", text: "Present the proposed changes and ask whether to proceed." },
  branch: { label: "If / else", group: "Logic", color: "blue", field: "Condition", text: "Does the result need revision?", lanes: ["Yes", "No"] },
  parallel: { label: "Parallel", group: "Logic", color: "blue", field: "How to combine results", text: "Combine the results and note disagreements.", lanes: ["A", "B"] },
  repeat: { label: "Repeat", group: "Logic", color: "blue", field: "Stop when", text: "All checks pass.", limit: "3", lanes: ["Do"] },
  output: { label: "Output", group: "Results", color: "green", field: "Output format", text: "Return a concise summary with supporting evidence." }
}

export const formats = {
  text: "Free text",
  checklist: "Checklist",
  json: "JSON fields",
  verdict: "Verdict choices"
}

export const lanes = step => step.labels ?? types[step.kind].lanes ?? []
export const isTrigger = kind => types[kind].group === "Triggers"

export function block(kind, name = types[kind].label, fields = {}) {
  const { text, role, time, days, event, limit, lanes = [] } = types[kind]
  return { kind, name, text, role, time, days, event, limit, lists: lanes.map(() => []), ...fields }
}
