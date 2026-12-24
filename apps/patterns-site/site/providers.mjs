// Production readiness and execution binding for one flow. The host supplies
// every provider, GitHub App connection and agent through its registry; a
// saved selection only names them. Nothing here creates a capability, reads a
// global, calls the network or holds a credential. See NOTES.md.
import { usesModel } from "./controls.mjs"
import { requirements } from "./dependencies.mjs"

// The implicit provider for tools the host already passes to play().
export const HOST = "host"

const own = (object, key) => object != null && Object.hasOwn(object, key) ? object[key] : undefined
const list = value => Array.isArray(value) ? value : []
const find = (entries, id) => id == null ? undefined : list(entries).find(entry => entry?.id === id)

// Provenance is a claim about where a result came from, so only a callback
// the embedding host marked here may make one. The mark is on the function,
// never on data: a draft, a pasted value, model text or an MCP reply cannot
// carry it. bind() keeps the mark only for the exact callback it approved.
const attested = new WeakSet()
export const attest = callback => {
  if (typeof callback !== "function") throw new TypeError("invalid-attestation")
  // Mark only the returned binding. Other uses of the same underlying
  // implementation must retain their original, text-only contract.
  const bound = function (...args) { return callback.apply(this, args) }
  attested.add(bound)
  return bound
}
export const attests = callback => typeof callback === "function" && attested.has(callback)

const claims = { "cache-hit": "key", reused: "runId" }

// One result as { value, provenance? }, or null when it is not acceptable.
// A string is always a plain result. Anything else must come from an attested
// source and be exactly a value with a well-formed claim, which is copied.
export function sourced(result, source) {
  if (typeof result === "string") return { value: result }
  if (!attests(source) || result === null || typeof result !== "object") return null
  const { value, provenance } = result
  if (typeof value !== "string" || provenance === null || typeof provenance !== "object") return null
  const { kind } = provenance
  const field = typeof kind === "string" ? own(claims, kind) : undefined
  const id = field && provenance[field]
  if (typeof id !== "string" || !id) return null
  return { value, provenance: Object.freeze({ kind, [field]: id }) }
}

// Outline positions, numbered as in dependencies.mjs and SKILL.md.
export function outline(flow) {
  const rows = []
  const visit = (steps, prefix) => steps.forEach((step, index) => {
    const at = prefix + (index + 1)
    rows.push({ at, step })
    step.lists.forEach((children, lane) => visit(children, `${at}.${lane + 1}.`))
  })
  visit(flow.steps, "")
  return rows
}

// What a run needs from the host, as roles and positions only. In a bound
// run every step that uses a model asks the assigned agent.
export function needs(flow) {
  const steps = outline(flow)
  const event = own({ pull: "pull_request", push: "push" }, flow.trigger.kind)
  const github = { manual: !!event || requirements(flow).dependencies.services.includes("GitHub"), webhooks: !!event }
  if (event) github.event = event
  return {
    tools: steps.filter(({ step }) => step.kind === "tool").map(({ at, step }) => ({ at, role: step.role?.trim() ?? "" })),
    agents: steps.filter(({ step }) => usesModel(step)).map(({ at }) => at),
    github
  }
}

// Lifecycle of one selection against the host registry. Observations never
// create a selection, and only a matching observation makes one ready.
export const STATES = ["unset", "selected", "ready", "stale", "unavailable"]
export const EVENTS = ["select", "clear", "match", "change", "down"]
const observed = { match: "ready", change: "stale", down: "unavailable" }

export function transition(state, event) {
  if (!STATES.includes(state) || !EVENTS.includes(event)) throw new TypeError("invalid-transition")
  if (event === "select") return "selected"
  if (event === "clear" || state === "unset") return "unset"
  return observed[event]
}

// A selection is checked against the revision it was made at. A host that
// reports no revision can never be confirmed.
export function status(pick, entry) {
  if (!pick) return "unset"
  const event = !entry ? "down"
    : pick.revision == null || pick.revision !== entry.revision ? "change"
    : entry.available === true ? "match" : "down"
  return transition(transition("unset", "select"), event)
}

// An entry owned by another account is treated exactly like a missing one
// by callers: it is never bound and its details are never reported.
function fault(pick, entry, account) {
  if (!entry) return "unknown"
  if (typeof account !== "string" || entry.account !== account) return "foreign"
  const state = status(pick, entry)
  if (state !== "ready") return state
}

