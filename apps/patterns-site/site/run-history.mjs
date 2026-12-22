import { asEval, compareEval } from "./run-records.mjs"
import { clearRecords, recordsFor, removeEval, saveEval, stepRef } from "./history-store.mjs"
import { esc, icon } from "./icons.mjs"

const modeNames = { dry: "Dry run · simulated", sample: "Sample test", local: "On-device AI",
  api: "API", manual: "Manual", mcp: "Connected agent", browser: "Browser", cloud: "Cloud" }

function runLabel(run) {
  return "#" + run.number + " · " + (modeNames[run.mode] ?? run.mode) + " · " + run.status
}

function panel(run, step, primary) {
  const entry = step ? run.steps.find(row => row.id === step.id) : run
  return `<section class="record-card">
    <strong>${esc(runLabel(run))}</strong>
    <small>${esc(run.variant)} · ${esc(new Date(run.started).toLocaleString())}</small>
    ${entry ? `<b>${step ? esc(entry.name) : "Workflow result"}</b>
      <small>${esc(entry.status)} · ${esc(entry.source)}${entry.ms == null ? "" : " · " + esc(entry.ms) + " ms"}</small>
      ${entry.decision ? `<small>${esc(entry.decision)}</small>` : ""}
      ${entry.passes > 1 ? `<small>Last of ${esc(entry.passes)} completed passes</small>` : ""}
      ${entry.changed ? "<small>Step edited since this run</small>" : ""}
      ${entry.text != null ? `<pre tabindex="0">${esc(entry.text)}</pre>` : "<small>No result kept</small>"}
      ${primary && entry.id !== "trigger" && entry.text && !entry.reused && entry.status === "completed" ? '<button class="btn" data-save>Save as eval</button>' : ""}`
      : "<small>No recorded step</small>"}
  </section>`
}

export function recordDialog(title) {
  const dialog = document.createElement("dialog")
  dialog.id = "run-history"
  dialog.setAttribute("aria-labelledby", "record-title")
  dialog.innerHTML = `<div class="heading"><h2 id="record-title"></h2>
    <button aria-label="Close history" title="Close history">${icon("close")}</button></div>
    <div class="record-body"></div>`
  document.body.append(dialog)
  const find = selector => dialog.querySelector(selector)
  const body = find(".record-body")
  find(".heading button").onclick = () => dialog.close()
  dialog.onclose = () => dialog.remove()
  find("h2").textContent = title
  dialog.showModal()
  return { dialog, body, find }
}

export async function openHistory(flow, family, selected) {
  const { dialog, body, find } = recordDialog("Run history")
  let store
  try { store = await recordsFor(flow, family) }
  catch {
    body.textContent = "Unable to read history for this workflow."
    return
  }
  let step = selected ? stepRef(flow, selected) : null
  let run, compare, suite = false
  function render() {
    find("h2").textContent = suite ? "Evals" : step ? "Step history" : "Run history"
    const runs = store.runs.filter(item => !step || item.steps.some(s => s.id === step.id))
    if (!runs.includes(run)) run = runs[0]
    const others = runs.filter(item => item !== run)
    if (!others.includes(compare)) compare = null
    body.innerHTML = `<div class="record-tools">
      <button class="btn" data-runs aria-pressed="${!suite && !step}">Run history</button>
      <button class="btn" data-evals aria-pressed="${suite}">Evals (${store.evals.length})</button>
      <button class="btn" data-action="project-evals">Project evals</button>
      <small>${store.temporary ? "Storage unavailable · Runs and evals stay in this tab only" : "On this device · Last 20 runs"}</small>
      <button class="btn" data-clear>Clear history</button></div>
      <div class="record-pane" id="record-view"></div>`
    find("[data-runs]").onclick = () => { step = compare = null; suite = false; render() }
    find("[data-evals]").onclick = () => { suite = true; render() }
    const view = find("#record-view")
    find("[data-clear]").onclick = () => {
      view.innerHTML = `<p>Delete all runs and evals for this workflow and its variants on this device?</p>
        <div class="record-tools"><button class="btn" data-cancel>Cancel</button>
        <button class="btn" data-delete>Delete runs and evals</button></div>`
      find("[data-cancel]").onclick = render
      find("[data-delete]").onclick = async () => {
        await clearRecords(family)
        store = await recordsFor(flow, family)
        run = step = compare = null
        suite = false
        render()
      }
    }
    if (suite) return showSuite(view, store, item => { run = item; step = compare = null; suite = false; render() })
    if (!run) {
      view.textContent = "No history yet. Use Play to start a run. Choose Keep results to compare outputs."
      return
    }
    view.innerHTML = `<strong>${esc(step?.name ?? flow.name)}</strong>
      <div class="record-grid">
        <div class="record-list" aria-label="Newest runs first">${runs.map((item, i) =>
          `<button data-record="${i}" aria-pressed="${run === item}">${esc(runLabel(item))}
            <small>${esc(item.variant)} · ${esc(new Date(item.started).toLocaleTimeString())}</small></button>`).join("")}</div>
        <div class="record-pane">
          ${others.length ? `<label>Compare with<select><option value="">Choose a run</option>
          ${others.map((item, i) => `<option value="${i}" ${compare === item ? "selected" : ""}>${esc(runLabel(item))}</option>`).join("")}
          </select></label>` : ""}
          <div class="${compare ? "record-pair" : "record-pane"}">${panel(run, step, true)}${compare ? panel(compare, step, false) : ""}</div>
          ${step ? "" : `<strong>Step history</strong>${run.steps.map((item, i) =>
            `<div class="record-tools"><button class="btn" data-step="${i}">${esc(item.name)}</button>
              <small>${esc(item.status)} · ${esc(item.source)}${item.ms == null ? "" : " · " + esc(item.ms) + " ms"}</small></div>`).join("")}`}
        </div>
      </div>`
    for (const button of view.querySelectorAll("[data-record]")) {
      button.onclick = () => { run = runs[button.dataset.record]; render(); find("[data-record][aria-pressed=true]").focus() }
    }
    for (const button of view.querySelectorAll("[data-step]")) {
      button.onclick = () => { step = run.steps[button.dataset.step]; render(); dialog.scrollTop = 0 }
    }
    if (find("select")) find("select").onchange = event => { compare = others[event.target.value]; render(); find("select").focus() }
    if (find("[data-save]")) find("[data-save]").onclick = () => {
      editEval(view, store, run, step, saved => { suite = saved; render() })
    }
  }
  render()
}

