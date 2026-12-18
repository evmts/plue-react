import { days, events, isTrigger, lanes, templates, types } from "./flow.mjs"
import { tile } from "./canvas.mjs"
import { esc, icon } from "./icons.mjs"

const button = (action, glyph, label, css = "btn") =>
  `<button class="${css}" data-action="${action}" title="${label}">${icon(glyph)}${label}</button>`
const heading = (name, action = "close") =>
  `<div class="heading"><h2>${name}</h2><button data-action="${action}" title="Close" aria-label="Close">${icon("close")}</button></div>`

export function palette(query = "", stepsOnly = false) {
  const groups = new Map()
  for (const [kind, { label, group }] of Object.entries(types)) {
    if ((stepsOnly && isTrigger(kind)) || !(group + " " + label).toLowerCase().includes(query.trim().toLowerCase())) continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(tile(kind))
  }
  return [...groups].map(([title, tiles]) => `<section><h3>${title}</h3>${tiles.join("")}</section>`).join("") ||
    '<p class="muted">No matching blocks</p>'
}

export function settings(step, outputs = "") {
  const { kind } = step
  const type = types[kind]
  const input = (key, title, attributes = 'type="text" maxlength="80"') =>
    `<label>${title}<input data-field="${key}" value="${esc(step[key])}" ${attributes}></label>`
  const select = (key, title, options) => `<label>${title}<select data-field="${key}">${Object.entries(options)
    .map(([value, label]) => `<option value="${value}" ${step[key] === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>`
  const triggers = Object.fromEntries(Object.keys(types).filter(isTrigger).map(k => [k, types[k].label]))
  return `${heading("Block settings", "deselect")}
    <div class="config">
      <div class="type-label ${type.color}"><span class="glyph">${icon(kind, 20)}</span>${type.label}</div>
      ${isTrigger(kind) ? select("kind", "Trigger", triggers) : ""}
      ${input("name", "Block name")}
      ${step.role !== undefined ? input("role", kind === "agent" ? "Agent role" : "Tool name") : ""}
      ${kind === "pull" ? select("event", "Activity", events) : ""}
      ${kind === "schedule" ? select("days", "Run on", days) + input("time", "Time (UTC)", 'type="time"') : ""}
      ${kind === "repeat" ? input("limit", "Maximum iterations", 'type="number" min="1" max="20"') : ""}
      ${kind === "pull" || kind === "push" ? input("text", type.field, 'type="text" maxlength="255"') :
        `<label>${type.field}<textarea rows="6" data-field="text" maxlength="6000">${esc(step.text)}</textarea></label>`}
      ${outputs}
      ${isTrigger(kind) && kind !== "manual" ? '<p class="muted">Connect this trigger on your Smithers host after export.</p>' : ""}
      <div class="paths">${lanes(step).map((label, i) => `<div>
        ${kind === "repeat" ? button("lane-0", "plus", "Add inside repeat") :
          `<input aria-label="Path ${i+1} name" data-lane="${i}" maxlength="48" value="${esc(label)}">
           <button data-action="lane-${i}" title="Append step to path ${i+1}">${icon("plus")}</button>
           ${step.lists.length > 2 && !step.lists[i].length ? `<button data-action="drop-${i}" title="Remove empty path">${icon("delete")}</button>` : ""}`}
      </div>`).join("")}
      ${type.lanes?.length === 2 && step.lists.length < 6 ? button("extend", "plus", "Add path") : ""}</div>
    </div>
    <div class="config-actions">
      ${button("after", "plus", "Add step after")}
      ${isTrigger(kind) ? "" : `<div>${button("duplicate", "copy", "Duplicate")}${button("move", "move", "Move")}</div>
        ${button("delete", "delete", "Delete block", "danger")}`}
    </div>`
}

export function picker() {
  return heading("Insert step") + button("patterns", "book", "Insert pattern") + `<div class="choices">${palette("", true)}</div>`
}

export function templatePanel() {
  return heading("Templates and drafts") + button("guide", "book", "Browse all patterns") + `<div class="options">${Object.entries(templates).map(([key, make]) =>
    button("template-" + key, make().trigger.kind, key === "blank" ? "Blank flow" : make().name)
  ).join("")}</div><div class="foot">${button("save", "download", "Save draft")}${button("load", "upload", "Open draft")}</div>`
}

export function preview({ markdown, name, trigger }, showTrigger) {
  return heading("Export skill") + `<div class="tabs">
    ${button("preview", "file", "SKILL.md", !showTrigger ? "current" : "")}
    ${button("trigger", "bolt", "Trigger", showTrigger ? "current" : "")}
    </div>
    <p>${showTrigger ? "Add this row to <code>contributes.triggers</code> on your Smithers host. Exporting leaves the trigger inactive." :
      `Save as <code>${name}/SKILL.md</code> in your agent’s skills folder or a skill library registered with Smithers.`}</p>
    <pre tabindex="0">${esc(showTrigger ? JSON.stringify(trigger, null, 2) : markdown)}</pre>
    <div class="foot">${button("copy", "copy", "Copy")}${button("download", "download", showTrigger ? "Download trigger" : "Download SKILL.md", "btn primary")}</div>`
}