function agentFault(pick, entry) {
  if (entry.kind !== "local" && entry.kind !== "cloud") return "unknown"
  if (entry.kind === "local" && (entry.paired !== true || typeof entry.run !== "function")) return "unpaired"
  if (typeof entry.run !== "function") return "unavailable"
  const model = find(entry.models, pick.model)
  if (!model) return "model-unsupported"
  const efforts = list(model.efforts)
  if (efforts.length ? !efforts.includes(pick.effort) : pick.effort != null) return "effort-unsupported"
}

function inspect(flow, selection, registry, host) {
  const need = needs(flow)
  const account = selection?.account
  const issues = []
  if (typeof account !== "string" || !account) issues.push({ code: "account-missing", at: "account" })
  else if (registry?.account !== account) issues.push({ code: "account-mismatch", at: "account" })

  // play() resolves a tool by role, so one role can have only one provider.
  const roles = new Map()
  const tools = need.tools.map(({ at, role }) => {
    const pick = own(selection?.tools, at)
    const provider = pick?.provider ?? HOST
    let code, tool
    if (!role) code = "role-missing"
    else if (provider === HOST) {
      tool = host?.tools?.get?.(role)
      if (typeof tool !== "function") code = pick ? "tool-missing" : "unbound"
    } else {
      const entry = find(registry?.providers, provider)
      code = fault(pick, entry, account)
      if (!code) {
        tool = entry.tools?.get?.(role)
        if (typeof tool !== "function") code = "tool-missing"
      }
    }
    if (!code) {
      if (!roles.has(role)) roles.set(role, provider)
      else if (roles.get(role) !== provider) code = "role-conflict"
    }
    if (code) issues.push({ code, at })
    return { at, role, provider, revision: pick?.revision, code, tool }
  })

  const agents = need.agents.map(at => {
    const pick = own(selection?.agents?.steps, at) ?? selection?.agents?.default
    const entry = find(registry?.agents, pick?.agent)
    const code = pick ? fault(pick, entry, account) ?? agentFault(pick, entry) : "unbound"
    if (code) issues.push({ code, at })
    return { at, agent: pick?.agent, revision: pick?.revision, model: pick?.model, effort: pick?.effort, code, run: entry?.run }
  })

  // A manual run needs the installation and repository. Receiving events is
  // a separate question that only gates activating the trigger.
  const manual = [], hooks = []
  if (need.github.manual) {
    const pick = selection?.github
    const entry = find(registry?.github?.installations, pick?.installation)
    const code = pick?.installation == null ? "installation-unselected" : fault(pick, entry, account)
    if (code) manual.push({ code, at: "github.installation" })
    else {
      const repository = find(entry.repositories, pick.repository)
      const missing = pick.repository == null ? "repository-unselected"
        : !repository ? "repository-unknown"
        : repository.available !== true ? "unavailable" : undefined
      if (missing) manual.push({ code: missing, at: "github.repository" })
      if (need.github.webhooks) {
        const hook = entry.webhooks?.active !== true ? "webhooks-inactive"
          : !list(entry.webhooks.events).includes(need.github.event) ? "webhook-event-missing" : undefined
        if (hook) hooks.push({ code: hook, at: "github.webhooks" })
      }
    }
  }
  issues.push(...manual)
  return { need, issues, tools, agents, manual, webhooks: [...manual, ...hooks] }
}

// Plain data only: no function, layer or registry entry leaves preflight.
export function preflight(flow, selection, registry, host) {
  const { need, issues, tools, agents, manual, webhooks } = inspect(flow, selection, registry, host)
  const state = code => code ?? "ready"
  return {
    ready: issues.length === 0,
    issues,
    tools: tools.map(({ at, role, provider, code }) => ({ at, role, provider, state: state(code) })),
    agents: agents.map(({ at, agent, model, effort, code }) => ({ at, agent, model, effort, state: state(code) })),
    github: {
      manual: { required: need.github.manual, ready: manual.length === 0, issues: manual },
      webhooks: { required: need.github.webhooks, ready: webhooks.length === 0, issues: webhooks }
    }
  }
}

