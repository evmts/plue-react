// The components Smithers ships. They use the same definition a person saves,
// so each one can be inspected, forked and edited. An ID is the hash of its
// definition: changing a definition without a new ID fails component.test.mjs.
import { block } from "./blocks.mjs"
import { slotBlock } from "./components.mjs"

const agent = (name, role, text, fields) => block("agent", name, { role, text, ...fields })
const paths = lanes => ({
  labels: lanes.map(lane => lane.name),
  lists: lanes.map(({ name, role, text }) => [agent(name, role, text)])
})
// The condition reads the score itself, so no model decides whether checks failed.
const gate = request => block("branch", "Checks failed?", {
  key: "gate", text: "{{suite}} verdict is fail", lists: [
    [block("approve", "Human approval", { text: request })],
    [block("output", "Continue", { text: "Return the check result unchanged." })]
  ]
})
const approval = value => ({
  key: "approval", label: "Human approval", type: "choice", default: value,
  options: [
    { value: "always", label: "Always" }, { value: "failed", label: "When checks fail" }, { value: "never", label: "Never" }
  ],
  binds: [{ step: "gate", when: { always: 0, failed: "keep", never: "drop" } }]
})
const pass = value => ({
  key: "threshold", label: "Passing score", type: "number", min: 0, max: 100, default: value, binds: [{ step: "suite", field: "threshold" }]
})
const checks = steps => ({ key: "checks", label: "Additional checks", accepts: ["agent", "eval", "suite", "tool"], max: 6, together: true, steps })

function define(name, description, inputs, steps, { outputs, settings, slots }) {
  return {
    name,
    trigger: block("manual", "Inputs", { inputs: inputs.map(({ key, label }) => ({ key, label })) }),
    steps,
    component: {
      family: name.toLowerCase().replaceAll(" ", "-"), version: 1, source: "smithers", description,
      types: Object.fromEntries(inputs.map(({ key, type }) => [key, type])), outputs, settings, slots
    }
  }
}

function codeReview() {
  const reviewers = [
    { name: "Correctness", role: "Code reviewer", text: "Review {{change}} for bugs and broken behavior. Cite the file and line of each finding." },
    { name: "Maintainability", role: "Maintainability reviewer", text: "Review {{change}} for unclear naming, needless complexity and code that is hard to read. Cite the file and line of each finding." },
    { name: "Tests", role: "Test reviewer", text: "Find behavior in {{change}} that no test covers. Cite the file and line of each finding." }
  ]
  const rubric = "Every finding names a file and line.\nNo blocking finding is unresolved."
  const summary = "List blocking findings first. State the verdict and score."
  const suite = "Score {{reviewers}} and the supplied check results against {{change}}. A failed required check scores 0. Required checks:\n$value"
  const report = "Summarize {{reviewers}} and {{suite}}. $value Do not post, approve or merge."
  return define("Code Review", "Several reviewers, checks on their findings, and a person when it matters.",
    [{ key: "change", label: "Change", type: "PullRequest" }],
    [
      block("fanout", "Reviewers", {
        key: "reviewers", format: "checklist", ...paths(reviewers),
        text: "Merge duplicate findings. Keep the file, line, severity and reviewer of each."
      }),
      slotBlock("checks", "Additional checks"),
      block("eval", "Review checks", { key: "suite", text: suite.replace("$value", rubric), threshold: "80" }),
      gate("Present the findings and failed checks. Ask whether to continue."),
      block("output", "Review summary", { key: "summary", text: report.replace("$value", summary) })
    ],
    {
      outputs: [
        { key: "summary", label: "Summary", type: "Text", from: "summary" },
        { key: "findings", label: "Findings", type: "List", from: "reviewers" },
        { key: "verdict", label: "Verdict", type: "Verdict", from: "suite" }
      ],
      settings: [
        { key: "reviewers", label: "Reviewers", type: "paths", default: reviewers, binds: [{ step: "reviewers", paths: true }] },
        { key: "required", label: "Required checks", type: "long", default: rubric, binds: [{ step: "suite", field: "text", template: suite }] },
        pass("80"),
        approval("failed"),
        { key: "format", label: "Summary format", type: "long", default: summary, binds: [{ step: "summary", field: "text", template: report }] }
      ],
      slots: [checks([agent("Verify findings", "Verifier", "Check each finding in {{reviewers}} against {{change}}. Reject findings without evidence.")])]
    })
}

