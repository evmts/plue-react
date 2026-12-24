// One validated writer for block settings. The inspector, inline controls and
// connected agents all change a block through these functions.
import { checkProblem, checkTypes, makeCheck, MAX_CHECKS } from "./checks.mjs"
import { decides, formatCondition, scored } from "./conditions.mjs"
import { controlProblem, controlTypes, efforts, settingKeys, settingsFor, takesModel } from "./controls.mjs"

const line = (value, label, max) => {
  if (typeof value !== "string" || value.length > max || /[\r\n]/.test(value)) throw new Error(`Enter one line of up to ${max} characters for ${label}.`)
  return value.trim()
}

export function readCheck(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.kind !== "string" || !Object.hasOwn(checkTypes, raw.kind)) {
    throw new Error("Choose a check kind: " + Object.keys(checkTypes).join(", ") + ".")
  }
  const fields = {}
  if (raw.name !== undefined) fields.name = line(raw.name, "the check name", 80)
  if (raw.value !== undefined) {
    if (!["string", "number"].includes(typeof raw.value) || String(raw.value).length > 2000) throw new Error("Enter up to 2,000 characters for the check value.")
    fields.value = String(raw.value)
  }
  if (raw.weight !== undefined) fields.weight = String(raw.weight)
  if (raw.required !== undefined) {
    if (typeof raw.required !== "boolean") throw new Error("required must be true or false.")
    fields.required = raw.required
  }
  if (raw.drop !== undefined) {
    if (raw.kind !== "regression") throw new Error("Only a regression check has an allowed drop.")
    fields.drop = String(raw.drop)
  }
  const check = makeCheck(raw.kind, fields)
  const issue = checkProblem(check)
  if (issue) throw new Error(issue)
  return check
}

export function applySettings(step, args) {
  const fields = settingsFor(step.kind)
  const changed = {}
  for (const key of settingKeys) {
    if (args[key] === undefined) continue
    // Repeat and Eval own these two fields and validate them with the flow.
    if (!Object.hasOwn(fields, key)) {
      if (["limit", "threshold"].includes(key) && step[key] !== undefined) continue
      throw new Error(`Block kind "${step.kind}" does not have a ${key} field.`)
    }
    const field = fields[key]
    const value = String(args[key]).trim()
    if (field.options && !Object.hasOwn(field.options, value)) {
      throw new Error(`Set ${key} to one of: ${Object.keys(field.options).join(", ")}.`)
    }
    changed[key] = value
  }
  if (args.checks !== undefined) {
    if (step.kind !== "suite") throw new Error("Only an Eval suite has checks.")
    if (!Array.isArray(args.checks) || !args.checks.length || args.checks.length > MAX_CHECKS) throw new Error(`Provide 1 to ${MAX_CHECKS} checks.`)
    changed.checks = args.checks.map(readCheck)
  }
  if ((args.model !== undefined || args.effort !== undefined) && !takesModel(step.kind)) {
    throw new Error(`Block kind "${step.kind}" does not choose a model.`)
  }
  if (args.model !== undefined) {
    const model = line(args.model, "the model", 120)
    if (model.includes("`")) throw new Error("Enter a model name without backticks.")
    changed.model = model || undefined
  }
  if (args.effort !== undefined) {
    if (args.effort && !efforts.includes(args.effort)) throw new Error("Set effort to one of: " + efforts.join(", ") + ".")
    changed.effort = args.effort || undefined
  }
  const next = { ...step, ...changed }
  const issue = controlProblem(next)
  if (issue && Object.hasOwn(changed, issue.field)) throw new Error(issue.message)
  for (const [key, value] of Object.entries(changed)) {
    if (value === undefined) delete step[key]
    else step[key] = value
  }
}

// A verdict or score pin becomes the typed condition of a decision.
export function pinText(source, target, key, { pin, op, value }) {
  if (!["verdict", "score"].includes(pin)) throw new Error("pin must be verdict or score.")
  if (!scored(source)) throw new Error(`"${source.name}" has no ${pin} pin. Use an Eval or Eval suite.`)
  if (!decides(target)) throw new Error(target.kind === "branch"
    ? `"${target.name}" needs exactly two paths to use a ${pin}.` : `A ${pin} connects to If / else or Repeat.`)
  return formatCondition({ key, pin, op, value })
}

export const serializeSettings = step => ({
  ...Object.fromEntries(Object.keys(settingsFor(step.kind)).map(key => [key, step[key]])),
  ...(step.checks ? { checks: step.checks } : {}),
  ...(step.model ? { model: step.model } : {}),
  ...(step.effort ? { effort: step.effort } : {}),
  ...(scored(step) ? { outputPins: ["result", "verdict", "score"] } : {})
})

export const describeSettings = kind => ({
  ...(Object.keys(controlTypes[kind]?.settings ?? {}).length ? { settings: controlTypes[kind].settings } : {}),
  ...(kind === "suite" ? { checkKinds: Object.fromEntries(Object.entries(checkTypes).map(([id, { label, param }]) => [id, { label, value: param }])) } : {}),
  ...(takesModel(kind) ? { modelSettings: { model: "Model name", effort: efforts } } : {})
})

const text = description => ({ type: ["string", "number"], description })
// Shared by the add_block and update_block tool schemas.
export const settingProperties = {
  concurrency: text("Map: items at once, 1 to 6"),
  need: text("Quorum: required successes"),
  delay: text("Retry: seconds before the first retry"),
  backoff: { type: "string", enum: ["exponential", "fixed"], description: "Retry backoff" },
  seconds: text("Timeout: time limit in seconds"),
  mode: { type: "string", enum: ["read", "write"], description: "Memory action" },
  namespace: { type: "string", description: "Memory namespace" },
  retention: { type: "string", enum: ["session", "7", "30", "forever"], description: "Memory retention" },
  scoring: { type: "string", enum: ["all", "weighted"], description: "Eval suite pass rule" },
  checks: {
    type: "array", description: "Eval suite checks, in order",
    items: {
      type: "object", required: ["kind"], additionalProperties: false,
      properties: {
        kind: { type: "string", enum: Object.keys(checkTypes) }, name: { type: "string" }, value: text("Rubric, expected value or limit"),
        weight: text("1 to 100"), required: { type: "boolean" }, drop: text("Regression: allowed drop")
      }
    }
  },
  model: { type: "string", description: "Model for this step. Empty uses the run's model." },
  effort: { type: "string", enum: ["", ...efforts], description: "Reasoning effort" }
}
export const pinProperties = {
  pin: { type: "string", enum: ["verdict", "score"], description: "Use a typed Eval output as an If / else or Repeat condition" },
  op: { type: "string", enum: ["at least", "below"], description: "Score comparison" },
  value: text("pass or fail for a verdict, or a score from 0 to 100")
}