// What the signed-in account may select for this flow. Entries of any other
// account are omitted, not marked.
export function choices(flow, registry, host) {
  const account = registry?.account
  const mine = entries => typeof account === "string" ? list(entries).filter(entry => entry?.account === account) : []
  const row = ({ id, revision, available }) => ({ id, revision, available: available === true })
  const providers = mine(registry?.providers).filter(entry => entry.id !== HOST)
  return {
    account,
    tools: needs(flow).tools.map(({ at, role }) => ({ at, role, providers: [
      ...(role && typeof host?.tools?.get?.(role) === "function" ? [{ id: HOST }] : []),
      ...providers.filter(entry => typeof entry.tools?.get?.(role) === "function").map(row)
    ] })),
    agents: mine(registry?.agents).map(entry => ({
      ...row(entry), kind: entry.kind, paired: entry.kind === "local" ? entry.paired === true : undefined,
      models: list(entry.models).map(model => ({ id: model.id, efforts: [...list(model.efforts)] }))
    })),
    installations: mine(registry?.github?.installations).map(entry => ({
      ...row(entry),
      webhooks: { active: entry.webhooks?.active === true, events: [...list(entry.webhooks?.events)] },
      repositories: list(entry.repositories).map(({ id, fullName, available }) => ({ id, fullName, available: available === true }))
    }))
  }
}

// The options play() in run.mjs accepts. Only tools the flow's steps selected
// are exposed, and each model step reaches only its assigned agent. Error
// messages are codes for the caller to phrase.
//
// A run can pause for a long time, so nothing checked here is trusted later.
// The choices are copied now and every call is checked again against what
// `current()` returns then ({ registry, host }, by default the ones given
// here): the same account, the selected revisions, the GitHub installation
// and repository, and the very callback that was approved. A call that fails
// the check throws and reaches neither the old callback nor a new one.
export function bind(flow, selection, registry, host, { runEffect, current } = {}) {
  const { need, issues, tools, agents } = inspect(flow, selection, registry, host)
  if (issues.length) throw Object.assign(new Error("providers-not-ready"), { issues })
  const live = typeof current === "function" ? current : () => ({ registry, host })
  const account = selection.account
  const steps = new Map(outline(flow).map(({ at, step }) => [step, at]))
  // Only forward the approved identifiers. Host callbacks enforce repository
  // access and hold the actual credentials.
  const { installation, revision, repository } = selection.github ?? {}
  const github = need.github.manual ? Object.freeze({ installation, revision, repository }) : undefined
  const scope = github ? { github } : {}
  const check = () => {
    const now = live() ?? {}
    if (now.registry?.account !== account) throw new Error("account-mismatch")
    if (github) {
      const entry = find(now.registry.github?.installations, installation)
      const granted = find(entry?.repositories, repository)
      const code = fault(github, entry, account) ?? (!granted ? "repository-unknown" : granted.available !== true ? "unavailable" : undefined)
      if (code) throw new Error("github-" + code)
    }
    return now
  }
  // inspect() allowed one provider per role, so the first row speaks for it.
  const bound = new Map()
  for (const { role, provider, revision, tool } of tools) if (!bound.has(role)) {
    const call = request => {
      const now = check()
      const entry = provider === HOST ? now.host : find(now.registry.providers, provider)
      const code = (provider === HOST ? undefined : fault({ revision }, entry, account)) ??
        (entry?.tools?.get?.(role) !== tool ? "changed" : undefined)
      if (code) throw new Error("tool-" + code)
      return tool({ ...request, ...scope })
    }
    bound.set(role, attests(tool) ? attest(call) : call)
  }
  const assigned = new Map(agents.map(row => [row.at, row]))
  return {
    mode: "mcp",
    host: { ...host, tools: bound },
    // Attested as a boundary: it forwards a claim only from an attested agent.
    runModelStep: attest(async ({ step, signal, ...request }) => {
      const row = assigned.get(steps.get(step))
      if (!row) throw new Error("agent-unassigned")
      const { agent, model, effort } = row
      const entry = find(check().registry.agents, agent)
      const code = fault(row, entry, account) ?? agentFault(row, entry) ?? (entry.run !== row.run ? "changed" : undefined)
      if (code) throw new Error("agent-" + code)
      signal?.throwIfAborted()
      const started = entry.run({ ...request, ...scope, agent, model, effort, step, signal })
      const result = typeof started === "string" || typeof started?.then === "function" ? await started
        : typeof runEffect === "function" ? await runEffect(started, { signal }) : undefined
      const out = sourced(result, entry.run)
      if (!out?.value.trim()) throw new Error("agent-result-invalid")
      return out.provenance ? out : out.value
    })
  }
}
