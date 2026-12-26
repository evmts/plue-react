/**
 * Opt-in edits for an existing, explicitly named Bun job.
 * @since 1.0.0
 */

import { parse } from "yaml"
import { isRecord } from "../inventory/Values.vibe"

const local = "./.github/actions/setup-smithers"
const bad = () => new Error("Expected one simple Bun setup step after checkout in a read-only workflow.")

/**
 * Keep comments, formatting, step conditions and unrelated jobs byte for byte.
 * Check that parsing the new text changes only the selected step.
 * @category constructors
 * @since 1.0.0
 */
export const wireBun = (text: string): string => {
  const workflow: unknown = parse(text)
  if (
    !isRecord(workflow) || !isRecord(workflow.jobs) || !isRecord(workflow.permissions) ||
    Object.values(workflow.permissions).some((value) => value !== "read" && value !== "none") ||
    /pull_request_target|workflow_run/.test(JSON.stringify(workflow.on))
  ) throw bad()
  const candidates: Array<Record<string, unknown>> = []
  for (const job of Object.values(workflow.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue
    let checkout = false
    for (const step of job.steps) {
      if (!isRecord(step) || typeof step.uses !== "string") continue
      if (step.uses.startsWith("actions/checkout@")) {
        const inputs = step.with
        checkout = step.if === undefined && (inputs === undefined ||
          (isRecord(inputs) && inputs.repository === undefined &&
            (inputs.path === undefined || inputs.path === "." || inputs.path === "./")))
      }
      if (step.uses !== local && !step.uses.startsWith("oven-sh/setup-bun@")) continue
      if (!checkout || job.permissions !== undefined || job.environment !== undefined) throw bad()
      candidates.push(step)
    }
  }
  const step = candidates[0]
  if (!step || candidates.length !== 1) throw bad()
  if (step.uses === local) return text
  if (
    !isRecord(step.with) || Object.keys(step.with).join() !== "bun-version" ||
    typeof step.with["bun-version"] !== "string" || !/^\d+\.\d+\.\d+$/.test(step.with["bun-version"])
  ) throw bad()
  const source =
    /^([ ]*)- uses: oven-sh\/setup-bun@[\w.-]+((?:\r?\n\1 {2}if: [^\r\n]+)?)\r?\n\1 {2}with:\r?\n\1 {4}bun-version: ['"]?\d+\.\d+\.\d+['"]?(?=\r?$)/m
  const next = text.replace(source, "$1- uses: " + local + "$2")
  step.uses = local
  delete step.with
  if (JSON.stringify(parse(next)) !== JSON.stringify(workflow)) throw bad()
  return next
}
