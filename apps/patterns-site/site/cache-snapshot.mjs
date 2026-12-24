// What a local cache held when someone looked, written by cache-inspect.mjs.
// It never changes what a run recorded: a step read from cache stays a read
// after its entry is evicted, and an entry present now does not make a hit.
import { digest } from "./run-records.mjs"

export const snapshotVersion = 1

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value)
const count = value => Number.isSafeInteger(value) && value >= 0
const isTime = value => count(value) && value <= 8.64e15
const time = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC"
const refusals = {
  link: "symbolic link or shared file", size: "too large", invalid: "not a cache entry",
  mismatch: "belongs to another target", unread: "could not be read"
}
const record = value => isObject(value) && typeof value.runId === "string" && count(value.sequence) && isTime(value.storedAt)

function buildFact(entry, run, node) {
  if (entry.state === "present" && isTime(entry.storedAt)) {
    const later = node.state === "read" && run.at !== undefined && run.ms !== undefined && entry.storedAt > run.at + run.ms
    return `Present · stored ${time(entry.storedAt)}${later ? ", after this build" : ""}`
  }
  if (entry.state === "absent") return "Not present"
  if (entry.state === "refused") return `Entry refused · ${refusals[entry.reason] ?? refusals.unread}`
  return "Unknown"
}

function stepFacts(entry, clean) {
  const { head, origin } = entry, facts = []
  if (entry.state === "unknown") return [["Local cache", "Unknown"]]
  if (record(head)) {
    const same = origin && head.runId === origin.runId && head.sequence === origin.sequence
    facts.push(["Local cache", `Present · ${same ? "same record" : `run ${clean(head.runId)} · event ${head.sequence}`}`])
  } else {
    // A stored record always had a head, so a record without one was evicted.
    facts.push(["Local cache", record(origin) ? "Evicted · original record kept" : "Not present"])
  }
  if (origin) facts.push(["Original record", record(origin) ? `Stored ${time(origin.storedAt)}` : "Not in this database"])
  return facts
}

// Adds facts to the steps the snapshot names. States and counts stay as recorded.
export function withSnapshot(run, snapshot, clean) {
  if (snapshot === undefined) return run
  if (!isObject(snapshot) || snapshot.version !== snapshotVersion || !isTime(snapshot.inspectedAt) ||
    !Array.isArray(snapshot.entries)) throw new Error("This file's cache snapshot is not readable.")
  const owned = new Map()
  for (const entry of snapshot.entries) {
    if (isObject(entry) && typeof entry.owner === "string" && typeof entry.key === "string") {
      owned.set(JSON.stringify([run.kind === "workflow" ? clean(entry.owner) : entry.owner, entry.key]), entry)
    }
  }
  const nodes = run.nodes.map(node => {
    const keys = !node.key ? [] : run.kind === "workflow" ? node.key.split("+") : [node.key]
    const facts = keys.flatMap(key => {
      const entry = owned.get(JSON.stringify([run.kind === "workflow" ? run.runId : node.id, key]))
      if (!entry) return []
      const own = run.kind === "workflow" ? stepFacts(entry, clean) : [["Local cache", buildFact(entry, run, node)]]
      return keys.length > 1 ? own.map(([name, value]) => [name, `${key.slice(0, 12)} · ${value}`]) : own
    })
    return facts.length ? { ...node, facts: [...node.facts, ...facts] } : node
  })
  const notes = [...run.notes, `Local cache checked ${time(snapshot.inspectedAt)}.`]
  if (snapshot.matched !== true) notes.push("The supplied cache holds nothing from this run, so absence proves nothing.")
  const id = digest(run.id + JSON.stringify([nodes, notes])).slice(0, 16)
  return { ...run, id, nodes, notes, inspectedAt: snapshot.inspectedAt }
}
