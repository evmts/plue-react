import { liveDefinition } from "./live.mjs"
import { sources } from "./live-sources.mjs"

export const planImports = [
  `import { Action, Flow } from "@smthrs/flow"`,
  `import { Node } from "@smthrs/plan"`,
  `import { On, Trigger } from "@smthrs/triggers"`,
  `import * as Schema from "effect/Schema"`
]

// What an existing project may already provide. Each ref is the exact text
// the author entered, listed once with the outline positions that use it
// (step.path.step, matching the numbering in SKILL.md). Nothing is invented.
function references(flow) {
  const tools = new Map(), agents = new Map()
  const visit = (list, prefix) => list.forEach((step, index) => {
    const at = prefix + (index + 1)
    const group = { tool: tools, agent: agents }[step.kind]
    const ref = step.role?.trim()
    if (group && ref) group.set(ref, [...(group.get(ref) ?? []), at])
    step.lists.forEach((children, lane) => visit(children, `${at}.${lane + 1}.`))
  })
  visit(flow.steps, "")
  const rows = group => [...group].map(([ref, steps]) => ({ ref, steps }))
  const uses = {}
  if (tools.size) uses.tools = rows(tools)
  if (agents.size) uses.agents = rows(agents)
  const skill = flow.skill ?? {}
  if (skill.allowedTools?.trim()) uses.allowedTools = skill.allowedTools.trim()
  if (skill.capabilities?.length) uses.capabilities = [...new Set(skill.capabilities.map(cap => cap.trim()))]
  if (skill.model?.trim()) uses.model = skill.model.trim()
  return uses
}

// Only read imports in shipped source. Draft prose, roles and permissions
// must never turn into package names or a grant of host access.
const services = new Map([
  ["fs", "FileSystem"], ["filesystem", "FileSystem"], ["file system", "FileSystem"],
  ["git", "Git"], ["github", "GitHub"], ["http", "HttpClient"], ["httpclient", "HttpClient"],
  ["shell", "Process"], ["process", "Process"]
])
const platform = {
  "durable-memory": ["IndexedDB or node:sqlite"],
  "idempotent-side-effects": ["IndexedDB or node:sqlite"],
  "race-first-to-settle": ["CompressionStream"],
  "hedging-first-to-succeed": ["DecompressionStream"]
}

export function requirements(flow) {
  const uses = references(flow)
  const program = liveDefinition(flow)
  const source = program ? sources[program.id] : planImports.join("\n")
  const imports = Array.from(source.matchAll(/^import .*? from "([^"]+)"/gm), ([, id]) =>
    id.split("/").slice(0, id.startsWith("@") ? 2 : 1).join("/"))
  const required = new Set()
  const add = key => {
    const service = services.get(key.toLowerCase().replace(/^connectors\./, "").split(".")[0])
    if (service) required.add(service)
  }
  for (const cap of uses.capabilities ?? []) add(cap)
  if (!program) for (const tool of uses.tools ?? []) add(tool.ref)
  const dependencies = { typescriptPackages: [...new Set(imports)], services: [...required] }
  if (program) dependencies.runtime = ["Web Crypto", ...(platform[program.id] ?? [])]
  if (flow.trigger.kind === "schedule") dependencies.trigger = "Scheduler"
  if (["pull", "push"].includes(flow.trigger.kind)) dependencies.trigger = "GitHub"
  return { uses, dependencies }
}

export function dependencyNotes(flow) {
  const { dependencies: d } = requirements(flow)
  return [
    "**Project setup**",
    "For the TypeScript workflow, verify and add missing packages: " + d.typescriptPackages.join(", ") + ".",
    ...(d.services.length ? ["Supply via Effect layers: " + d.services.join(", ") + "."] : []),
    ...(d.runtime ? ["Runtime requirements: " + d.runtime.join(", ") + "."] : []),
    ...(d.trigger ? ["To activate the trigger later: " + d.trigger + "."] : []),
    "Check the referenced actions for further dependencies. These requirements grant no permissions.", ""
  ]
}
