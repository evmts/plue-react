// These helpers only author ordinary editor blocks. Opening a catalog entry
// always copies the entire outline, including every path and its trigger.
import { block, types } from "./blocks.mjs"

export const task = (name, text, role = "Specialist") => block("agent", name, { text, role })
export const use = (role, text, name = role) => block("tool", name, { text, role })
export const ask = (text, name = "Human approval") => block("approve", name, { text })
export const result = (name, text) => block("output", name, { text })
export const loop = (name, text, steps, limit = 3) => block("repeat", name, { text, lists: [steps], limit: String(limit) })
function paths(kind, name, text, lanes) {
  return block(kind, name, { text, labels: Object.keys(lanes), lists: Object.values(lanes).map(item => [item].flat()) })
}
export const fanOut = (name, lanes, text) => paths("fanout", name, text, lanes)
export const choose = (name, text, lanes) => paths("branch", name, text, lanes)
export const together = (name, lanes, text = "Combine the labeled results. Keep sources and disagreements visible.") =>
  paths("parallel", name, text, lanes)
export const input = (text, ...steps) => ({ trigger: block("manual", "Start", { text }), steps })
export const scheduled = (text, steps, days = "*", time = types.schedule.time) =>
  ({ trigger: block("schedule", "Schedule", { text, days, time }), steps })
export const pull = (...steps) => ({ trigger: block("pull", "On pull request"), steps })
export const push = (...steps) => ({ trigger: block("push", "On push"), steps })
export const checks = () => together("Run checks", {
  Lint: use("Linter", "Run project lint checks and record diagnostics."),
  Test: use("Test runner", "Run affected tests and include failing cases."),
  Build: use("Build", "Build affected targets and record compilation errors.")
}, "Report the verdict of each check. Fail the suite if any check failed or did not run.")
export const verdict = () => result("Verdict", "Report pass, fail or blocked with the evidence and next action.")
export const review = () => task("Review", "Check the work against the original goal. Return pass or specific revisions backed by evidence.", "Reviewer")
export const report = () => result("Report", "Summarize the results with evidence, unresolved items and next steps.")
export const quiet = () => result("No alert", "Record the outcome without notifying anyone.")
export const parallelWork = (name, labels, text) => together(name,
  Object.fromEntries(labels.map(label => [label, task(label, text + " Your assignment is " + label + ".")])))