function editEval(view, store, run, step, back) {
  view.innerHTML = `<form class="record-card">
    <strong>${step ? "Step · " + esc(step.name) : "Workflow"} · Run #${esc(run.number)}</strong>
    <p>Check recorded runs with the same trigger input. This won’t run the workflow.</p>
    <label>Expected text<input maxlength="500" autocomplete="off" placeholder="Optional · match a phrase in the output"></label>
    <small>This phrase is saved on this device. Leave blank to match the original outcome and output. A phrase checks only the selected output and requires Keep results.</small>
    <div class="record-tools">
      <button type="submit" class="btn primary">Save eval</button>
      <button type="button" class="btn">Cancel</button>
    </div>
    <div role="alert"></div></form>`
  view.querySelector("input").focus()
  view.querySelector("[type=button]").onclick = () => back(false)
  view.querySelector("form").onsubmit = async event => {
    event.preventDefault()
    const value = view.querySelector("input").value.trim()
    try {
      const item = asEval(run.raw, { id: crypto.randomUUID(), stepId: step?.id,
        criteria: value ? [{ type: "contains", value }] : undefined, now: Date.now })
      await saveEval(store, item)
      back(true)
    } catch (error) {
      view.querySelector("[role=alert]").textContent = error.message
    }
  }
}

const reasons = {
  input: "Different trigger input", redacted: "Result not kept",
  missing: "Step missing", unsettled: "Step unfinished"
}

function showSuite(view, store, inspect) {
  if (!store.evals.length) {
    view.textContent = "Choose Keep results before a run. Then choose Save as eval on a workflow or step."
    return
  }
  view.innerHTML = `<p>Check saved evals across recorded runs and variants. Only runs with matching trigger inputs are compared.</p>` +
    store.evals.map((item, i) => `<section class="record-card">
      <strong>${item.step ? "Step · " + esc(item.step.name) : "Workflow"} · Based on #${esc(item.number)}</strong>
      <p>${item.value ? "Contains “" + esc(item.value) + "”" : "Match original outcomes and outputs"}</p>
      ${store.runs.map((run, j) => {
        const { verdict, reason, checks } = compareEval(item.raw, run.raw)
        const explanation = reason ?? checks.find(check => check.verdict === verdict)?.reason
        const baseline = item.raw.runId === run.raw.runId
        const reused = run.steps.find(entry => (!item.step || item.step.id === entry.id) && entry.reused)
        const changed = checks?.some(check => check.changed)
        return `<div class="record-tools">
          <button class="btn" data-inspect="${j}">#${esc(run.number)} · ${esc(run.variant)}</button>
          <b>${reused ? esc(reused.source) : esc(verdict[0].toUpperCase() + verdict.slice(1))}</b>
          <small>${esc(modeNames[run.mode] ?? run.mode)}${baseline ? " · Original" : ""}${explanation ? " · " + esc(reasons[explanation] ?? explanation) : ""}${changed ? " · Step edited" : ""}</small>
        </div>`
      }).join("")}
      <button class="btn" data-remove="${i}">Remove eval</button>
    </section>`).join("")
  for (const button of view.querySelectorAll("[data-inspect]")) {
    button.onclick = () => { inspect(store.runs[button.dataset.inspect]); view.closest("dialog")?.scrollTo(0, 0) }
  }
  for (const button of view.querySelectorAll("[data-remove]")) {
    button.onclick = async () => {
      await removeEval(store, store.evals[button.dataset.remove])
      showSuite(view, store, inspect)
    }
  }
}
