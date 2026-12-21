import { caption } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"

const copy = {
  headline: "Build a flow",
  accent: "with your agent.",
  intro: "Choose an agent to suggest a workflow from your project and review each step.",
  browse: "Browse patterns without an agent",
  privacy: "You get a private prompt to connect this tab. No code runs here. Nothing installs without your consent.",
  sample: "Explore this sample",
  install: "Install as a skill",
  agent: "Coding agent",
  instruction: agent => `Open ${agent} at your project root and paste the prompt. Nothing installs without your consent.`,
  preview: "Preview prompt and setup",
  location: "Skill location",
  verify: "Ask your agent to verify the project skills directory first.",
  safety: "No code runs here. The prompt asks your agent to check dependencies, keep local edits and test with sample data. Triggers stay off until you approve.",
  more: "More export options"
}

const agents = [
  { id: "claude", label: "Claude Code", path: ".claude/skills" },
  { id: "codex", label: "Codex", path: ".agents/skills" },
  { id: "cursor", label: "Cursor" },
  { id: "agy", label: "Antigravity" },
  { id: "http", label: "Other agent" }
]
const mark = id => ["claude", "codex", "cursor"].includes(id)
  ? `<img class="agent-mark" width="24" height="24" src="./${id}.svg" alt="">` : icon("plug")
const close = () => `<button class="dismiss" data-action="close" aria-label="Close">${icon("close")}</button>`

export function welcomePanel(flow) {
  const choice = ({ id, label }) => `<button class="btn" data-action="pair-${id}">${mark(id)}${label}${icon("arrow")}</button>`
  return `${close()}<section class="discovery">
    <h2>${copy.headline} <br><span>${copy.accent}</span></h2>
    <p>${copy.intro}</p>
    <div class="agent-choices">${agents.slice(0, 3).map(choice).join("")}
      <details><summary>More agents</summary>${agents.slice(3).map(choice).join("")}</details>
    </div>
    <button data-action="guide">${icon("blocks")}${copy.browse}</button>
    <small>${copy.privacy}</small>
  </section>
  <section class="sample-flow">
    <h3>${icon("flow")}${esc(flow.name)}</h3>
    <ol>${[flow.trigger, ...flow.steps].map(step =>
      `<li>${icon(step.kind, 22)}<div>${esc(step.name)}<small>${esc(caption(step))}</small></div></li>`
    ).join("")}</ol>
    <button class="btn" data-action="close">${copy.sample}${icon("arrow")}</button>
  </section>`
}

export function installPanel(flow, name, prompt, selected, setup) {
  const agent = agents.find(a => a.id === selected) ?? agents[0]
  const path = [agent.path, name, "SKILL.md"].filter(Boolean).join("/")
  return `${close()}<h3>${icon("flow")}${esc(flow.name)}</h3>
    <h2>${copy.install}</h2>
    <div class="skill-agent">${mark(agent.id)}
      <select aria-label="${copy.agent}" id="skill-agent">${agents.map(a =>
        `<option value="${a.id}" ${a === agent ? "selected" : ""}>${a.label}</option>`
      ).join("")}</select>
    </div>
    <p>${copy.instruction(agent.id === "http" ? "your agent" : agent.label)}</p>
    <button class="btn primary" data-action="copy" title="Copy prompt">${icon("copy")}Copy prompt</button>
    <span role="status" class="export-status"></span>
    <details id="export-panel"><summary>${copy.preview}</summary>
      <p><b>${copy.location}</b><br>${agent.path ? "" : copy.verify + " "}<code>${esc(path)}</code></p>
      <p>${copy.safety}</p>${setup}
      <pre tabindex="0">${esc(prompt)}</pre>
    </details>
    <button data-action="preview">${copy.more}${icon("arrow", 15)}</button>`
}
