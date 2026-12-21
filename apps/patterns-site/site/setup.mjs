import { requirements } from "./dependencies.mjs"
import { bind, choices, needs, outline, preflight, HOST } from "./providers.mjs"
import { icon } from "./icons.mjs"

// Assignments live only for this draft in this tab. A moved block keeps its
// choice. A copy, import, history restore or different account cannot inherit it.
const drafts = new WeakMap()
export function assignments(flow, account) {
  let current = drafts.get(flow)
  if (!current || current.account !== account) {
    current = { account, steps: new WeakMap(), tools: new WeakMap() }
    drafts.set(flow, current)
  }
  return current
}

export function selection(flow, state) {
  const agents = { default: state.default, steps: {} }
  const tools = {}
  for (const { at, step } of outline(flow)) {
    if (state.steps.has(step)) agents.steps[at] = state.steps.get(step)
    const pick = state.tools.get(step)
    if (pick && step.role?.trim() === pick.role) tools[at] = pick
  }
  return { agents, tools, github: state.github, account: state.confirmed }
}

const reasons = {
  "account-missing": "Confirm the host account",
  "account-mismatch": "Confirm the new account",
  unbound: "Choose a provider",
  unknown: "Choose another provider",
  foreign: "Choose a provider for this account",
  stale: "Settings changed. Select again",
  unavailable: "Unavailable",
  unpaired: "Disconnected",
  "role-missing": "Enter a tool name",
  "role-conflict": "Use one provider for this tool",
  "tool-missing": "Select another tool provider",
  "model-unsupported": "Choose model",
  "effort-unsupported": "Choose effort",
  "installation-unselected": "Choose a GitHub App installation",
  "repository-unselected": "Choose a repository",
  "repository-unknown": "Check repository access",
  "webhooks-inactive": "Webhook inactive",
  "webhook-event-missing": "Subscribe to this event on GitHub"
}

const reason = issue => reasons[issue.code] ?? "Needs setup"
const services = () => window.__smithersProviders ?? {}
function snapshot(flow) {
  const { registry, host, runEffect } = services()
  const state = assignments(flow, registry?.account)
  const args = [flow, selection(flow, state), registry, host]
  return { state, check: preflight(...args), options: () => bind(...args, { runEffect, current: services }) }
}

export function liveOptions(flow) {
  return snapshot(flow).options()
}

export function liveStatus(flow) {
  const { check, state } = snapshot(flow)
  return { ready: check.ready, summary: liveSummary(check, state) }
}

function liveSummary(check, state) {
  if (!state.account) return "No host connected"
  if (!check.ready) return "Needs setup · " + reason(check.issues[0])
  const destinations = new Set([...check.agents.map(a => a.agent), ...check.tools.map(t => t.provider)])
  return [state.account, state.github && check.github.manual.required && state.github.repository, ...destinations]
    .filter(Boolean).join(" · ")
}

