// A draft is an outline of one Markdown prompt flow. Its nested lists are
// the editable steps in SKILL.md, never a separate executor or run graph.
export const types = {
  manual: { label: "Manual", group: "Triggers", color: "orange", field: "Expected input", text: "The user's request and any supporting material." },
  schedule: { label: "Schedule", group: "Triggers", color: "orange", field: "Scheduled request", text: "Summarize changes since the previous run.", time: "09:00", days: "1-5" },
  pull: { label: "Pull request", group: "Triggers", color: "orange", field: "Base branch", text: "main", event: "opened" },
  push: { label: "Push", group: "Triggers", color: "orange", field: "Branch", text: "main" },
  agent: { label: "AI agent", group: "Actions", color: "violet", field: "Instructions", role: "Assistant", text: "Analyze the input and summarize the key findings." },
  tool: { label: "Use tool", group: "Actions", color: "violet", field: "Instructions", role: "Search", text: "Search the project for relevant examples and return their paths." },
  eval: { label: "Eval", group: "Actions", color: "rose", field: "Rubric", text: "Check the result against {{input}}. Require accurate claims and supporting evidence.", threshold: "80" },
  approve: { label: "Human approval", group: "Actions", color: "amber", field: "Approval request", text: "Present the proposed changes and ask whether to proceed." },
  branch: { label: "If / else", group: "Logic", color: "blue", field: "Condition", text: "Does the result need revision?", lanes: ["Yes", "No"] },
  parallel: { label: "Parallel", group: "Logic", color: "blue", field: "How to combine results", text: "Combine the results and note disagreements.", lanes: ["A", "B"] },
  repeat: { label: "Repeat", group: "Logic", color: "blue", field: "Stop when", text: "All checks pass.", limit: "3", lanes: ["Do"] },
  fanout: { label: "Fan out / fan in", group: "Patterns", color: "teal", field: "Fan in", text: "Merge the results in path order. Keep the evidence and flag any conflicts.", lanes: ["A", "B"], join: "Fan in" },
  gather: { label: "Gather & synthesize", group: "Patterns", color: "indigo", field: "Synthesis", text: "Synthesize the findings into one answer. Cite each source and explain disagreements.", lanes: ["Source A", "Source B"], join: "Synthesize" },
  output: { label: "Output", group: "Results", color: "green", field: "Output format", text: "Return a concise summary with supporting evidence." }
}

export const formats = {
  text: "Free text",
  checklist: "Checklist",
  json: "JSON fields",
  verdict: "Verdict choices"
}

export const isFork = kind => kind === "parallel" || Boolean(types[kind]?.join)
export const lanes = step => step.labels ?? types[step.kind].lanes ?? []
export const isTrigger = kind => types[kind].group === "Triggers"

export function block(kind, name = types[kind].label, fields = {}) {
  const { text, role, time, days, event, limit, threshold, lanes = [] } = types[kind]
  return { kind, name, text, role, time, days, event, limit, ...(threshold ? { threshold } : {}), lists: lanes.map(() => []), ...fields }
}

// Library presets start with editable work on every path. The data model
// also accepts empty paths while a user is building a flow.
export function libraryBlock(kind) {
  const step = block(kind)
  if (!types[kind].join) return step
  const gather = kind === "gather"
  step.name = gather ? "Gather" : "Fan out"
  const paths = gather ? [
    ["Evidence", "Collect supporting facts with their sources from the supplied material."],
    ["Counterpoints", "Find counterexamples and limitations in the supplied material."]
  ] : [
    ["Analysis", "Analyze the input and identify key findings."],
    ["Review", "Identify risks and gaps in the input."]
  ]
  step.lists = paths.map(([name, text]) => [block("agent", name, { text })])
  return step
}
