// Reads what `smthrs runs logs <run> --format jsonl` prints, for one run or
// several of the same flow, into the shape the forecast needs. A compiled plan
// is optional and says which values each step reads.
const engine = "flows.engine."
const list = value => Array.isArray(value) ? value : []
// A race or a child run has rules of its own. Saying so beats a wrong forecast.
const covered = new Set(["ActionCall", "AndThen", "All", "Branch", "Catch", "FlowCall", "Map", "Succeed", "Fail"])

// The command line prints each event as a chunk, and holds each engine record
// inside an event of its own. The engine's bare records are read as well.
export function parse(text) {
  const lines = text.split("\n").filter(line => line.trim()).map((line, i) => {
    try { return JSON.parse(line) } catch { throw new Error(`Line ${i + 1} is not JSON.`) }
  })
  const runs = new Map()
  for (const line of lines) {
    if (line?.type === "done" && JSON.stringify(line).includes("--after ")) throw new Error("This log stops early. Export it again without a limit.")
    const row = line?.type === "chunk" ? line.data : line
    const kind = row?.kind ?? row?.eventType, held = row?.payload
    if (kind === "control.engine.projection-gap" && held?.reason !== "rewound") throw new Error("Part of this run is missing from the log.")
    const own = kind === "control.engine.event" ? { id: held.executionId, round: held.generation, sequence: held.sequence, kind: held.eventType, at: held.emittedAtMs, payload: held.payload }
      : { id: row?.runId, round: 0, sequence: row?.sequence ?? row?.seq, kind, at: row?.occurredAt ?? row?.emittedAtMs, payload: held }
    if (typeof own.kind !== "string" || !own.kind.startsWith(engine)) continue
    // A run that was rewound is copied out again in full, so only the last copy counts.
    const known = runs.get(own.id)
    if (known && known.round > own.round) continue
    if (!known || known.round < own.round) runs.set(own.id, { round: own.round, events: [] })
    runs.get(own.id).events.push({ ...own, at: Number(own.at), payload: own.payload ?? {} })
  }
  return new Map([...runs].map(([id, { events }]) => [id, events.sort((x, y) => x.sequence - y.sequence)]))
}

function readRun(id, events) {
  const nodes = new Map(), edges = [], attempts = new Map(), published = new Set(), settled = new Map()
  let flow, digest, hit = false
  for (const { kind, payload, sequence, at } of events) {
    const type = kind.slice(engine.length)
    if (type === "plan-recorded" || type === "subgraph-appended") {
      flow ??= payload.flow
      digest ??= payload.digest
      // A long plan is recorded over several pages, and a step can appear on more than one with the rest of what it waits for.
      for (const node of list(payload.graph?.nodes)) nodes.set(node.id, { ...node, dependsOn: [...new Set([...list(nodes.get(node.id)?.dependsOn), ...list(node.dependsOn)])] })
      for (const edge of list(payload.graph?.edges)) edges.push(edge)
    } else if (type === "node-settled") settled.set(payload.nodeId, payload)
    else if (type === "attempt-started" || type === "attempt-finished") {
      const own = attempts.get(payload.stepKeyDigest) ?? { began: sequence, at }
      own.tier ??= payload.tier
      if (type === "attempt-finished") { own.ended = sequence; own.until = at; own.done = payload.state === "succeeded" }
      attempts.set(payload.stepKeyDigest, own)
    } else if (type === "cache-provenance" && (payload.action === "admitted" || payload.recordedRunId !== undefined)) {
      published.add(payload.keyDigest)
      if (payload.action === undefined && payload.recordedRunId !== id) hit = true
    }
  }
  if (!nodes.size) throw new Error(`Run ${id} has no recorded plan.`)
  return { id, flow, digest, hit, at: events[0].at, nodes, edges, attempts, published, settled }
}

