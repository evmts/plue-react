import { caption } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { connectPrompt } from "./mcp-bridge.mjs"

const copy = {
  headline: "Build a flow",
  accent: "with your agent.",
  choose: "Choose your agent to copy its prompt.",
  copying: "Copying the prompt…",
  copied: agent => `Paste the prompt into ${agent} at your project root.`,
  manual: agent => `Press ⌘/Ctrl+C, then paste into ${agent} at your project root.`,
  browse: "Browse patterns without an agent",
  privacy: "The prompt holds a private token that lets your agent edit and run this flow. Nothing installs without your consent.",
  headless: "Headless mode gives your agent the catalog without connecting to this tab.",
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

const spoken = agent => agent.id === "http" ? "your agent" : agent.label

function connection({ status, error, agentConnected }) {
  if (status === "connecting") return ["connecting", "Connecting live session…"]
  if (status === "connected") return ["live", agentConnected ? "Agent connected" : "Waiting for agent"]
  if (status === "unavailable") return ["idle", "Live session bridge unavailable on this static host"]
  if (status === "error") return ["idle", error || "Could not connect live session"]
  return error ? ["idle", error] : null
}

// The only place to connect an agent. A first visit adds the sample beside it.
// `copy` is null, "copying", "copied" or "manual" for the chosen client.
export function connectPanel(state, { client, copy: progress = null, sample = null }) {
  const { session } = state
  const chosen = agents.find(a => a.id === client) ?? agents[0]
  const badge = connection(state)
  // A tab opened by an agent is already paired and holds no token to copy.
  const paired = session && !session.mcpToken
  const choice = agent => {
    const done = agent === chosen && progress === "copied"
    return `<button class="btn" data-action="pair-${agent.id}">${mark(agent.id)}${agent.label}${
      icon(done ? "check" : "copy")}</button>`
  }
  const prompt = progress && progress !== "copying" || session
    ? connectPrompt(chosen.id, location.origin, session, !!sample) : ""
  return `${close()}<section class="discovery">
    <h2>${copy.headline} <br><span>${copy.accent}</span></h2>
    ${badge ? `<div class="mcp-status ${badge[0]}" role="status"><span class="dot" aria-hidden="true"></span><span>${esc(badge[1])}</span></div>` : ""}
    ${paired ? "" : `<p role="status">${progress === "copying" ? copy.copying : progress ? copy[progress](spoken(chosen)) : copy.choose}</p>
    <div class="agent-choices">${agents.map(choice).join("")}</div>
    ${prompt ? `<details><summary>View prompt</summary><pre tabindex="0">${esc(prompt)}</pre></details>` : ""}
    ${sample ? `<button data-action="guide">${icon("blocks")}${copy.browse}</button>` : ""}
    <small>${prompt && !session ? copy.headless : copy.privacy}</small>`}
    ${session ? `<div class="foot">
      <button class="btn" data-action="mcp-rotate" title="Generate a fresh MCP token">${icon("refresh")}New token</button>
      <button class="btn danger" data-action="mcp-disconnect" title="Disconnect and revoke this session">Disconnect</button>
    </div>` : ""}
  </section>${sample ? samplePanel(sample) : ""}`
}

const samplePanel = flow => `<section class="sample-flow">
    <h3>${icon("flow")}${esc(flow.name)}</h3>
    <ol>${[flow.trigger, ...flow.steps].map(step =>
      `<li>${icon(step.kind, 22)}<div>${esc(step.name)}<small>${esc(caption(step))}</small></div></li>`
    ).join("")}</ol>
    <button class="btn" data-action="close">${copy.sample}${icon("arrow")}</button>
  </section>`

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
    <p>${copy.instruction(spoken(agent))}</p>
    <button class="btn primary" data-action="copy" title="Copy prompt">${icon("copy")}Copy prompt</button>
    <span role="status" class="export-status"></span>
    <details id="export-panel"><summary>${copy.preview}</summary>
      <p><b>${copy.location}</b><br>${agent.path ? "" : copy.verify + " "}<code>${esc(path)}</code></p>
      <p>${copy.safety}</p>${setup}
      <pre tabindex="0">${esc(prompt)}</pre>
    </details>
    <button data-action="preview">${copy.more}${icon("arrow", 15)}</button>`
}
