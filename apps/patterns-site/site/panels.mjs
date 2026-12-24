import { connectors } from "./connector-catalog.mjs"
import { installTargets } from "./codegen.mjs"
import { days, events, formats, hasPaths, isFork, isTrigger, lanes, templates, types } from "./flow.mjs"
import { tile } from "./canvas.mjs"
import { componentLabel, shelf } from "./component-frame.mjs"
import { checksEditor, checkTiles, modelInputs, settingInputs } from "./control-panel.mjs"
import { isFramed } from "./controls.mjs"
import { esc, icon } from "./icons.mjs"

const button = (action, glyph, label, css = "btn") =>
  `<button class="${css}" data-action="${action}" title="${label}">${icon(glyph)}${label}</button>`
const heading = (name, action = "close") =>
  `<div class="heading"><h2>${name}</h2><button data-action="${action}" title="Close" aria-label="Close">${icon("close")}</button></div>`

export function palette(query = "", stepsOnly = false) {
  const show = globalThis.document?.querySelector("[data-shelf][aria-pressed=true]")?.dataset.shelf ?? "all"
  const components = show === "all" || show === "components" ? shelf(query) : ""
  const normalize = value => value.toLowerCase().replace(/[- /]+/g, "")
  const groups = new Map()
  for (const [kind, { label, group }] of Object.entries(types)) {
    if ((stepsOnly && isTrigger(kind)) || !normalize(group + label).includes(normalize(query))) continue
    if (show === "components" || (show === "evaluators") !== ["eval", "suite"].includes(kind) && show !== "all") continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(tile(kind))
  }
  const checks = !stepsOnly && (show === "evaluators" || (query && show === "all")) && checkTiles(query)
  if (checks) groups.set("Checks", [checks])
  return components + [...groups].map(([title, tiles]) => `<section><h3>${title}</h3>${tiles.join("")}</section>`).join("") ||
    (components ? "" : '<p class="muted">No matching blocks</p>')
}

const connectorRole = item => `connectors.${item.service}.${item.name}`
const actions = connectors.filter(item => item.kind !== "event").sort((a, b) => a.service.localeCompare(b.service))
const eventTypes = connectors.filter(item => item.kind === "event")

function connectorPicker() {
  return `<div><label for="connector-action">Connector action</label><select id="connector-action" aria-describedby="connector-fields">
    <option value="" disabled>Choose an action</option>
    ${["read", "write"].map(kind => `<optgroup label="${kind === "read" ? "Read" : "Write"}">
      ${actions.filter(item => item.kind === kind).map(item =>
        `<option value="${esc(connectorRole(item))}">${esc(item.service)} · ${esc(item.name)}</option>`).join("")}
    </optgroup>`).join("")}
  </select><span class="muted" id="connector-fields" aria-live="polite"></span></div>`
}

export function syncConnector(inspector, role) {
  const action = actions.find(item => connectorRole(item) === role?.trim())
  inspector.querySelector("#connector-action").value = action ? connectorRole(action) : ""
  inspector.querySelector("#connector-fields").textContent = action
    ? `Example inputs · ${action.fields.join(", ")}`
    : "Choose an action or enter a custom tool name."
}

