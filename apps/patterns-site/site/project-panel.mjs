import { esc } from "./icons.mjs"
import { listCommand, projectEval, runCommand, trust } from "./project-evals.mjs"
import { recordDialog } from "./run-history.mjs"

function command(parent, value, title) {
  parent.innerHTML = `<div class="record-tools"><strong>${esc(title)}</strong>
    <button class="btn">Copy command</button></div><pre tabindex="0">${esc(value)}</pre>`
  const button = parent.querySelector("button")
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value)
      button.textContent = "Copied"
    } catch { button.textContent = "Select the command to copy" }
  }
}

function chooseSuite(view, result, selected) {
  const { suites } = result
  if (!suites.length) {
    view.textContent = "No suites found. Check that your project contains evals/**/*.eval.ts modules."
    return
  }
  view.innerHTML = `<label>Project suite<select>${suites.map((name, i) =>
    `<option value="${i}">${esc(name)}</option>`).join("")}</select></label>
    <small>${trust}</small><div class="record-pane"></div>
    <small>Import the output file below, including when the CLI reports an inconclusive run.</small>`
  const select = view.querySelector("select")
  const target = view.querySelector(".record-pane")
  if (selected !== undefined) select.selectedIndex = suites.indexOf(selected)
  function show(value) {
    try { command(target, value ?? runCommand(suites, suites[select.selectedIndex]), "Run locally") }
    catch (error) { target.textContent = error.message }
  }
  select.onchange = () => show()
  show(result.runCommand)
}

function scorer(row) {
  return `<span title="${esc(row.scorer)}">${esc(row.scorerName || row.scorer.slice(0, 12))}</span>`
}

function findings(report) {
  if (!report) return "<small>Baseline not compared. A score alone has no gate verdict.</small>"
  return `<strong>Baseline · ${report.baselineScores} scores · Exit ${report.exitCode}</strong>
    <p>${esc(report.summary)}</p>` +
    [["Regression", report.regressions], ["Nondeterminism", report.nondeterminism]].map(([label, items]) =>
      items.map(item => `<div>${label} · ${esc(item.case)} / ${scorer(item)} · ${item.baseline} → ${item.actual}</div>`).join("")
    ).join("") + report.missing.map(item =>
      `<div>Missing from ${item.side} · ${esc(item.case)} / ${scorer(item)}</div>`).join("")
}

function showRun(view, result) {
  view.innerHTML = `<strong>${esc(result.suite)} · ${result.status}</strong>
    <small>Run ${esc(result.runId)}</small>${findings(result.comparison)}
    ${result.cases.map(item => `<section class="record-card"><b>${esc(item.case)}</b>
      ${item.error ? `<p>${esc(item.error.code)} · ${esc(item.error.message)}</p>` : ""}
      ${item.observations.map(row => `<div>${scorer(row)} ·
        ${row.kind === "score" ? row.score : "Inconclusive"}
        ${row.reason ? " · " + esc(row.reason) : ""}</div>`).join("") || "<small>No observations</small>"}
    </section>`).join("")}
    <div class="record-pane"></div>`
  if (result.compareCommand) {
    command(view.lastElementChild, result.compareCommand, "Compare locally with an existing baseline")
  }
}

export function openProjectEvals(args) {
  const initial = projectEval(args)
  const { body, find } = recordDialog("Project evals")
  body.innerHTML = `<section class="record-card">
      <div class="record-pane" data-list></div>
      <small>Run in your project root to find suites without loading them. Paste the JSON below to choose one.</small>
    </section>
    <div class="record-pane" data-eval-output aria-live="polite"></div>
    <section class="record-card">
      <label>Suite list, run or comparison JSON<textarea rows="3" placeholder="Paste smthrs eval JSON" spellcheck="false"></textarea></label>
      <div class="record-tools"><button class="btn primary" data-read>Read JSON</button>
        <button class="btn" data-file>Open file</button>
        <input type="file" accept=".json,application/json" hidden>
        <small>Local files stay in this dialog. To share a report from your agent, close this panel and ask it to use project_eval with showInStudio.</small></div>
      <div role="alert"></div>
    </section>`
  command(find("[data-list]"), listCommand, "Find suites locally")
  const output = find("[data-eval-output]")
  find(".heading button").setAttribute("aria-label", "Close project evals")
  const alert = find("[role=alert]")
  const input = find("textarea")
  const file = find("input")
  function render(result, source, selected) {
    output.replaceChildren()
    find("[data-list]").parentElement.hidden = Boolean(result.cases)
    if (result.suites) chooseSuite(output, result, selected)
    else if (result.cases) showRun(output, result)
    if (output.childElementCount) {
      output.insertAdjacentHTML("afterbegin", `<small>${source} · Unverified</small>`)
      output.scrollIntoView({ block: "nearest" })
    }
  }
  function read(json) {
    try {
      if (json.length > 4_000_000) throw new Error("Choose JSON under 4 MB.")
      render(projectEval({ artifact: JSON.parse(json) }), "Imported")
      input.value = alert.textContent = ""
    } catch (error) {
      render({})
      alert.textContent = error instanceof SyntaxError ? "Paste valid JSON or open a JSON file." : error.message
    }
  }
  find("[data-read]").onclick = () => read(input.value)
  find("[data-file]").onclick = () => file.click()
  file.onchange = async () => {
    const chosen = file.files[0]
    if (!chosen) return
    file.value = ""
    if (chosen.size > 4_000_000) {
      render({})
      alert.textContent = "Choose a file under 4 MB."
      return
    }
    try { read(await chosen.text()) }
    catch { render({}); alert.textContent = "Unable to read this file." }
  }
  render(initial, "Supplied by connected agent", args?.suite)
  return initial
}