// Which steps' answers make up the value of this node.
function sources(run, id, path = [], open = new Set()) {
  const node = run.nodes.get(id)
  if (!node || open.has(id)) return []
  open.add(id)
  const into = (child, rest = []) => run.nodes.has(child) ? sources(run, child, rest, open) : []
  if (node.kind === "ActionCall") return [id]
  if (node.kind === "AndThen") return into(id + ".then", path)
  // A different path taken is a different value, so the decision counts too.
  if (node.kind === "Branch") return [...into(id + ".branch"), ...into(id + ".then", path), ...into(id + ".else", path)]
  if (node.kind === "All" && path.length && run.nodes.has(`${id}.all.${path[0]}`)) return into(`${id}.all.${path[0]}`, path.slice(1))
  return list(node.dependsOn).flatMap(child => into(child))
}

const ran = outcome => outcome === "built" || outcome === "clean" || outcome === "failed"

// The engine settles a step as skipped both when its path was not taken and when
// the run stopped before its turn. Only the first of those stays skipped next time.
function paths(run, visible) {
  const reached = visible.filter(node => ran(run.settled.get(node.id)?.outcome)).map(node => node.id)
  const under = side => reached.some(id => id === side || id.startsWith(side + "."))
  // Something around it failed, so nothing says which path it would have taken.
  const stopped = [...run.nodes.values()].filter(node => node.kind !== "ActionCall" && run.settled.get(node.id)?.outcome === "failed").map(node => node.id)
  const cut = id => run.settled.get("root") === undefined || stopped.some(owner => id === owner || id.startsWith(owner + ".") && !id.startsWith(owner + ".failure"))
  const known = new Map()
  // yes, no or open, for one side of one decision.
  return (owner, side) => {
    const key = `${owner.id}.${side}`
    if (!known.has(key)) known.set(key, owner.kind === "Catch"
      ? { failed: "yes", built: "no", clean: "no" }[run.settled.get(owner.id + ".protected")?.outcome] ?? (cut(owner.id) ? "open" : "no")
      : under(key) ? "yes" : under(`${owner.id}.${side === "then" ? "else" : "then"}`) || !cut(owner.id) ? "no" : "open")
    return known.get(key)
  }
}

// Does this host reuse results between runs? A result taken from another run says
// yes. Two runs of one plan that gave the same step two names say no: a step that
// waits for nothing had the same input both times. Anything less says nothing.
function sharing(runs) {
  let known
  const before = new Map()
  for (const run of runs) {
    const names = new Map([...run.nodes.values()].filter(node => node.kind === "ActionCall" && node.tier === "sealed" && !list(node.dependsOn).length)
      .map(node => [node.id, list(run.settled.get(node.id)?.stepKeyDigests)]).filter(([, keys]) => keys.length && keys.every(key => run.published.has(key))))
    const earlier = before.get(run.digest)
    if (run.hit) known = true
    else if (earlier && [...names].some(([id, keys]) => earlier.has(id) && String(earlier.get(id)) !== String(keys))) known = false
    before.set(run.digest, names)
  }
  return known
}

