// Reads what Smithers already recorded about cache use. Nothing here runs a
// step, contacts a cache or guesses: a state without a record is "unknown".
import { withSnapshot } from "./cache-snapshot.mjs"
import { digest, scrub } from "./run-records.mjs"

export const maxBytes = 8_000_000
export const maxNodes = 2000

export const states = {
  read: { label: "Cache read", tone: "green" },
  partial: { label: "Partly cached", tone: "teal" },
  replay: { label: "Durable replay", tone: "indigo" },
  invalidated: { label: "Invalidated", tone: "amber" },
  ran: { label: "Recomputed", tone: "blue" },
  failed: { label: "Failed", tone: "rose" },
  skipped: { label: "Skipped", tone: "neutral" },
  running: { label: "Not settled", tone: "neutral" },
  unknown: { label: "Unknown", tone: "neutral" }
}

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value)
const text = value => typeof value === "string" && value ? value : undefined
const number = value => Number.isFinite(value) && value >= 0 ? value : undefined
const list = value => Array.isArray(value) ? value : []

// A log can carry credentials and home directories. Neither is evidence.
export const clean = value => scrub(value)
  .replace(/(?:\/(?:Users|home|Volumes|private|tmp|var|root)|[A-Za-z]:\\)[^\s"'`,;:)\]}]*/g, path =>
    "…/" + (path.split(/[\\/]/).filter(Boolean).at(-1) ?? ""))
  .slice(0, 1000)
const short = key => key ? key.replace(/^key1_/, "").slice(0, 12) : undefined
export const shortKey = short

function finish(source) {
  if (source.nodes.length > maxNodes) throw new Error(`This run has more than ${maxNodes} steps.`)
  const known = new Set(source.nodes.map(node => node.id))
  for (const node of source.nodes) node.dependsOn = [...new Set(node.dependsOn)].filter(id => known.has(id) && id !== node.id)
  const counts = {}
  for (const node of source.nodes) counts[node.state] = (counts[node.state] ?? 0) + 1
  const evidence = { ...source, counts }
  return { ...evidence, id: digest(JSON.stringify(evidence)).slice(0, 16) }
}

// ---- Repository builds: `smthrs build|test|ci`, its receipt and saved report

const buildStates = { hit: "read", ran: "ran", failed: "failed", skipped: "skipped", cancelled: "skipped" }

function buildNode(row, plan) {
  let state = buildStates[row.status] ?? "unknown"
  const facts = []
  const reason = text(row.notReused)
  if (reason && state === "ran") state = "invalidated"
  if (reason) facts.push(["Not reused", clean(reason)])
  if (text(row.notStored)) facts.push(["Not stored", clean(row.notStored)])
  if (plan?.cacheable === false) facts.push(["Cache", "Not cacheable"])
  if (row.status === "cancelled") facts.push(["Outcome", "Cancelled"])
  if (text(row.blockedBy)) facts.push(["Blocked by", clean(row.blockedBy)])
  if (text(row.error)) facts.push(["Error", clean(row.error)])
  return {
    id: row.label, label: clean(row.label), type: text(row.target) ?? text(plan?.target) ?? "Target",
    dependsOn: list(plan?.dependencies).filter(text), state, key: text(row.key) ?? text(plan?.keyPreview),
    ms: number(row.durationMs), facts
  }
}

function buildEvidence(data, name) {
  const rows = list(data.results ?? data.targets).filter(row => text(row?.label))
  if (!rows.length) throw new Error("This build report lists no targets.")
  const planned = new Map(list(data.plan?.targets).filter(row => text(row?.label)).map(row => [row.label, row]))
  const nodes = rows.map(row => buildNode(row, planned.get(row.label)))
  const seen = new Set(nodes.map(node => node.id))
  // The plan named it, the results did not. That is a gap, not a hit.
  for (const [label, row] of planned) {
    if (!seen.has(label)) nodes.push({ ...buildNode({ label }, row), facts: [["Outcome", "No result recorded"]] })
  }
  const notes = []
  if (isObject(data.peerCache)) notes.push("Peer cache was in use. This report does not say which cache served each read.")
  return finish({
    kind: "build", title: clean(data.command ?? data.verb ?? data.plan?.verb ?? "build") +
      (text(data.pattern ?? data.plan?.pattern) ? " " + clean(data.pattern ?? data.plan.pattern) : ""),
    name: clean(name), revision: short(text(data.workspace?.commit)), dirty: data.workspace?.dirty === true,
    runId: text(data.id) && short(data.id), at: number(data.startedAt), ms: number(data.durationMs),
    ok: typeof data.ok === "boolean" ? data.ok : undefined,
    graph: planned.size > 0, nodes, notes
  })
}

// `graph` points from a target to what it needs. `--plan` points the other way.
function graphEvidence(data) {
  const edges = new Map()
  const add = (label, needs) => { if (text(label) && text(needs)) edges.set(label, [...edges.get(label) ?? [], needs]) }
  const inverted = !("format" in data) && !list(data.edges).some(edge => text(edge?.kind))
  for (const edge of list(data.edges)) inverted ? add(edge?.to, edge?.from) : add(edge?.from, edge?.to)
  for (const row of data.targets) for (const needs of list(row.dependencies)) add(row.label, needs)
  return { kind: "graph", labels: data.targets.map(row => row?.label).filter(text), edges }
}

// Adds an imported graph to a build that carries none, if it covers every target.
export function withGraph(evidence, graphs) {
  if (evidence.kind !== "build" || evidence.graph) return evidence
  const graph = graphs.findLast(item => evidence.nodes.every(node => item.labels.includes(node.id)))
  if (!graph) return evidence
  const known = new Set(evidence.nodes.map(node => node.id))
  // A target outside this report still carries a dependency between two inside it.
  const reach = (label, seen = new Set()) => (graph.edges.get(label) ?? []).flatMap(needs => {
    if (seen.has(needs)) return []
    seen.add(needs)
    return known.has(needs) ? [needs] : reach(needs, seen)
  })
  return { ...evidence, graph: true, separateGraph: true,
    nodes: evidence.nodes.map(node => ({ ...node, dependsOn: [...new Set(reach(node.id))].filter(id => id !== node.id) })) }
}

// ---- Durable workflow runs: `smthrs runs logs <run> --format jsonl`

const prefix = "flows.engine."
// Each one says the lookup found a record and refused it.
const refusals = {
  expired: event => `Record expired${number(event.ageMs) !== undefined ? ` · ${event.ageMs} ms old, limit ${event.ttlMs} ms` : ""}`,
  stale_read_set: () => "Files the step read have changed",
  replay_failed: event => "Record could not be replayed" + (text(event.reason) ? ` · ${clean(event.reason)}` : ""),
  unverified_read_set: () => "Files the step read could not be verified"
}

function payloadOf(event) {
  const value = event.payload
  if (typeof value?.text === "string" && "clipped" in value) {
    if (value.clipped) return undefined
    try { return JSON.parse(value.text) } catch { return undefined }
  }
  return isObject(value) ? value : undefined
}

function workflowEvidence(runId, rows, name) {
  const events = rows.map(row => ({ sequence: row.sequence ?? row.seq, kind: row.kind ?? row.eventType,
    at: number(row.occurredAt ?? row.emittedAtMs), payload: payloadOf(row) }))
    .filter(event => typeof event.kind === "string" && Number.isInteger(event.sequence))
    .sort((a, b) => a.sequence - b.sequence)
  // A missing sequence may be the very cache event a step needs.
  const partial = events.length !== rows.length || events.some(event => !event.payload) ||
    events.some((event, i) => event.sequence !== (i ? events[i - 1].sequence : events[0].sequence) + (i ? 1 : 0)) ||
    events[0]?.sequence > 1
  const plan = new Map(), settled = new Map(), started = new Map(), cache = new Map(), invalidated = new Map()
  let flow, revision, status
  for (const { kind, payload, at, sequence } of events) {
    if (!payload) continue
    const type = kind.startsWith(prefix) ? kind.slice(prefix.length) : kind
    if (type === "plan-recorded" || type === "subgraph-appended") {
      flow ??= text(payload.flow)
      revision ??= text(payload.graph?.sourceRevision)
      for (const node of list(payload.graph?.nodes)) {
        if (!text(node?.id)) continue
        const own = plan.get(node.id)
        plan.set(node.id, { ...own, ...node, dependsOn: [...own?.dependsOn ?? [], ...list(node.dependsOn).filter(text)] })
      }
      for (const edge of list(payload.graph?.edges)) {
        const node = plan.get(edge?.to)
        if (node && text(edge.from)) node.dependsOn = [...node.dependsOn, edge.from]
      }
    } else if (type === "node-scheduled" && text(payload.nodeId)) {
      started.set(payload.nodeId, at)
      if (!plan.has(payload.nodeId)) plan.set(payload.nodeId, { id: payload.nodeId, kind: payload.kind, action: payload.action, dependsOn: [] })
    } else if (type === "node-settled" && text(payload.nodeId)) {
      settled.set(payload.nodeId, { ...payload, at })
      if (!plan.has(payload.nodeId)) plan.set(payload.nodeId, { id: payload.nodeId, action: payload.action, dependsOn: [] })
    } else if (type === "node-invalidated" && text(payload.nodeId)) {
      invalidated.set(payload.nodeId, payload)
    } else if (["cache-provenance", "cache-conflict", "cache-corruption"].includes(type) && text(payload.keyDigest)) {
      const action = type === "cache-provenance" ? text(payload.action) ?? "hit" : type.slice(6)
      cache.set(payload.keyDigest, [...cache.get(payload.keyDigest) ?? [], { ...payload, action, sequence, at }])
    } else if (/(?:^|\.)run\.?-?(completed|failed|cancelled)$/.test(kind)) {
      status = kind.match(/(completed|failed|cancelled)$/)[1]
    }
  }
  if (!plan.size) throw new Error("This run log has no plan or step events.")

  // Containers and values have no work of their own. Their edges pass through.
  const visible = node => !!text(node.action) && node.kind !== "FlowCall"
  const some = [...plan.values()].some(visible)
  const shown = node => !some || visible(node)
  const through = (node, seen = new Set()) => node.dependsOn.flatMap(id => {
    const from = plan.get(id)
    if (!from || seen.has(id)) return []
    seen.add(id)
    return shown(from) ? [id] : through(from, seen)
  })
  const joined = new Set()
  const nodes = [...plan.values()].filter(shown).map(node => {
    const end = settled.get(node.id), keys = list(end?.stepKeyDigests).filter(text)
    const records = keys.flatMap(key => { joined.add(key); return cache.get(key) ?? [] })
    const hits = records.filter(event => event.action === "hit")
    const refused = records.filter(event => refusals[event.action])
    const facts = []
    let state = "running", producer
    if (end) {
      const hitKeys = new Set(hits.map(event => event.keyDigest))
      if (end.outcome === "failed") state = "failed"
      else if (end.outcome === "skipped" || end.outcome === "deferred") state = "skipped"
      else if (hitKeys.size) state = end.outcome === "clean" && hitKeys.size === keys.length ? "read" : "partial"
      else if (end.outcome === "clean") state = partial ? "unknown" : "replay"
      else if (end.outcome === "built") state = refused.length || invalidated.has(node.id) ? "invalidated" : "ran"
      else state = "unknown"
    } else if (partial) state = "unknown"
    if (hits.length) {
      const event = hits.at(-1)
      producer = { runId: text(event.recordedRunId), sequence: event.recordedEventSeq }
      facts.push(["Produced by", `run ${clean(producer.runId ?? "unknown")}${Number.isInteger(producer.sequence) ? ` · event ${producer.sequence}` : ""}`])
      facts.push(["Evidence", `cache-provenance · event ${event.sequence}`])
    }
    if (state === "replay") facts.push(["Source", "This run's own records. No cache read was recorded."])
    for (const event of refused) facts.push(["Not reused", refusals[event.action](event)])
    const change = invalidated.get(node.id)
    if (change) facts.push(["Not reused", `Measured inputs changed · ${short(text(change.from)) ?? "?"} → ${short(text(change.to)) ?? "?"}`])
    for (const event of records) {
      if (event.action === "admitted") facts.push(["Stored", `event ${event.sequence}`])
      if (event.action === "unpublished") facts.push(["Not stored", clean(event.message ?? event.stage ?? "Publication failed")])
      if (event.action === "conflict" || event.action === "conflict_first_writer") facts.push(["Conflict", "Another run stored this key first"])
      if (event.action === "corruption") facts.push(["Corrupt record", clean(event.path ?? "Digest mismatch")])
    }
    if (["ran", "invalidated"].includes(state) && !records.length) facts.push(["Cache", partial ? "No event in this partial log" : "No cache event recorded"])
    if (end?.outcome === "deferred") facts.push(["Outcome", "Deferred"])
    if (end?.attempts > 1) facts.push(["Attempts", String(end.attempts)])
    if (text(node.declaredAt?.path)) facts.push(["Declared", clean(node.declaredAt.path) + (node.declaredAt.line ? ":" + node.declaredAt.line : "")])
    const begin = started.get(node.id)
    return { id: node.id, label: clean(node.action ?? node.id), type: node.tier === "sealed" ? "Sealed step" : text(node.tier) ?? text(node.kind) ?? "Step",
      dependsOn: through(node), state, key: keys.length ? keys.join("+") : undefined,
      // Measured from schedule to settle, so it includes time spent waiting.
      ms: end?.at !== undefined && begin !== undefined ? end.at - begin : undefined, wait: true, producer, facts }
  })
  const loose = [...cache].filter(([key]) => !joined.has(key)).flatMap(([, rows]) => rows)
  const notes = []
  if (partial) notes.push("Partial log. Missing events are shown as unknown.")
  if (loose.length) notes.push(`${loose.length} cache event${loose.length === 1 ? " is" : "s are"} not tied to a step.`)
  const times = events.map(event => event.at).filter(at => at !== undefined)
  return finish({ kind: "workflow", title: clean(flow ?? "Workflow run"), name: clean(name), runId: clean(runId), revision: short(revision),
    at: times[0], ms: times.length ? times.at(-1) - times[0] : undefined, ok: status ? status === "completed" : undefined,
    partial, graph: true, nodes, notes })
}

// ---- Import

function readJson(raw) {
  try { return JSON.parse(raw) } catch { return undefined }
}

// Returns { runs, graphs }. Throws one plain sentence when nothing is usable.
export function readEvidence(raw, name = "Pasted evidence") {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("This file is empty.")
  if (raw.length > maxBytes) throw new Error("This file is larger than 8 MB.")
  let data = readJson(raw)
  if (data === undefined) {
    const rows = raw.split("\n").filter(line => line.trim()).map(readJson)
    if (rows.length < 2 || !rows.some(isObject)) throw new Error("This is not Smithers JSON or JSONL.")
    data = rows.map(row => isObject(row) ? row : {})
  }
  // Command-line envelopes nest the result one level down.
  if (isObject(data) && isObject(data.data) && !data.results && !data.targets) data = data.data
  const local = run => withSnapshot(run, data.cacheSnapshot, clean)
  if (isObject(data) && list(data.results).some(row => text(row?.label))) return { runs: [local(buildEvidence(data, name))], graphs: [] }
  if (isObject(data) && list(data.targets).some(row => text(row?.label))) {
    if (data.targets.some(row => text(row?.status))) return { runs: [local(buildEvidence(data, name))], graphs: [] }
    return { runs: [], graphs: [graphEvidence(data)] }
  }
  let rows = Array.isArray(data) ? data : list(data?.events ?? data?.journal?.events)
  const fallback = text(data?.run?.runId) ?? text(data?.run?.id) ?? text(data?.runId)
  if (data?.journal?.hasMore) rows = [...rows, {}]
  if (isObject(data) && (data.eventType || (data.kind && data.payload))) rows = [data]
  if (!rows.some(row => text(row?.kind ?? row?.eventType))) throw new Error("This file has no Smithers run or build evidence.")
  const groups = new Map()
  const first = text(rows.find(row => text(row?.runId))?.runId) ?? fallback ?? "unknown"
  for (const row of rows) {
    const id = text(row.runId) ?? first
    groups.set(id, [...groups.get(id) ?? [], row])
  }
  const runs = [], errors = []
  for (const [runId, own] of groups) {
    try { runs.push(local(workflowEvidence(runId, own, name))) } catch (error) { errors.push(error) }
  }
  if (!runs.length) throw errors[0]
  return { runs, graphs: [] }
}

// ---- Questions about the graph

export function affected(evidence, id) {
  const found = new Set(), queue = [id]
  while (queue.length) {
    const from = queue.shift()
    for (const node of evidence.nodes) {
      if (node.dependsOn.includes(from) && !found.has(node.id) && node.id !== id) { found.add(node.id); queue.push(node.id) }
    }
  }
  return [...found]
}

// What two runs' recorded keys prove about one step.
export function change(evidence, before, id) {
  const node = evidence.nodes.find(item => item.id === id), old = before?.nodes.find(item => item.id === id)
  if (!before || !node) return undefined
  if (!old) return { kind: "new" }
  if (!node.key || !old.key) return { kind: "unknown" }
  if (node.key === old.key) return { kind: "same", old }
  const causes = node.dependsOn.filter(needs => {
    const now = evidence.nodes.find(item => item.id === needs), then = before.nodes.find(item => item.id === needs)
    return now?.key && then?.key && now.key !== then.key
  })
  return { kind: "changed", old, causes }
}

// Only a measured run of the same key counts. A guess about time saved is worse than none.
export function saved(evidence, runs, id) {
  const node = evidence.nodes.find(item => item.id === id)
  if (node?.state !== "read" || node.ms === undefined || !node.key) return undefined
  for (const run of runs) {
    const source = run.id !== evidence.id && run.kind === evidence.kind &&
      run.nodes.find(item => item.id === id && item.key === node.key && ["ran", "invalidated"].includes(item.state) && item.ms !== undefined)
    if (source) return { ran: source.ms, read: node.ms, run }
  }
  return undefined
}

// The run a cache read names, when it was imported too and stored that key.
export function producerOf(evidence, runs, id) {
  const node = evidence.nodes.find(item => item.id === id)
  if (!node?.producer?.runId) return undefined
  const run = runs.find(item => item.kind === "workflow" && item.runId === clean(node.producer.runId))
  const source = run?.nodes.find(item => item.key === node.key)
  return source ? { run, node: source } : undefined
}

// Column per dependency depth. A malformed cycle stays in its first column.
export function depths(evidence) {
  const byId = new Map(evidence.nodes.map(node => [node.id, node])), depth = new Map()
  for (const start of evidence.nodes) {
    const stack = [start.id], open = new Set()
    while (stack.length) {
      const id = stack.at(-1)
      if (depth.has(id)) { stack.pop(); continue }
      open.add(id)
      const waiting = byId.get(id).dependsOn.filter(needs => !depth.has(needs) && !open.has(needs))
      if (waiting.length) stack.push(...waiting)
      else {
        depth.set(id, Math.max(-1, ...byId.get(id).dependsOn.map(needs => depth.get(needs) ?? -1)) + 1)
        stack.pop()
      }
    }
  }
  return depth
}