function researchBrief() {
  const sources = [
    { name: "Evidence", role: "Researcher", text: "Find primary sources that answer {{question}}. Quote each one with its link." },
    { name: "Counterpoints", role: "Critic", text: "Find counterexamples and competing explanations for {{question}}. Cite each source." }
  ]
  const format = "Lead with the answer. Separate evidence from uncertainty."
  const report = "Answer {{question}} from {{sources}}. $value Cite every claim."
  return define("Research brief", "Independent sources feed one cited answer after a citation check.",
    [{ key: "question", label: "Question", type: "Any" }],
    [
      block("gather", "Sources", { key: "sources", ...paths(sources), text: "Combine the findings. Keep each citation and explain disagreements." }),
      slotBlock("checks", "Additional checks"),
      block("eval", "Citation check", { key: "suite", text: "Score {{sources}}. Every claim needs a source that supports it.", threshold: "80" }),
      block("output", "Brief", { key: "brief", text: report.replace("$value", format) })
    ],
    {
      outputs: [
        { key: "brief", label: "Brief", type: "Text", from: "brief" },
        { key: "evidence", label: "Evidence", type: "Text", from: "sources" },
        { key: "verdict", label: "Verdict", type: "Verdict", from: "suite" }
      ],
      settings: [
        { key: "sources", label: "Sources", type: "paths", default: sources, binds: [{ step: "sources", paths: true }] },
        pass("80"),
        { key: "format", label: "Brief format", type: "long", default: format, binds: [{ step: "brief", field: "text", template: report }] }
      ],
      slots: [checks([])]
    })
}

function releaseCheck() {
  const rubric = "All tests pass.\nNo regression is unexplained."
  const suite = "Score {{tests}} and the supplied check results for {{release}}. A failed required check scores 0. Required checks:\n$value"
  return define("Release check", "Tests and regression checks score a release before a person approves it.",
    [{ key: "release", label: "Release", type: "Any" }],
    [
      block("tool", "Run tests", { key: "tests", role: "Tests", text: "Run the test suite for {{release}} and return every failure." }),
      slotBlock("checks", "Additional checks"),
      block("eval", "Release checks", { key: "suite", text: suite.replace("$value", rubric), threshold: "90" }),
      gate("Present the test results and failed checks. Ask whether to release."),
      block("output", "Release report", { key: "report", text: "Report {{tests}} and {{suite}} for {{release}}. List what blocks the release. Do not publish or deploy." })
    ],
    {
      outputs: [
        { key: "report", label: "Report", type: "Text", from: "report" },
        { key: "tests", label: "Test results", type: "Text", from: "tests" },
        { key: "verdict", label: "Verdict", type: "Verdict", from: "suite" }
      ],
      settings: [
        { key: "tool", label: "Test tool", type: "text", default: "Tests", binds: [{ step: "tests", field: "role" }] },
        { key: "required", label: "Required checks", type: "long", default: rubric, binds: [{ step: "suite", field: "text", template: suite }] },
        pass("90"),
        approval("always")
      ],
      slots: [checks([agent("Regressions", "Release reviewer", "Compare {{tests}} with the previous release of {{release}}. List every regression.")])]
    })
}

export const standardComponents = [
  { id: "c09753578d69b7a6663ea6b763706ab4", child: codeReview() },
  { id: "ed91959a1f197dd5a885e578aa036ec1", child: researchBrief() },
  { id: "2c8afeeaca6a05b88f155850421a41cd", child: releaseCheck() }
]
const byId = new Map(standardComponents.map(({ id, child }) => [id, child]))
export const loadStandard = id => byId.has(id) ? structuredClone(byId.get(id)) : undefined
