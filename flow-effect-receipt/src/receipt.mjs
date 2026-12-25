// The receipt: what a flow says it will do, checked against what it declared, and later against what happened.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { digest } from "./observe.mjs"

// The two forms Smithers flows declare: an exact path, or a folder and everything below it.
export const covers = (patterns, path) =>
  patterns.some((pattern) => pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : pattern === path)
const declared = (writes, { where, path }) => covers(writes[where] ?? [], path)

// Read-only access to the current state. It answers one query at a time so each answer can be pinned.
const answer = (world, [kind, ...args]) => {
  const full = (path) => join(world.root, path)
  const list = (dir) =>
    readdirSync(full(dir)).sort().flatMap((name) =>
      lstatSync(full(`${dir}/${name}`)).isDirectory() ? list(`${dir}/${name}`) : [`${dir}/${name}`])
  if (kind === "read") return readFileSync(full(args[0]), "utf8")
  if (kind === "exists") return existsSync(full(args[0]))
  if (kind === "list") return list(args[0])
  if (kind === "remoteList") return [...world.remotes[args[0]].state.keys()].sort()
  return world.remotes[args[0]].state.get(args[1])
}
const pin = (value) => digest(JSON.stringify(value) ?? "absent")

export const preview = (flow, world) => {
  const basis = []
  const view = Object.fromEntries(["read", "exists", "list", "remoteList", "remoteGet"].map((kind) => [kind, (...args) => {
    const value = answer(world, [kind, ...args])
    basis.push({ query: [kind, ...args], digest: pin(value) })
    return value
  }]))
  const effects = flow.plan(view).map(({ content, ...effect }) =>
    ({ ...effect, ...(content === undefined ? {} : { digest: digest(content) }) }))
  const outside = effects.filter((effect) => !declared(flow.writes, effect))
  if (outside.length > 0) {
    throw new Error(`${flow.name} plans writes it does not declare: ${outside.map((effect) => effect.path).join(", ")}`)
  }
  return { flow: flow.name, writes: flow.writes, onFailure: flow.onFailure, effects, basis }
}

const pinnedAnswer = (world, query) => {
  try {
    return pin(answer(world, query))
  } catch {
    return "unreadable"
  }
}
export const movedSince = (receipt, world) =>
  receipt.basis.filter((entry) => pinnedAnswer(world, entry.query) !== entry.digest).map((entry) => entry.query.join(" "))

const same = (a, b) => a.where === b.where && a.path === b.path

export const compare = (receipt, observation) => {
  const differences = []
  const matched = []
  const left = [...receipt.effects]
  const parentOfPlanned = (path) =>
    receipt.effects.some((effect) => effect.where === "local" && effect.op === "create" && effect.path.startsWith(`${path}/`))
  for (const actual of observation.effects) {
    if (actual.op === "create directory" && parentOfPlanned(actual.path)) continue
    const index = left.findIndex((effect) => same(effect, actual) && effect.op === actual.op)
    if (index >= 0 && actual.accepted !== false) {
      const [planned] = left.splice(index, 1)
      const problem = planned.op === "delete" ? undefined
        : planned.digest !== actual.digest ? "different content"
        : actual.where === "local" && actual.kind !== "file" ? "not a regular file"
        : actual.mode !== undefined && actual.mode !== 0o644 ? "unexpected permissions" : undefined
      if (problem) differences.push({ kind: problem, ...planned })
      else matched.push(planned)
    } else if (actual.accepted === false && receipt.effects.some((effect) => same(effect, actual) && effect.op === actual.op)) {
      // The refused write is still in `left`, so it is reported below as not happened.
    } else {
      const kind = declared(receipt.writes, actual) ? "not predicted" : "not declared"
      differences.push({ kind, where: actual.where, path: actual.path, op: actual.accepted === false ? `refused ${actual.op}` : actual.op })
    }
  }
  for (const planned of left) differences.push({ kind: "did not happen", ...planned })
  if (observation.failed) differences.push({ kind: "flow failed", where: "local", path: receipt.flow, op: "run" })
  const verdict = differences.length > 0 ? "mismatch" : observation.problems.length > 0 ? "incomplete" : "match"
  return { verdict, matched, differences, problems: observation.problems }
}

const line = ({ op, path, where }) => `${op} ${path}${where === "local" ? "" : ` on ${where}`}`

export const renderPreview = (receipt) => [
  `${receipt.flow} will make ${receipt.effects.length} change${receipt.effects.length === 1 ? "" : "s"}.`,
  ...receipt.effects.map((effect) => `  ${line(effect)}`),
  "Nothing else in the workspace or on a listed remote should change.",
  `If a step fails: ${receipt.onFailure}`,
  ""
].join("\n")

const headline = {
  match: "Every predicted change happened, and no other change was seen in the observed folders and remotes.",
  mismatch: "What happened differs from the preview.",
  incomplete: "The predicted changes happened, but some activity could not be observed."
}
export const renderComparison = (result) => [
  headline[result.verdict],
  ...result.differences.map((difference) => `  ${difference.kind}: ${line(difference)}`),
  ...result.problems.map((problem) => `  not observed: ${problem}`),
  ""
].join("\n")