// Only host-provided functions can initiate connection flows. No URL, token,
// callback or account can come from the draft, shared link or MCP command.
export function openSetup(flow, changed, focusStep) {
  const dialog = document.createElement("dialog")
  dialog.className = "provider-setup"
  dialog.setAttribute("aria-label", "Setup")
  document.body.append(dialog)
  dialog.onclose = () => { dialog.remove(); changed() }
  const { dependencies } = requirements(flow)
  const need = needs(flow)
  const rows = outline(flow)
  const atStep = rows.find(row => row.step === focusStep)?.at
  function render() {
    const focused = document.activeElement?.dataset.setting
    const scroll = dialog.scrollTop
    const source = services()
    const available = choices(flow, source.registry, source.host)
    const { state, check } = snapshot(flow)
    dialog.innerHTML = '<div class="heading"><h2>Setup</h2><button aria-label="Close setup">' + icon("close") + '</button></div>'
    dialog.querySelector("button").onclick = () => dialog.close()
    function add(parent, tag, text, className = "") {
      const el = document.createElement(tag)
      el.className = className
      el.textContent = text
      parent.append(el)
      return el
    }
    function button(parent, name, action) {
      const el = add(parent, "button", name, "btn")
      el.type = "button"
      el.onclick = action
      return el
    }
    function connect(parent, label, key) {
      if (typeof source[key] !== "function") return
      const el = button(parent, label, async () => {
        el.disabled = true
        try {
          if (services() === source) await source[key]()
          if (dialog.open) render()
        } catch {
          el.disabled = false
          add(parent, "p", "Connection failed. Try again.").role = "alert"
        }
      })
    }
    function group(name) {
      const section = add(dialog, "section", "")
      add(section, "strong", name)
      return section
    }
    function field(parent, key, name, entries, selected, update, empty = "Choose…") {
      if (!entries.length) {
        add(parent, "p", name + " · Unavailable", "muted")
        return
      }
      const label = add(parent, "label", name)
      const select = add(label, "select", "")
      select.dataset.setting = key
      select.add(new Option(empty, ""))
      entries.forEach((entry, index) => {
        const disabled = entry.available === false || entry.paired === false
        const suffix = entry.paired === false ? " · Disconnected" : disabled ? " · Unavailable" : ""
        const option = new Option((entry.label ?? entry.id) + suffix, String(index))
        option.disabled = disabled
        select.add(option)
        if (entry.id === selected) select.selectedIndex = index + 1
      })
      select.onchange = () => {
        if (services().registry?.account === state.account) update(entries[select.selectedIndex - 1])
        render()
      }
    }
    const summary = group("Requirements · " + (dependencies.runtime ? "Installed program" : check.ready ? "Ready for Live" : "Needs setup"))
    add(summary, "p", "TypeScript · " + dependencies.typescriptPackages.join(", "), "muted")
    if (dependencies.services.length) add(summary, "p", "Services · " + dependencies.services.join(", "), "muted")
    if (dependencies.trigger) add(summary, "p", "Trigger · " + dependencies.trigger, "muted")
    if (dependencies.runtime) {
      add(summary, "p", "Runtime · " + dependencies.runtime.join(", "), "muted")
      add(summary, "p", "This program uses its installed actions. Choose its run location in Play.")
      return
    }
    add(summary, "p", "Sample and dry runs work without setup. These choices stay in this tab.", "muted")
    if (state.account) {
      const confirm = add(summary, "label", "", "check")
      const box = add(confirm, "input", "")
      box.type = "checkbox"
      box.checked = state.confirmed === state.account
      box.dataset.setting = "account"
      box.onchange = () => { state.confirmed = box.checked ? state.account : undefined; render() }
      confirm.append("Use account " + state.account)
    } else add(summary, "p", "No host connected")
    button(summary, "Refresh", render)
    if (need.github.manual) {
      const gh = group("GitHub App")
      const pick = state.github
      const app = available.installations.find(item => item.id === pick?.installation && item.revision === pick.revision)
      if (!available.installations.length) add(gh, "p", state.account ? "App not installed" : "Connect a host to check access", "muted")
      else field(gh, "app", "Installation", available.installations, app?.id, entry => {
        state.github = entry && { installation: entry.id, revision: entry.revision }
      })
      if (app) {
        field(gh, "repo", "Repository", app.repositories.map(repo => ({ ...repo, label: repo.fullName })),
          pick.repository, repo => { pick.repository = repo?.id })
        add(gh, "p", "Webhook · " + (app.webhooks.active ? app.webhooks.events.join(", ") || "No events" : "Inactive"))
      }
      const issues = need.github.webhooks ? check.github.webhooks.issues : check.github.manual.issues
      if (available.installations.length) for (const issue of issues) add(gh, "p", reason(issue), "muted")
      if (app && need.github.event) add(gh, "p", "Trigger · " + need.github.event + " · " +
        (check.github.webhooks.ready ? "Webhook ready" : "Needs setup") + ". Manual runs do not need webhooks.", "muted")
      connect(gh, "Connect GitHub", "connectGitHub")
    }

    function agentFields(section, key, pick, save) {
      const entries = available.agents.map(item => ({ ...item, label: item.id + (item.kind === "local" ? " · Local" : " · Cloud") }))
      const agent = entries.find(item => item.id === pick?.agent && item.revision === pick.revision)
      field(section, key, "Assign agent", entries, agent?.id, item => {
        save(item && { agent: item.id, revision: item.revision })
      }, key === "default" ? "Choose…" : "Use default agent")
      if (!agent) return
      field(section, key + "-model", "Choose model", agent.models, pick.model, item => {
        pick.model = item?.id
        delete pick.effort
      })
      const model = agent.models.find(item => item.id === pick.model)
      if (model?.efforts.length) field(section, key + "-effort", "Effort", model.efforts.map(id => ({ id })),
        pick.effort, item => { pick.effort = item?.id })
    }
    if (need.agents.length) {
      const section = group("Default agent")
      if (available.agents.length) agentFields(section, "default", state.default, pick => { state.default = pick })
      else add(section, "p", "No agents connected · " + stepCount(need.agents.length), "muted")
      connect(section, "Connect agent", "connectAgent")
    }
    for (const { at, step } of rows) {
      const tool = available.tools.find(item => item.at === at)
      if (!tool && (!available.agents.length || !need.agents.includes(at))) continue
      const section = group(at + " · " + step.name)
      if (tool) {
        const current = state.tools.get(step)
        const provider = tool.providers.find(item => item.id === current?.provider && item.revision === current.revision)
        const entries = tool.providers.filter(item => item.id !== HOST)
        const host = tool.providers.some(item => item.id === HOST)
        if (!entries.length && host) {
          add(section, "p", (tool.role || "Tool") + " · Host", "muted")
          if (current) button(section, "Use host", () => { state.tools.delete(step); render() })
        } else field(section, at, tool.role || "Tool", entries, provider?.id, item => {
          if (!item) state.tools.delete(step)
          else state.tools.set(step, { role: tool.role, provider: item.id, revision: item.revision })
        }, host ? "Host" : "Choose provider")
      } else {
        agentFields(section, at, state.steps.get(step), pick => {
          if (pick) state.steps.set(step, pick)
          else state.steps.delete(step)
        })
      }
      for (const issue of check.issues.filter(issue => issue.at === at)) add(section, "p", reason(issue), "muted")
    }
    button(dialog, "Done", () => dialog.close())
    dialog.scrollTop = scroll
    if (focused) dialog.querySelector('[data-setting="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true })
  }
  render()
  dialog.showModal()
  if (atStep) dialog.querySelector('[data-setting="' + atStep + '"]')?.focus()
}

const stepCount = count => count + (count === 1 ? " step" : " steps")

export function decorate(flow, nodes, world, original = step => step) {
  const { state, check } = snapshot(flow)
  const steps = new Map(outline(flow).map(({ at, step }) => [at, step]))
  const missing = new Map()
  for (const issue of check.issues) {
    const step = steps.get(issue.at) ?? flow.trigger
    missing.set(original(step), issue)
  }
  const canvas = world.parentElement
  let button = canvas.querySelector(".setup-live")
  if (!button) {
    button = document.createElement("button")
    button.className = "btn setup-live"
    button.dataset.action = "setup"
    button.title = "Sample and dry runs work without setup."
    canvas.append(button)
  }
  const pending = check.issues.filter(issue => steps.has(issue.at)).length
  button.textContent = "Set up Live" + (pending ? " · " + stepCount(pending) : "")
  const unassigned = new Set(check.agents.filter(agent => agent.state === "unbound").map(agent => agent.at))
  const picks = new Map(check.agents.map(({ at }) => {
    const step = steps.get(at)
    return [original(step), state.steps.get(step) ?? state.default]
  }))
  for (const node of world.querySelectorAll("[data-node]")) {
    const step = nodes[node.dataset.node]?.step
    if (missing.has(step)) {
      const issue = missing.get(step)
      const label = "Live · " + reason(issue)
      node.dataset.liveIssue = issue.code
      node.title += " · " + label
      node.setAttribute("aria-description", label)
      // Show shared setup once. Keep the specific reason on each block.
      if (unassigned.has(issue.at) || issue.at === "account") continue
      const line = document.createElement("small")
      line.className = "live-issue"
      line.textContent = issue.code === "installation-unselected" ? "Connect GitHub"
        : issue.at.startsWith("github.") ? "GitHub · Needs setup"
        : issue.code === "unbound" ? "Needs setup" : reason(issue)
      node.querySelector(".lines").append(line)
      continue
    }
    const pick = picks.get(step)
    if (!pick) continue
    const fields = [pick.agent, pick.model, pick.effort].filter(Boolean)
    node.title += " · " + fields.join(" · ")
    node.setAttribute("aria-description", fields.join(" · "))
    const line = document.createElement("small")
    line.className = "assigned"
    for (const [i, field] of fields.entries()) {
      const span = document.createElement("span")
      span.textContent = ["Agent", "Model", "Effort"][i] + " · " + field
      line.append(span)
    }
    node.querySelector(".lines").append(line)
  }
}