export function settings(step, outputs = "", call = "") {
  const { kind } = step
  const type = types[kind]
  const input = (key, title, attributes = 'type="text" maxlength="80"') =>
    `<label>${title}<input data-field="${key}" value="${esc(step[key] ?? "")}" ${attributes}></label>`
  const select = (key, title, options) => `<label>${title}<select data-field="${key}">${Object.entries(options)
    .map(([value, label]) => `<option value="${value}" ${step[key] === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>`
  const triggers = Object.fromEntries(Object.keys(types).filter(isTrigger).map(k => [k, types[k].label]))
  const component = componentLabel(step)
  return `${heading(component ? "Component settings" : "Block settings", "deselect")}
    <div class="config">
      ${component}<div class="type-label ${type.color}"><span class="glyph">${icon(kind, 20)}</span>${type.label}</div>
      ${isTrigger(kind) ? select("kind", "Trigger", triggers) : ""}
      ${input("name", "Block name")}
      ${call || `
      ${kind === "tool" ? connectorPicker() : ""}
      ${step.role !== undefined ? input("role", kind === "agent" ? "Agent role" : "Tool name") : ""}
      ${kind === "tool" ? '<p class="muted" id="tool-binding"></p>' : ""}
      ${kind === "pull" ? select("event", "Activity", events) : ""}
      ${kind === "schedule" ? select("days", "Run on", days) + input("time", "Time (UTC)", 'type="time"') : ""}
      ${kind === "schedule" ? '<p class="muted" id="schedule-preview"></p>' : ""}
      ${kind === "eval" ? input("threshold", "Passing score (0–100)", 'type="number" min="0" max="100" step="1"') : ""}
      ${kind === "repeat" ? input("limit", "Maximum iterations", 'type="number" min="1" max="20"') : ""}
      ${settingInputs(step)}${checksEditor(step)}${modelInputs(step)}
      ${type.quiet ? "" : kind === "memory" ? input("text", type.field, 'type="text" maxlength="64" spellcheck="false"') :
        kind === "pull" || kind === "push" ? input("text", type.field, 'type="text" maxlength="255"') :
        `<label>${type.field}<textarea rows="6" data-field="text" maxlength="6000">${esc(step.text)}</textarea></label>`}
      ${kind === "tool" ? `<details class="muted"><summary>Incoming events (${eventTypes.length})</summary>
        <p>Configure these triggers on your host.</p>
        ${eventTypes.map(item => `<p>${esc(connectorRole(item))} · ${esc(item.fields.join(", "))}</p>`).join("")}
      </details>` : ""}
      ${kind === "manual" ? namedInputs(step.inputs ?? []) : outputs}
      ${isFork(kind) || ["agent", "output", "tool"].includes(kind) ? select("format", "Expected output", formats) : ""}
      ${step.format && step.format !== "text" ? input("fields", formatLabels[step.format], 'type="text" maxlength="300"') : ""}
      `}
      ${isTrigger(kind) ? button("test-trigger", "bolt", "Test trigger") : ""}
      <div class="paths">${lanes(step).map((label, i) => `<div>
        ${isFramed(kind) ? button("lane-0", "plus", kind === "repeat" ? "Add inside repeat" : "Add inside") :
          !hasPaths(kind) ? `<span>${esc(label)}</span><button data-action="lane-${i}" title="Append step to ${esc(label)}">${icon("plus")}</button>` :
          `<input aria-label="Path ${i+1} name" data-lane="${i}" maxlength="48" value="${esc(label)}">
           <button data-action="lane-${i}" title="Append step to path ${i+1}">${icon("plus")}</button>
           ${step.lists.length > 2 && !step.lists[i].length ? `<button data-action="drop-${i}" title="Remove empty path">${icon("delete")}</button>` : ""}`}
      </div>`).join("")}
      ${hasPaths(kind) && step.lists.length < 6 ? button("extend", "plus", "Add path") : ""}</div>
    </div>
    <div class="config-actions">
      ${button("after", "plus", "Add step after")}
      ${isTrigger(kind) ? "" : `
        ${button("wrap", "repeat", "Wrap in repeat")}
        <div>${button("make-component", "box", "Make component")}${button("select-range", "blocks", "Select range")}</div>${button("convert-child", "flow", "Convert to subflow")}<div>${button("duplicate", "copy", "Duplicate")}${button("move", "move", "Move")}</div>
        ${button("delete", "delete", "Delete block", "danger")}`}
    </div>`
}

const formatLabels = {
  json: "JSON keys (comma-separated)",
  checklist: "Checklist items (optional)",
  verdict: "Verdict choices (comma-separated)"
}

function namedInputs(inputs) {
  return `<section class="named-inputs">
    <div>Named inputs<button data-action="add-input" ${inputs.length === 8 ? "disabled" : ""}>${icon("plus", 15)}Add input</button></div>
    ${inputs.map(({ key, label }, i) => `<div data-input-index="${i}">
      <input data-input-field="key" aria-label="Input ${i+1} key" placeholder="Key" pattern="[a-z0-9\\-]+" required maxlength="40" value="${esc(key)}">
      <input data-input-field="label" aria-label="Input ${i+1} label" placeholder="Label" required maxlength="80" value="${esc(label)}">
      <button data-action="remove-input-${i}" title="Remove input ${i+1}">${icon("close", 16)}</button>
    </div>`).join("")}
    <small role="alert"></small>
  </section>`
}

export function picker() {
  return heading("Insert step") + button("patterns", "book", "Insert pattern") + `<div class="choices">${palette("", true)}</div>`
}

export function templatePanel(variants = "") {
  return heading("Templates and drafts") + button("guide", "book", "Browse all patterns") + `<div class="options">${Object.entries(templates).map(([key, make]) =>
    button("template-" + key, make().trigger.kind, key === "blank" ? "Blank flow" : make().name)
  ).join("")}</div>${variants}<div class="foot draft-actions">${button("import-skill", "file", "Import SKILL.md")}${button("save", "download", "Save draft")}${button("load", "upload", "Open draft")}</div>`
}

export function importPanel() {
  return heading("Import SKILL.md") + `
    <p>Review the converted steps before installing. Only the Markdown file and supported settings are imported. Keep companion files separately.</p>
    <div class="config"><label>Paste SKILL.md
      <textarea id="skill-import-text" rows="12" spellcheck="false" placeholder="# My skill" autofocus></textarea>
    </label></div>
    <div class="foot"><span role="alert"></span>${button("apply-import-skill", "upload", "Import into canvas", "btn primary")}</div>`
}

export function skillPanel(skill = {}) {
  const field = (key, label, placeholder, max) =>
    `<label>${label}<input name="${key}" type="text" maxlength="${max}" placeholder="${placeholder}" value="${esc(key === "capabilities" ? skill.capabilities?.join(", ") ?? "" : skill[key] ?? "")}"></label>`
  return heading("Skill settings") + `
    <form id="skill-settings" autocomplete="off">
      <div class="config">
        ${field("slug", "Skill name", "Generate from flow title", 64)}
        ${field("description", "Activation description", "Generate from trigger", 1024)}
        ${field("allowedTools", "Allowed tools", "e.g. Read Grep Glob", 500)}
        ${field("capabilities", "Capabilities", "e.g. fs.read, git.read", 2624)}
        ${field("model", "Preferred model", "e.g. claude-sonnet-4-6", 120)}
        <label class="check"><input name="disableModelInvocation" type="checkbox" ${skill.disableModelInvocation ? "checked" : ""}>Disable automatic model invocation</label>
      </div>
      <div class="foot"><span role="alert"></span>${button("save-skill-settings", "check", "Save settings", "btn primary")}</div>
    </form>`
}

export function linkPanel(url) {
  return heading("Copy link") + `<textarea rows="4" aria-label="Link" readonly>${esc(url)}</textarea>`
}

const tabs = {
  prompt: ["plus", "Add to project"], preview: ["file", "SKILL.md"], install: ["upload", "Install"],
  typescript: ["code", "Smithers TS"], trigger: ["bolt", "Trigger"]
}

export function requirementsPanel({ uses, dependencies }) {
  const items = [
    ["Packages", dependencies.typescriptPackages.join(", ")],
    ["Services", dependencies.services.join(", ")],
    ["Runtime", dependencies.runtime?.join(", ")],
    ["Trigger", dependencies.trigger],
    ["Capabilities", uses.capabilities?.join(", ")],
    ["Model", uses.model],
    ["Allowed tools", uses.allowedTools]
  ]
  for (const [label, refs] of [["Tool", uses.tools], ["Agent", uses.agents]]) {
    for (const { ref, steps } of refs ?? []) items.push([label, ref + " · " + (steps.length > 1 ? "steps " : "step ") + steps.join(", ")])
  }
  return `<details class="requirements"><summary>Project requirements</summary><ul>${items.filter(([, value]) => value)
    .map(([label, value]) => `<li><b>${label}</b> ${esc(value)}</li>`).join("")}</ul></details>`
}

export function preview({ name, trigger }, active, text, target, status, live, facts = [], manifest) {
  const host = trigger.on !== "manual"
  const install = active === "install"
  const prompt = active === "prompt"
  const hints = {
    prompt: `Paste this into your agent at the project root to install a skill that calls the workflow. Review changes before the agent enables a trigger.`,
    preview: `Save as <code>${esc(name)}/SKILL.md</code> in your agent’s skills folder.${host ? " Trigger inactive until registered on a host." : ""}`,
    trigger: "Add this row to <code>contributes.triggers</code> on your Smithers host. Exporting leaves the trigger inactive.",
    typescript: live ? `Installed program · ${esc(live.name)}. Includes its action implementations and <code>run</code>.` : `Save as <code>.smithers/flows/${esc(name)}/flow.ts</code> and provide the action implementations.`,
    install: `<div class="pills" role="group" aria-label="Install target">
      ${Object.entries(installTargets).map(([key, spec]) =>
        `<button data-action="install-target-${key}" aria-pressed="${key === target}">${spec.label}</button>`).join("")}
      </div><p>Writes or replaces <code>${esc(installTargets[target].dir(name))}/SKILL.md</code></p>`
  }
  const filename = active === "trigger" ? "trigger" : active === "typescript" ? "flow.ts" : "SKILL.md"
  return heading("Export skill") + `<div class="tabs" role="tablist" aria-label="Export format">
    ${Object.entries(tabs).map(([key, [glyph, label]]) => `<button role="tab" aria-selected="${active === key}" tabindex="${active === key ? 0 : -1}"
      class="${active === key ? "current" : ""}" data-action="${key}" title="${label}" id="tab-${key}" aria-controls="export-panel">
      ${icon(glyph, 16)}${label}${key === "trigger" && host ? '<span class="dot" aria-hidden="true"></span>' : ""}</button>`).join("")}
    </div>
    <div role="tabpanel" id="export-panel" aria-labelledby="tab-${active}">
      ${install ? hints.install : `<p>${hints[active]}</p>`}
      ${prompt ? `<ul class="facts" aria-label="In this prompt">${facts.map(fact => `<li>${esc(fact)}</li>`).join("")}</ul>` : ""}
      ${prompt && manifest ? requirementsPanel(manifest) : ""}
      <pre tabindex="0">${esc(text)}</pre>
      ${install && typeof window.__smithersMcp?.installSkill === "function" ? button("mcp-install", "box", "Install to workspace") : ""}
    </div>
    <div class="foot">
      <span class="export-status" role="status">${status ? icon("check", 15) + esc(status) : ""}</span>
      ${install || prompt ? "" : button("copy", "copy", "Copy")}
      ${install || active === "preview" ? button("download-zip", "box", "Download ZIP") : ""}
      ${prompt ? button("copy", "copy", "Copy prompt", "btn primary") :
        install ? button("copy", "copy", "Copy command", "btn primary") : button("download", "download", "Download " + filename, "btn primary")}
    </div>`
}
