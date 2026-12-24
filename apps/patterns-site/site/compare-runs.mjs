// Compares two versions of one flow on inputs both have actually run. A case
// one side never ran is missing, not failed, and never enters a total.
import { compareEval, stepIds } from "./run-records.mjs"
import { revisionOf } from "./run-trace.mjs"
import { walk } from "./flow.mjs"

const key = "smithers.patterns.baseline.v1"

// Everything that can be compared: the open draft, saved variants, the
// baseline, and versions known only from their runs. Newest runs name them.
export function versions({ draft, variants, runs, baseline }) {
  const found = new Map()
  const add = (revision, version) => {
    if (!revision) return
    const own = found.get(revision)
    found.set(revision, own ? { ...version, ...own, flow: own.flow ?? version.flow, variantId: own.variantId ?? version.variantId } : { revision, ...version })
  }
  for (const item of variants) add(revisionOf(item.flow), { name: item.name, flow: item.flow, source: item.source, variantId: item.id })
  add(revisionOf(draft.flow), draft)
  if (baseline) add(baseline.revision, { name: baseline.name })
  for (const { raw } of runs) add(raw.revision, { name: raw.variant || "Earlier version", flow: raw.flow })
  const names = new Map()
  return [...found.values()].map(version => {
    const count = (names.get(version.name) ?? 0) + 1
    names.set(version.name, count)
    return { ...version, name: version.name + (count > 1 ? " · " + version.revision.slice(0, 6) : ""),
      runs: runs.filter(run => run.raw.revision === version.revision).length }
  })
}

const settled = raw => raw.status === "completed" || raw.status === "failed"
// Reused results are not fresh evidence for a version.
const fresh = raw => !raw.steps.some(step => step.outcome === "reused")

function side(run, test) {
  if (!run) return null
  const { raw } = run, scores = raw.scores ?? []
  const verdict = test ? compareEval(test, raw).verdict : null
  const costs = raw.usage ?? []
  const sum = name => costs.length && costs.every(item => Number.isFinite(item[name])) ? costs.reduce((n, item) => n + item[name], 0) : undefined
  return { run, runId: raw.runId, ms: raw.endedAt - raw.startedAt, cost: sum("cost"), tokens: sum("tokens"),
    score: scores.length ? scores.reduce((n, item) => n + item.score, 0) / scores.length : undefined,
    judge: scores.map(item => item.id + item.definition).sort().join(),
    // Finishing without an evaluator is not a pass.
    completed: !test && !scores.length && raw.status === "completed",
    pass: test ? verdict === "inconclusive" ? undefined : verdict === "pass"
      : raw.status === "failed" ? false : scores.length ? scores.every(item => item.pass) : undefined }
}

const mean = values => values.length && values.every(value => value !== undefined)
  ? values.reduce((n, value) => n + value, 0) / values.length : undefined

