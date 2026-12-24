// Two versions of one flow, side by side on the inputs both have run.
import { baselineStore, changedSteps, compareRuns, versions } from "./compare-runs.mjs"
import { recordsFor } from "./history-store.mjs"
import { esc, icon } from "./icons.mjs"
import { count, duration, row, swap } from "./modes.mjs"
import { revisionOf } from "./run-trace.mjs"

const changes = { regressed: "Regressed", improved: "Improved", same: "Same", missing: "Missing run", undecided: "Undecided" }
const modes = { dry: "Dry run", sample: "Sample test", local: "On-device AI", api: "API", manual: "Manual", mcp: "Connected agent", providers: "Live", browser: "Browser", cloud: "Cloud" }
const storage = { getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) }

export function mountCompare({ ctx, debug, surface, panel, showPanel, setMode }) {
  const pointer = baselineStore(storage)
  let active = false, store = null, dataset = "runs", before = null, after = null, list = [], result = null, turn = 0, last = null

  async function load() {
    const own = ++turn, { family } = ctx.context(), flow = ctx.plain()
    const next = await recordsFor(flow, family).catch(() => ({ runs: [], evals: [] }))
    if (own !== turn) return
    store = next
    const baseline = pointer.current(family), draft = { flow, name: ctx.versionName(), source: ctx.flow() }
    list = versions({ draft, variants: ctx.versions(), runs: store.runs, baseline })
    const current = revisionOf(flow), has = id => list.some(item => item.revision === id)
    // The open version is the candidate. The baseline is the promoted one, or
    // the oldest other version with runs.
    if (!has(after) || after === before) after = current
    if (!has(before) || before === after) {
      before = (baseline && baseline.revision !== after && baseline.revision) ||
        store.runs.findLast(({ raw }) => raw.revision && raw.revision !== after)?.raw.revision ||
        list.find(item => item.revision !== after)?.revision || null
    }
    render()
  }
  debug.on(() => {
    const ended = !debug.current && debug.traces[0]
    if (active && ended && ended !== last) { last = ended; void load() }
  })

  const version = id => list.find(item => item.revision === id)
  const metric = (name, format) => {
    const a = result.before[name], b = result.after[name]
    const show = value => value === undefined ? "Not reported" : format(value)
    const delta = a !== undefined && b !== undefined && a !== b ? (b > a ? "+" : "−") + format(Math.abs(b - a)) : ""
    return `<td>${esc(show(a))}</td><td>${esc(show(b))}${delta ? ` <small>${esc(delta)}</small>` : ""}</td>`
  }
  const passing = side => side.decided ? side.passing + " / " + side.decided : "Not scored"
  const cell = side => !side ? "Not run" : (side.score !== undefined ? Math.round(side.score) + " · " : "") +
    (side.completed ? "Completed" : side.pass === undefined ? "Undecided" : side.pass ? "Pass" : "Fail")
  const options = selected => list.map(item => `<option value="${item.revision}" ${item.revision === selected ? "selected" : ""}>${esc(item.name)}</option>`).join("")
  // The input text is known only for runs from this tab or with kept results.
  const inputOf = item => {
    const own = debug.traces.find(trace => (item.before ?? item.after) && trace.runId === (item.before ?? item.after).runId)
    if (own) return { input: own.input, inputs: own.inputs, mode: own.mode }
    const raw = (item.before ?? item.after)?.run.raw
    return raw?.input.text && !raw.input.text.startsWith('{"input"') ? { input: raw.input.text, mode: raw.mode } : null
  }

  function render() {
    if (!active) return
    const { family } = ctx.context(), baseline = pointer.current(family)
    result = before && after ? compareRuns({ runs: store.runs, evals: store.evals, dataset, baseline: before, candidate: after }) : null
    const a = version(before), b = version(after)
    if (!a || !b) {
      swap(surface, `<div class="mode-card empty"><h2>Compare versions</h2><p>Run this flow, change it, then run it again.</p>
        <button class="btn primary" data-key="run" data-do="run">${icon("play", 15)}Run</button></div>`)
      return swap(panel, '<div class="heading"><h2>Changed steps</h2></div>')
    }
    const promotable = result.matched > 0 && baseline?.revision !== after
    swap(surface, `<div class="mode-card">
      <div class="mode-head"><h2>Compare versions</h2>
        <label>Cases<select data-key="dataset" data-pick="dataset"><option value="runs">Recorded inputs</option>
          <option value="evals" ${dataset === "evals" ? "selected" : ""} ${store.evals.length ? "" : "disabled"}>Saved evals (${store.evals.length})</option></select></label></div>
      <p class="matched"><b>${result.matched} of ${result.total}</b> matched${result.regressions.length ? ` · <b class="bad">${count(result.regressions.length, "regression")}</b>` : ""}${result.judgeChanged ? " · Evaluator changed" : ""}</p>
      <div class="table"><table><thead><tr><th scope="col">Metric</th>
        <th scope="col"><label>Baseline<select data-key="before" data-pick="before">${options(before)}</select></label></th>
        <th scope="col"><label>Candidate<select data-key="after" data-pick="after">${options(after)}</select></label></th></tr></thead><tbody>
        <tr><th scope="row">Score</th>${metric("score", value => String(Math.round(value * 10) / 10))}</tr>
        <tr><th scope="row">Passing</th><td>${passing(result.before)}</td><td>${passing(result.after)}</td></tr>
        <tr><th scope="row">Cost / case</th>${metric("cost", value => "$" + value.toFixed(5))}</tr>
        <tr><th scope="row">Tokens / case</th>${metric("tokens", value => Math.round(value).toLocaleString("en-US"))}</tr>
        <tr><th scope="row">Duration</th>${metric("ms", duration)}</tr></tbody></table></div>
      <h3>Cases</h3>
      ${result.rows.length ? `<div class="table"><table class="cases"><thead><tr><th scope="col">Input</th><th scope="col">Baseline</th><th scope="col">Candidate</th><th scope="col">Change</th></tr></thead>
        <tbody>${result.rows.map((item, i) => `<tr class="${item.change}"><th scope="row">${esc(item.label)}<small>${esc(modes[item.mode] ?? item.mode ?? "")}</small></th>
          ${["before", "after"].map(side => `<td>${item[side] ? `<button data-key="${side}-${i}" data-trace="${esc(item[side].runId)}" title="Open run">${esc(cell(item[side]))}</button>`
            : version(side === "before" ? before : after)?.flow && inputOf(item) ? `<button class="btn" data-key="${side}-${i}" data-missing="${i}" data-side="${side}">Run</button>` : "Not run"}</td>`).join("")}
          <td>${esc(item.reason ?? changes[item.change])}</td></tr>`).join("")}</tbody></table></div>` : '<p class="muted">No recorded runs of these versions.</p>'}
      <div class="mode-foot"><span>Baseline · <b>${esc(baseline?.name ?? "Not set")}</b></span>
        ${pointer.history(family).length > 1 ? `<button class="btn" data-key="undo" data-do="undo">${icon("undo", 15)}Undo</button>` : ""}
        <button class="btn primary" data-key="promote" data-do="promote" ${promotable ? "" : "disabled"}>Promote candidate</button></div></div>`)

    const steps = a.flow && b.flow ? changedSteps(a.flow, b.flow) : null
    swap(panel, `<div class="heading"><h2>${steps ? count(steps.length, "changed step") : "Changed steps"}</h2>
        <button class="narrow-close" data-close-panel aria-label="Close details" title="Close details">${icon("close")}</button></div>
      ${!steps ? '<p class="muted">The older version is not saved on this device.</p>' : steps.length ? steps.map(item => `<section class="diff ${item.type}">
        <h3>${esc(item.name)}</h3><small>${esc(item.type[0].toUpperCase() + item.type.slice(1))}</small>
        ${(item.fields ?? []).map(field => `<b>${esc(field.name)}</b><del>${esc(field.before)}</del><ins>${esc(field.after)}</ins>`).join("")}</section>`).join("") : '<p class="muted">Same steps</p>'}`)
  }

  function review() {
    const { family } = ctx.context(), candidate = version(after), from = version(before)
    if (!result?.matched || pointer.current(family)?.revision === after) throw new Error("Run both versions on the same input first.")
    document.querySelector("#promote")?.remove()
    const dialog = document.createElement("dialog"), unmatched = result.total - result.matched, bad = result.regressions
    dialog.id = "promote"
    dialog.setAttribute("aria-labelledby", "promote-title")
    dialog.innerHTML = `<h2 id="promote-title">Promote ${esc(candidate.name)}?</h2>
      ${row("Version", candidate.revision)}${row("Replaces", from.name + " · " + from.revision)}${row("Matched cases", result.matched + " of " + result.total)}
      ${unmatched ? row("Not compared", count(unmatched, "case")) : ""}
      ${result.rows.every(item => !item.matched || item.mode === "dry") ? row("Evidence", "Dry runs only") : ""}
      ${bad.length ? `<h3>${count(bad.length, "regression")}</h3><ul>${bad.map(item => `<li>${esc(item.label)} · ${esc(cell(item.before))} → ${esc(cell(item.after))}</li>`).join("")}</ul>
        <label class="check"><input type="checkbox"> Accept ${count(bad.length, "regression")}</label>` : ""}
      <p class="muted">Changes the baseline on this device. Nothing is deployed.</p>
      <div class="foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" data-confirm ${bad.length ? "disabled" : ""}>Set baseline</button></div>`
    document.body.append(dialog)
    const confirm = dialog.querySelector("[data-confirm]"), accept = dialog.querySelector("input")
    const reviewed = { family, revision: after, regressions: bad.length }
    if (accept) accept.onchange = event => { if (event.isTrusted) confirm.disabled = !accept.checked }
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close()
    dialog.onclose = () => dialog.remove()
    confirm.onclick = event => {
      // Only a person promotes. A script or an agent can open this review.
      if (!event.isTrusted) return
      if (reviewed.revision !== after || reviewed.family !== ctx.context().family) return dialog.close()
      try {
        pointer.promote(family, { revision: after, name: candidate.name, regressions: bad.length, matched: result.matched, total: result.total }, from)
        ctx.notify("Baseline set to " + candidate.name + ".")
      } catch { ctx.notify("Could not save the baseline on this device.") }
      dialog.close()
      render()
      surface.querySelector('[data-do="undo"]')?.focus()
    }
    dialog.showModal()
  }

  surface.addEventListener("change", event => {
    const pick = event.target.dataset.pick
    if (!active || !pick) return
    if (pick === "dataset") dataset = event.target.value
    // Choosing the other side's version swaps them.
    if (pick === "before") { if (event.target.value === after) after = before; before = event.target.value }
    if (pick === "after") { if (event.target.value === before) before = after; after = event.target.value }
    render()
  })
  surface.addEventListener("click", event => {
    const button = active && event.target.closest("button")
    if (!button) return
    if (button.dataset.trace) return ctx.showRun(button.dataset.trace)
    if (button.dataset.missing) {
      const item = result.rows[button.dataset.missing], target = version(button.dataset.side === "before" ? before : after)
      return ctx.run({ version: target, prefill: inputOf(item) })
    }
    if (button.dataset.do === "run") ctx.run()
    if (button.dataset.do === "promote") review()
    if (button.dataset.do === "undo") {
      if (!event.isTrusted) return
      const back = pointer.undo(ctx.context().family)
      if (back) ctx.notify("Baseline set to " + back.name + ".")
      render()
    }
  })

  return {
    enter() { active = true; last = debug.traces[0] ?? null; swap(surface, ""); void load() },
    leave() { active = false; turn++; document.querySelector("#promote")?.close() },
    ready: load,
    showDetails: showPanel,
    state: () => ({ baseline: before, candidate: after, promoted: pointer.current(ctx.context().family)?.revision ?? null,
      versions: list.map(({ revision, name, runs }) => ({ revision, name, runs })),
      ...(result ? { matched: result.matched, total: result.total, regressions: result.regressions.length, before: result.before, after: result.after } : {}) }),
    async command({ action, revision }) {
      await load()
      if (action === "review_promotion") return review()
      if (!version(revision)) throw new Error("Choose a revision from compare.versions.")
      if (action === "set_baseline") { if (revision === after) after = before; before = revision }
      else { if (revision === before) before = after; after = revision }
      render()
    }
  }
}