export function read(text, plan) {
  if (!text.trim()) throw new Error("This file is empty.")
  const all = [...parse(text)].map(([id, events]) => readRun(id, events))
  if (!all.length) throw new Error("This file has no Smithers run in it.")
  // A child run is part of the run that started it, not a run to ask about.
  const children = new Set(all.flatMap(run => [...run.settled.values()].map(end => end.childExecutionId)))
  const runs = all.filter(run => !children.has(run.id)).sort((a, b) => a.at - b.at)
  const last = runs.at(-1), same = runs.filter(run => run.flow === last.flow)
  for (const node of last.nodes.values()) {
    if (!covered.has(node.kind)) throw new Error(`This run uses ${node.kind}, which the forecast does not cover.`)
    if (node.kind === "FlowCall" && !last.nodes.has(node.id + ".flow")) throw new Error("This run starts another run, which the forecast does not cover.")
  }
  const visible = [...last.nodes.values()].filter(node => node.kind === "ActionCall")
  const ids = new Set(visible.map(node => node.id))
  // Containers do no work of their own, so waiting for one is waiting for what it holds.
  const memo = new Map()
  const through = id => {
    if (ids.has(id)) return [id]
    if (!memo.has(id)) { memo.set(id, []); memo.set(id, [...new Set(list(last.nodes.get(id)?.dependsOn).flatMap(through))]) }
    return memo.get(id)
  }
  const planned = new Map((plan?.nodes ?? []).map(node => [node.id, node])), exact = Boolean(plan)
  const names = value => [...new Set(list(value))].sort().join("\n")
  // The record names its plan a different way, so the shape is what the two can be held to.
  if (plan && (plan.flow !== last.flow || planned.size !== last.nodes.size || [...last.nodes.values()].some(node => !planned.has(node.id) || names(planned.get(node.id).dependsOn) !== names(node.dependsOn))))
    throw new Error("This plan is not the one the last run used.")
  const links = [], gates = [], taken = paths(last, visible), off = new Set()
  for (const node of visible) {
    const read = new Set(!exact ? [] : planned.get(node.id).material.inputs.filter(input => input._tag === "Ref").flatMap(input => sources(last, input.from, [...input.path])))
    const wait = new Set(list(node.dependsOn).flatMap(through))
    for (const from of new Set([...read, ...wait])) if (from !== node.id) links.push({ from, to: node.id, reads: exact ? read.has(from) : null })
    for (const at of [...node.id.matchAll(/\.(?:then|else|failure)(?=\.|$)/g)].map(match => match.index)) {
      const owner = last.nodes.get(node.id.slice(0, at)), side = node.id.slice(at + 1).split(".")[0]
      const value = owner?.kind === "Branch" && side !== "failure", failure = owner?.kind === "Catch" && side === "failure"
      if (!value && !failure) continue
      const now = taken(owner, side)
      if (now === "no") off.add(node.id)
      for (const by of value ? sources(last, owner.id + ".branch") : through(owner.id + ".protected"))
        gates.push({ step: node.id, by, on: value ? "value" : "failure", ...(now === "open" ? { open: true } : {}) })
    }
  }
  // An attempt does not name its step. One that finished while the run was stopping is
  // saved, but no step claims it, so any unreached step of its tier may be the one.
  const unclaimed = run => {
    const claimed = new Set([...run.settled.values()].flatMap(end => list(end.stepKeyDigests)))
    return [...run.attempts].filter(([key, own]) => own.done && !claimed.has(key)).map(([, own]) => own.tier ?? "sealed")
  }
  const late = new Set(unclaimed(last)), left = new Set(same.flatMap(unclaimed))
  const steps = visible.map(node => {
    const end = last.settled.get(node.id), own = list(end?.stepKeyDigests).map(key => last.attempts.get(key)).filter(Boolean)
    const samples = [], history = same.map(run => ({ run, end: run.settled.get(node.id) })).filter(item => item.end)
    let chances = 0, moves = 0
    for (const [i, { run, end }] of history.entries()) {
      const tries = list(end.stepKeyDigests).map(key => run.attempts.get(key)).filter(item => item?.until !== undefined)
      if (end.outcome === "built" && tries.length) samples.push(Math.max(...tries.map(item => item.until)) - Math.min(...tries.map(item => item.at)))
      if (!i || !list(end.stepKeyDigests).length) continue
      // Its key names what it read. The question is how often that moved when a step before it ran again.
      const before = history[i - 1], again = list(node.dependsOn).flatMap(through).some(id => run.settled.get(id)?.outcome === "built")
      if (again) { chances++; if (String(before.end.stepKeyDigests) !== String(end.stepKeyDigests)) moves++ }
    }
    const recorded = same.some(run => list(run.settled.get(node.id)?.stepKeyDigests).some(key => run.published.has(key)))
    const outcome = ran(end?.outcome) ? end.outcome : off.has(node.id) ? "skipped" : "unreached"
    return { id: node.id, name: node.action ?? node.id, tier: node.tier ?? "sealed", shared: node.tier === "sealed" && recorded,
      person: node.action === "system/human-task", outcome, late: outcome === "unreached" && late.has(node.tier) || undefined, left: outcome === "unreached" && left.has(node.tier) || undefined, samples, moves: (moves + 1) / (chances + 1),
      began: own.length ? Math.min(...own.map(item => item.began)) : undefined, ended: own.length ? Math.max(...own.map(item => item.ended ?? Infinity)) : undefined }
  })
  return { title: last.flow ?? "Run", id: last.id, runs: same.length, exact, shares: sharing(runs), steps, links, gates }
}
