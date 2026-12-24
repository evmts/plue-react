#!/usr/bin/env node
// Checks a recorded build or durable run against the local cache it used and
// prints one file the Flows cache view imports. Reads only the paths it is given.
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { inspectBuildCache, inspectStepCache, readPlain, Refused } from "./cache-inspect-store.mjs"
import { clean, maxBytes, readEvidence, withGraph } from "./site/cache-evidence.mjs"
import { snapshotVersion } from "./site/cache-snapshot.mjs"

export const usage = `Usage:
  node cache-inspect.mjs <report.json> --cache <.flows/cache> [--graph <graph.json>] > evidence.json
  node cache-inspect.mjs <run.jsonl> --db <state.sqlite> > evidence.json`

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value)
const text = value => typeof value === "string" && value ? value : undefined
const list = value => Array.isArray(value) ? value : []

// Copies named fields only, so a stored output or payload is never carried along.
const pick = (value, keep, prose = []) => Object.fromEntries([
  ...keep.filter(name => ["string", "number", "boolean"].includes(typeof value?.[name])).map(name => [name, value[name]]),
  ...prose.filter(name => text(value?.[name])).map(name => [name, clean(value[name])])
])

function parse(raw) {
  let data
  try { data = JSON.parse(raw) } catch {
    return raw.split("\n").filter(line => line.trim()).map(line => { try { return JSON.parse(line) } catch { return {} } })
  }
  return isObject(data) && isObject(data.data) && !data.results && !data.targets ? data.data : data
}

// ---- Repository builds

function buildSource(data, run) {
  const plans = new Map(list(data.plan?.targets).map(row => [row?.label, row]))
  const rows = list(data.results ?? data.targets).filter(row => text(row?.label))
  return {
    ...pick(data, ["id", "verb", "command", "pattern", "ok", "startedAt", "durationMs"]),
    ...(isObject(data.workspace) ? { workspace: pick(data.workspace, ["commit", "dirty"]) } : {}),
    ...(isObject(data.peerCache) ? { peerCache: {} } : {}),
    results: rows.map(row => pick(row, ["label", "target", "status", "durationMs", "key"], ["notReused", "notStored", "blockedBy", "error"])),
    ...(run.graph ? { plan: { ...pick(data.plan, ["verb", "pattern"]), targets: run.nodes.map(node =>
      ({ ...pick(plans.get(node.id), ["target", "cacheable", "keyPreview"]), label: node.id, dependencies: node.dependsOn })) } } : {})
  }
}

// ---- Durable runs

const prefix = "flows.engine."
const cacheEvents = ["cache-provenance", "cache-conflict", "cache-corruption"]

function payloadOf(type, value) {
  if (type === "plan-recorded" || type === "subgraph-appended") {
    const graph = value.graph
    return { ...pick(value, ["flow"]), graph: { ...pick(graph, ["sourceRevision"]),
      nodes: list(graph?.nodes).map(node => ({ ...pick(node, ["id", "kind", "action", "tier"]), dependsOn: list(node?.dependsOn).filter(text),
        ...(isObject(node?.declaredAt) ? { declaredAt: pick(node.declaredAt, ["line"], ["path"]) } : {}) })),
      edges: list(graph?.edges).map(edge => pick(edge, ["from", "to"])) } }
  }
  if (type === "node-scheduled") return pick(value, ["nodeId", "kind", "action"])
  if (type === "node-settled") return { ...pick(value, ["nodeId", "action", "outcome", "attempts"]), stepKeyDigests: list(value.stepKeyDigests).filter(text) }
  if (type === "node-invalidated") return pick(value, ["nodeId", "from", "to"])
  if (cacheEvents.includes(type)) {
    return pick(value, ["keyDigest", "action", "recordedRunId", "recordedEventSeq", "ttlMs", "ageMs"], ["reason", "message", "stage", "path"])
  }
  return {}
}

function runSource(data) {
  const rows = Array.isArray(data) ? data : list(data?.events ?? data?.journal?.events)
  const first = text(rows.find(row => text(row?.runId))?.runId) ?? text(data?.run?.runId) ?? text(data?.run?.id) ?? text(data?.runId) ?? "unknown"
  const events = rows.map(row => {
    const kind = text(row?.kind ?? row?.eventType)
    if (!kind) return {}
    let value = row.payload
    if (typeof value?.text === "string" && "clipped" in value) {
      try { value = value.clipped ? undefined : JSON.parse(value.text) } catch { value = undefined }
    }
    return { ...pick({ sequence: row.sequence ?? row.seq, occurredAt: row.occurredAt ?? row.emittedAtMs }, ["sequence", "occurredAt"]),
      kind, runId: text(row.runId) ?? first,
      // A clipped payload stays missing, so the import still calls the log partial.
      ...(isObject(value) ? { payload: payloadOf(kind.startsWith(prefix) ? kind.slice(prefix.length) : kind, value) } : {}) }
  })
  return { journal: { events, hasMore: data?.journal?.hasMore === true } }
}

function stepsOf(events) {
  const steps = new Map()
  const add = (runId, key, origin) => {
    const id = JSON.stringify([runId, key])
    steps.set(id, { runId, key, origin: origin ?? steps.get(id)?.origin })
  }
  for (const { kind, runId, payload } of events) {
    for (const key of list(payload?.stepKeyDigests)) add(runId, key)
    if (kind === prefix + "cache-provenance" && text(payload?.keyDigest) && text(payload.recordedRunId) &&
      Number.isSafeInteger(payload.recordedEventSeq)) {
      add(runId, payload.keyDigest, { runId: payload.recordedRunId, sequence: payload.recordedEventSeq })
    }
  }
  return [...steps.values()]
}

// ---- Command

function readInput(path, what) {
  try {
    const raw = readPlain(path, maxBytes)
    if (raw !== undefined) return raw
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    throw new Error(error.reason === "size" ? `The ${what} is larger than 8 MB.` : `The ${what} is not a plain readable file.`)
  }
  throw new Error(`The ${what} does not exist.`)
}

export function inspect({ evidence, cache, db, graph, now = Date.now }) {
  if (!evidence || !cache === !db || db && graph) throw new Error(usage)
  const raw = readInput(evidence, "report or run log"), data = parse(raw)
  const { runs } = readEvidence(raw)
  if (!runs.length) throw new Error("This is a graph. Name the build report first and pass the graph with --graph.")
  const kind = runs[0].kind
  if (kind === "build" && !cache) throw new Error("A build report needs --cache.")
  if (kind === "workflow" && !db) throw new Error("A run log needs --db.")
  let source, found
  if (kind === "build") {
    const graphs = graph ? readEvidence(readInput(graph, "graph")).graphs : []
    const run = withGraph(runs[0], graphs)
    if (graph && !run.graph) throw new Error("This graph does not cover every target in the report.")
    source = buildSource(data, run)
    // A planned key preview was never looked up, so only recorded keys are.
    found = inspectBuildCache(cache, source.results.filter(row => text(row.key)))
  } else {
    source = runSource(data)
    found = inspectStepCache(db, stepsOf(source.journal.events))
  }
  const output = JSON.stringify({ ...source, cacheSnapshot: { version: snapshotVersion, inspectedAt: now(), ...found } }) + "\n"
  // Prove the file imports before anyone tries it.
  readEvidence(output)
  return output
}

function main() {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      cache: { type: "string" }, db: { type: "string" }, graph: { type: "string" }, help: { type: "boolean", short: "h" } } })
    if (values.help) return console.log(usage)
    if (positionals.length !== 1) throw new Error(usage)
    process.stdout.write(inspect({ evidence: positionals[0], ...values }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()