// One case per input and run mode. `dataset` is "runs" or "evals".
export function compareRuns({ runs, evals = [], dataset = "runs", baseline, candidate }) {
  const cases = new Map()
  const usable = runs.filter(({ raw }) => raw.revision && raw.input?.digest && settled(raw) && fresh(raw))
  const idOf = raw => raw.mode + "/" + raw.input.digest
  if (dataset === "evals") {
    for (const { raw: test, number } of evals) {
      if (test.scope !== "flow") continue
      const modes = [...new Set(usable.filter(run => run.raw.input.digest === test.input.digest).map(run => run.raw.mode))]
      for (const mode of modes.length ? modes : [null]) cases.set(test.id + "/" + mode, { id: test.id + "/" + mode, label: "Eval #" + number, mode, input: test.input.digest, test })
    }
  } else {
    for (const { raw } of usable) {
      if (raw.revision !== baseline && raw.revision !== candidate) continue
      if (!cases.has(idOf(raw))) cases.set(idOf(raw), { id: idOf(raw), mode: raw.mode, input: raw.input.digest, label: raw.input.text })
      else cases.get(idOf(raw)).label ??= raw.input.text
    }
  }
  // Runs arrive newest first, so the first match is the latest.
  const latest = (item, revision) => usable.find(({ raw }) => raw.revision === revision && raw.mode === item.mode && raw.input.digest === item.input)
  const rows = [...cases.values()].map((item, i) => {
    const before = side(latest(item, baseline), item.test), after = side(latest(item, candidate), item.test)
    const matched = !!before && !!after
    const sameJudge = matched && before.judge === after.judge
    let change = "same", reason
    if (!matched) change = "missing"
    else if (before.completed && after.completed) change = "same"
    else if (before.completed && after.run.raw.status === "failed") change = "regressed"
    else if (after.completed && before.run.raw.status === "failed") change = "improved"
    else if (before.pass === undefined || after.pass === undefined) change = "undecided"
    else if (before.pass && !after.pass) change = "regressed"
    else if (!before.pass && after.pass) change = "improved"
    else if (!sameJudge) { change = "undecided"; reason = "Evaluator changed" }
    else if (after.score < before.score) change = "regressed"
    else if (after.score > before.score) change = "improved"
    return { ...item, label: item.label?.split("\n")[0].slice(0, 80) || "Case " + (i + 1), before, after, matched, sameJudge, change, reason }
  })
  const matched = rows.filter(row => row.matched)
  const comparable = matched.length > 0 && matched.every(row => row.sameJudge)
  const metrics = name => {
    const all = matched.map(row => row[name])
    const decided = all.filter(item => item.pass !== undefined)
    return { score: comparable ? mean(all.map(item => item.score)) : undefined, passing: decided.filter(item => item.pass).length,
      decided: decided.length, cost: mean(all.map(item => item.cost)), tokens: mean(all.map(item => item.tokens)), ms: mean(all.map(item => item.ms)) }
  }
  return { rows, matched: matched.length, total: rows.length, before: metrics("before"), after: metrics("after"),
    judgeChanged: matched.length > 0 && !comparable, regressions: rows.filter(row => row.change === "regressed") }
}

const labels = { text: "Instructions", role: "Role", name: "Name", threshold: "Pass score", limit: "Limit", labels: "Paths",
  key: "Output name", format: "Format", kind: "Kind", fields: "Fields", inputs: "Inputs" }

// What changed between two versions, step by step.
export function changedSteps(before, after) {
  const rows = flow => {
    const nodes = [flow.trigger, ...walk(flow.steps)]
    return stepIds(flow).map(item => ({ ...item, step: nodes[item.index] }))
  }
  const old = rows(before), next = rows(after), result = []
  for (const row of next) {
    const prior = old.find(item => item.id === row.id)
    if (!prior) result.push({ type: "added", id: row.id, name: row.step.name, index: row.index })
    else if (prior.definition !== row.definition) {
      const fields = [...new Set([...Object.keys(prior.step), ...Object.keys(row.step)])].filter(name => name !== "lists" &&
        JSON.stringify(prior.step[name]) !== JSON.stringify(row.step[name]))
      const show = value => value === undefined ? "None" : typeof value === "string" ? value : JSON.stringify(value)
      result.push({ type: "changed", id: row.id, name: row.step.name, index: row.index,
        fields: fields.map(name => ({ name: labels[name] ?? name, before: show(prior.step[name]), after: show(row.step[name]) })) })
    }
  }
  for (const row of old) if (!next.some(item => item.id === row.id)) result.push({ type: "removed", id: row.id, name: row.step.name })
  if (!result.length && revisionOf(before) !== revisionOf(after)) result.push({ type: "moved", name: "Step order" })
  return result
}

// The baseline is a named pointer. Moving it changes nothing that is deployed.
export function baselineStore(storage) {
  const read = () => {
    try {
      const data = JSON.parse(storage.getItem(key) ?? "{}")
      return data && typeof data === "object" && !Array.isArray(data) ? data : {}
    } catch { return {} }
  }
  const history = family => {
    const items = Object.hasOwn(read(), family) ? read()[family] : []
    return Array.isArray(items) ? items.filter(item => typeof item?.revision === "string" && typeof item.name === "string") : []
  }
  const write = (family, items) => storage.setItem(key, JSON.stringify({ ...read(), [family]: items.slice(-20) }))
  return {
    history, current: family => history(family).at(-1) ?? null,
    promote(family, { revision, name, regressions, matched, total }, from) {
      const items = history(family)
      // The starting point is kept too, so the first promotion can be undone.
      if (!items.length && from) items.push({ revision: from.revision, name: from.name, at: Date.now() })
      write(family, [...items, { revision, name, regressions, matched, total, at: Date.now() }])
    },
    undo(family) {
      const items = history(family)
      if (items.length < 2) return null
      write(family, items.slice(0, -1))
      return items.at(-2)
    }
  }
}
