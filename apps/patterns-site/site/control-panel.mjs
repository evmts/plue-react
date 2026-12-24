// Inspector sections for settings, checks and typed conditions, and the few
// controls a block shows on the canvas when it is large enough to edit there.
import { checkTypes, MAX_CHECKS } from "./checks.mjs"
import { decides, parseCondition, scored } from "./conditions.mjs"
import { efforts, settingsFor, takesModel } from "./controls.mjs"
import { conditionSources, outputKey } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"

const options = (entries, current) => entries.map(([value, label]) =>
  `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(label)}</option>`).join("")
const effortOptions = [["", "Default"], ...efforts.map(value => [value, value[0].toUpperCase() + value.slice(1)])]

// These fields use the inspector's ordinary data-field editing.
export const settingInputs = step => Object.entries(settingsFor(step.kind)).map(([key, field]) => `<label>${field.label}${field.options
  ? `<select data-field="${key}">${options(Object.entries(field.options), step[key])}</select>`
  : `<input data-field="${key}" value="${esc(step[key])}" ${field.min === undefined ? 'type="text" maxlength="64"' : `type="number" step="1" min="${field.min}" max="${field.max}"`}>`}</label>`).join("")

export const modelInputs = step => takesModel(step.kind) ? `<div class="field-pair">
  <label>Model<input data-field="model" value="${esc(step.model ?? "")}" type="text" maxlength="120" placeholder="Run default" autocomplete="off" spellcheck="false"></label>
  <label>Effort<select data-field="effort">${options(effortOptions, step.effort ?? "")}</select></label></div>` : ""

export function checksEditor(step) {
  if (step.kind !== "suite") return ""
  const field = (i, part, label, content) => `<label>${label}${content.replace(/^<(\w+)/, `<$1 data-check-part="${part}" data-i="${i}"`)}</label>`
  return `<section class="checks-editor"><strong>Checks</strong><ol>${step.checks.map((check, i) => {
    const type = checkTypes[check.kind]
    const value = type.number ? `<input type="number" step="1" min="${type.number[0]}" max="${type.number[1]}" value="${esc(check.value)}">`
      : `<textarea rows="${check.kind === "judge" ? 4 : 2}" maxlength="2000">${esc(check.value)}</textarea>`
    return `<li><details data-check-item="${i}"><summary>${icon("check-" + check.kind, 16)}<span>${esc(check.name)}</span></summary>
      ${field(i, "name", "Name", `<input type="text" maxlength="80" value="${esc(check.name)}">`)}
      ${field(i, "value", type.param, value)}
      ${check.kind === "regression" ? field(i, "drop", "Allowed drop", `<input type="number" step="1" min="0" max="100" value="${esc(check.drop)}">`) :
        field(i, "weight", "Weight", `<input type="number" step="1" min="1" max="100" value="${esc(check.weight)}">`)}
      <label class="check"><input type="checkbox" data-check-part="required" data-i="${i}" ${check.required ? "checked" : ""}>Required</label></details>
      <span class="check-tools"><button data-check-move="${i}" data-by="-1" title="Move ${esc(check.name)} up" aria-label="Move ${esc(check.name)} up" ${i ? "" : "disabled"}>${icon("down", 15)}</button>
        <button data-check-move="${i}" data-by="1" title="Move ${esc(check.name)} down" aria-label="Move ${esc(check.name)} down" ${i < step.checks.length - 1 ? "" : "disabled"}>${icon("down", 15)}</button>
        <button data-check-remove="${i}" title="Remove ${esc(check.name)}" aria-label="Remove ${esc(check.name)}">${icon("close", 15)}</button></span></li>`
  }).join("")}</ol>
    <select data-check-add aria-label="Add check" ${step.checks.length < MAX_CHECKS ? "" : "disabled"}><option value="">Add check…</option>${
      options(Object.entries(checkTypes).map(([kind, { label }]) => [kind, label]), "")}</select></section>`
}

export const checkTiles = query => Object.entries(checkTypes)
  .filter(([, { label }]) => ("checks" + label).toLowerCase().replace(/[- /]+/g, "").includes(query.toLowerCase().replace(/[- /]+/g, "")))
  .map(([kind, { label }]) => `<button class="check-tile rose" draggable="true" data-check-kind="${kind}" title="Add ${label} to an Eval suite">${icon("check-" + kind, 16)}${label}</button>`)
  .join("")

// Offered only where a scored result is in scope. Judgment stays the default.
export function conditionEditor(flow, step) {
  if (!decides(step)) return ""
  const condition = parseCondition(step.text), sources = conditionSources(flow, step).filter(scored)
  if (!sources.length) return ""
  const picked = condition && sources.findIndex(source => outputKey(source) === condition.key)
  const current = condition ? picked + ":" + condition.pin : ""
  return `<div class="condition-editor"><label>Decide by<select data-condition="source">
    <option value="">Agent judgment</option>${sources.flatMap((source, i) => ["verdict", "score"].map(pin =>
      `<option value="${i}:${pin}" ${current === i + ":" + pin ? "selected" : ""}>${esc(source.name)} · ${pin}</option>`)).join("")}</select></label>
    ${!condition ? "" : condition.pin === "verdict"
      ? `<label>When it<select data-condition="value">${options([["pass", "Passes"], ["fail", "Fails"]], condition.value)}</select></label>`
      : `<div class="field-pair"><label>Score<select data-condition="op">${options([["at least", "At least"], ["below", "Below"]], condition.op)}</select></label>
        <label>Value<input data-condition="value" type="number" step="1" min="0" max="100" value="${condition.value}"></label></div>`}</div>`
}

// At most two controls fit beside a block's name.
export function inlineFields(step) {
  const settings = Object.entries(settingsFor(step.kind))
  const number = (key, label, min, max, value = step[key]) => `<label title="${esc(label)}"><span>${esc(label)}</span><input data-inline="${key}" type="number" step="1" min="${min}" max="${max}" value="${esc(value)}" aria-label="${esc(label)}"></label>`
  const choice = (key, label, list, value = step[key]) => `<label title="${esc(label)}"><select data-inline="${key}" aria-label="${esc(label)}">${options(list, value ?? "")}</select></label>`
  const typed = ["branch", "repeat"].includes(step.kind) && parseCondition(step.text)
  const condition = typed && (typed.pin === "score" ? number("condition", typed.op === "below" ? "Below" : "At least", 0, 100, typed.value)
    : choice("condition", "Condition", [["pass", "Passes"], ["fail", "Fails"]], typed.value))
  if (step.kind === "repeat") return number("limit", "Up to", 1, 20) + (condition || "")
  if (step.kind === "eval") return number("threshold", "Pass at", 0, 100)
  if (step.kind === "agent" || step.kind === "output") {
    return `<label title="Model"><input data-inline="model" type="text" maxlength="120" value="${esc(step.model ?? "")}" placeholder="Model" aria-label="Model" spellcheck="false"></label>` +
      choice("effort", "Effort", [["", "Effort"], ...effortOptions.slice(1)])
  }
  const short = { limit: { map: "Items", retry: "Tries", debate: "Rounds", optimizer: "Rounds" }[step.kind], concurrency: "At once", need: "Need",
    delay: "Wait s", seconds: "Seconds", threshold: step.kind === "suite" ? "Pass at" : "Target" }
  return settings.filter(([, field]) => field.min !== undefined).slice(0, 2).map(([key, field]) => number(key, short[key], field.min, field.max)).join("") ||
    (step.kind === "memory" ? choice("mode", "Action", Object.entries(settingsFor("memory").mode.options)) : "") || condition || ""
}
