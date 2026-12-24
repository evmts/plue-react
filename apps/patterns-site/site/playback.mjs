import { inbox, refreshInbox } from "./inbox.mjs"
import { liveOptions, liveStatus, openSetup } from "./setup.mjs"
import { beginHistory } from "./history-store.mjs"
import { openHistory } from "./run-history.mjs"
import { bindingsFor, toolStatus } from "./readiness.mjs"
import { runTimer, setupTimer } from "./live-timer.mjs"
import { runReview, setupReview } from "./live-review.mjs"
import { editBrief, showFilm } from "./film.mjs"
import { showSvgFiles, svgFiles, svgSummary } from "./svg-files.mjs"
import { liveDefinition } from "./live.mjs"
import { liveModes, runLive } from "./live-play.mjs"
import { caption, isTrigger, problem, walk } from "./flow.mjs"
import { usesModel } from "./controls.mjs"
import { esc, icon } from "./icons.mjs"
import { cached } from "./local-model.mjs"
import { isReviewStarter, play, reviewExamples } from "./run.mjs"

const cacheOption = () => `<label class="check"><input type="checkbox" class="cache" ${cached === undefined ? "" : "disabled"} ${cached ? "checked" : ""}> ${cached === undefined ? "Keep model on this device for future visits" : cached ? "Model cached on this device" : "Model in memory for this tab"}</label>`

export const modelNotice = () => `<p class="muted">Model steps run on this device with Qwen 2.5 (0.5B). The first use downloads 492 MB from Hugging Face and a verified runtime from jsDelivr. Input stays in this tab. Check results before using them.</p>
  ${cacheOption()}`

const apiStorageKey = "smithers.patterns.api.v1"

function executionModes(review) {
  const connected = typeof window.__smithersMcp?.runStep === "function"
  return `<div class="modes" role="group" aria-label="Run mode">
      ${review ? '<button data-run-mode="sample" aria-pressed="false">Sample test</button>' : ""}
      <button data-run-mode="dry" aria-pressed="true">Dry run (instant)</button>
      <button data-run-mode="local" aria-pressed="false">On-device AI</button>
      <button data-run-mode="api" aria-pressed="false">API / Ollama</button>
      ${connected ? '<button data-run-mode="mcp" aria-pressed="false">Connected agent</button>' : ""}
    </div>
    ${review ? `<div data-mode-panel="sample" hidden>
      <label>Example change<select id="sample-case">${reviewExamples.map((item, i) =>
        `<option value="${i}">${esc(item.label)}</option>`).join("")}</select></label>
      <pre id="sample-diff"></pre>
      <p class="muted">Runs one built-in subtotal test on this example. No AI or GitHub access. Nothing is posted.</p>
    </div>` : ""}
    <div data-mode-panel="local" hidden>
      ${modelNotice()}
      <button id="try-dry">Or test instantly with Dry run (no download)</button>
    </div>
    <div data-mode-panel="dry">
      <p class="muted">Simulated outputs. Inspect the prompts and choose each path. No model calls or downloads.</p>
      <label class="check"><input type="checkbox" id="step-through"> Pause on model steps to customize mock output</label>
    </div>
    <div data-mode-panel="api" hidden>
      <label>Base URL<input id="api-url" type="url" placeholder="http://localhost:11434/v1" autocomplete="off"></label>
      <label>Model<input id="api-model" placeholder="llama3.2" autocomplete="off"></label>
      <label>API key (optional for Ollama)<input id="api-key" type="password" autocomplete="off"></label>
      <p class="muted">Prompts go to this endpoint. Settings stay in this tab.</p>
    </div>
    ${connected ? '<p class="muted" data-mode-panel="mcp" hidden>Model steps send prompts to your connected agent.</p>' : ""}`
}

const modelStep = step => !isTrigger(step.kind) && usesModel(step)

function question(parent, { step, message, choices, signal, placeholder, initialValue }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const el = document.createElement("div")
    el.className = "question"
    if (step.kind === "approve") el.dataset.review = ""
    // Only opt in path choices, tool results and simulated model outputs.
    // Approval and installed review prompts must stay with the human reviewer.
    if (["tool", "branch", "repeat"].includes(step.kind) || modelStep(step)) {
      el.dataset.agentAnswer = choices ? "choice" : "text"
    }
    el.innerHTML = `<p>${esc(message)}</p>${choices ? "" :
      '<textarea rows="3" maxlength="12000" aria-label="Tool result" placeholder="Paste the authorized tool result…" required></textarea>'}<div></div>`
    const field = el.querySelector("textarea")
    if (field && placeholder) field.placeholder = placeholder
    if (field && initialValue !== undefined) {
      field.required = false
      field.value = initialValue
      field.setAttribute("aria-label", "Mock output")
    }
    const stop = () => {
      el.remove()
      reject(signal.reason)
    }
    signal.addEventListener("abort", stop, { once: true })
    for (const [i, label] of (choices ?? ["Continue"]).entries()) {
      const button = document.createElement("button")
      button.className = "btn" + (i ? "" : " primary")
      button.textContent = label
      button.onclick = event => {
        if (!el.isConnected || signal.aborted || (!el.dataset.agentAnswer && !event.isTrusted)) return
        if (field?.required && !field.value.trim()) return field.focus()
        signal.removeEventListener("abort", stop)
        el.remove()
        resolve(field ? field.value : i)
      }
      el.lastElementChild.append(button)
    }
    parent.append(el)
    parent.open = true
    el.scrollIntoView({ block: "nearest" })
  })
}

// Keep raw, redacted text in the receipt. These controls change only the
// presentation of one trace row, even while the model streams more tokens.
function showOutput(row, body, text, compact, done) {
  let pretty
  if (done && text.length <= 64000 && /^\s*[[{]/.test(text)) {
    try {
      // Validate, then indent the original tokens. Re-serializing would
      // round large IDs, drop duplicate fields or reorder numeric keys.
      JSON.parse(text)
      let depth = 0
      pretty = text.replace(/"(?:[^"\\]|\\.)*"|\s+|[{}[\],:]/g, token => {
        if (token.startsWith('"')) return token
        if (token === ":") return ": "
        const open = token === "{" || token === "["
        const close = token === "}" || token === "]"
        if (!open && !close && token !== ",") return ""
        depth += Number(open) - Number(close)
        const indent = "\n" + "  ".repeat(Math.min(depth, 24))
        return close ? indent + token : token + indent
      })
    } catch { /* Plain text, including incomplete JSON. */ }
  }
  const long = compact && (text.length > 400 || text.split("\n", 8).length > 7)
  const existing = row.querySelector(".output-toggle")
  if (!long && !pretty) {
    existing?.remove()
    body.textContent = text
    return
  }
  const toggle = existing ?? document.createElement("button")
  toggle.type = "button"
  toggle.className = "output-toggle"
  if (!existing) row.append(toggle)
  const render = () => {
    const full = toggle.getAttribute("aria-pressed") === "true"
    body.textContent = full ? text : pretty ?? text.split("\n", 6).join("\n").slice(0, 380) + "…"
    toggle.textContent = pretty ? (full ? "Format JSON" : "Show raw JSON") : (full ? "Show less" : "Show full output")
    toggle.setAttribute("aria-pressed", String(full))
  }
  toggle.onclick = () => {
    toggle.setAttribute("aria-pressed", String(toggle.getAttribute("aria-pressed") !== "true"))
    render()
  }
  render()
}

export function openRun(flow, notify, download, hostServices, context = { family: crypto.randomUUID(), variant: "Host" }) {
  const error = problem(flow)
  if (error) return notify(error)
  const dialog = document.querySelector("#playback")
  const find = selector => dialog.querySelector(selector)
  const nodes = [flow.trigger, ...walk(flow.steps)]
  const live = liveDefinition(flow)
  const tools = live ? [] : [...new Map(nodes.filter(s => s.kind === "tool").map(s => [s.role.trim(), s])).values()]
  const modelSteps = !live && nodes.some(modelStep)
  const timer = live?.id === "durable-timer"
  const reviewing = timer || ["human-approval", "human-task", "wait-for-signal"].includes(live?.id)
  const conditions = !live && nodes.some(s => ["branch", "repeat"].includes(s.kind))
  const t = flow.trigger
  const named = t.inputs ?? []
  const review = isReviewStarter(flow)
  const notice = live ? "Installed program · " + live.name : t.kind === "manual"
    ? "One run with your input." : "Trigger inactive. This runs once here."
  dialog.innerHTML = `<div class="heading"><h2>Run flow</h2><button class="btn" id="run-inbox" data-action="inbox">Inbox</button>
    <button aria-label="Close run" title="Close run">${icon("close")}</button></div>
    <div id="run-setup">
      <p class="muted">${esc(flow.name)} · ${esc(caption(t))}</p>
      <p class="muted">${esc(notice)}</p>
      ${named.map(item => `<label>${esc(item.label)}<input data-run-input="${esc(item.key)}" required maxlength="12000" autocomplete="off"></label>`).join("")}
      <label for="run-input">${live?.label ?? "Trigger input"}${named.length ? " (optional)" : ""}</label>
      <textarea id="run-input" maxlength="${live?.maxLength ?? 12000}" rows="${live ? 2 : named.length ? 3 : 5}" ${named.length ? "" : "autofocus"} placeholder="${esc(t.kind === "pull" ? "Paste a pull request and diff…" : t.kind === "push" ? "Paste pushed commits…" : t.text)}"></textarea>
      ${live ? liveModes() : ""}
      ${conditions ? `<label class="check"><input type="checkbox" id="manual-paths" ${review ? "checked" : ""}> Choose paths and loop decisions myself</label>` : ""}
      ${modelSteps ? executionModes(review) : ""}
      ${!live ? `<div class="modes">
        ${modelSteps ? "" : '<button data-run-mode="manual" aria-pressed="true">Manual</button>'}
        <button data-run-mode="providers" aria-pressed="false">Live</button>
      </div>
      <div data-mode-panel="providers" hidden>
        <p class="muted">Assigned agents receive prompts and input. Tools can perform real actions.</p>
        <p id="live-summary"></p><button class="btn" id="live-setup">Setup</button>
      </div>` : ""}
      ${tools.length ? '<details id="tool-preflight" class="requirements"><summary></summary><ul></ul></details>' : ""}
      <div class="record-tools">
        <button class="btn" data-records>Run history</button>
        <label class="check"><input type="checkbox" id="keep-results"> Keep results</label>
      </div>
      <small class="muted">Inputs and outputs are not stored by default. Keep results saves this run’s inputs and outputs on this device. Leave it off for sensitive data.</small>
    </div>
    <div class="run-controls">
      <div><strong role="status" id="run-status"></strong><div class="muted" id="run-progress"></div></div>
      <button id="start-run" class="btn primary">${icon("play")}Start run</button>
      <button id="stop-run" class="btn" hidden>Stop</button>
    </div>
    <div id="film-result"></div>
    <div id="trace"></div>
    <div class="foot" hidden><button class="btn" data-records>Run history</button>
      <button class="btn" id="save-run">${icon("download")}Save run</button>
      <button class="btn" id="another-run">Run again</button></div>`
  for (const button of dialog.querySelectorAll("[data-records]")) {
    button.onclick = () => openHistory(flow, context.family)
  }
  let recording, tracing
  const trace = find("#trace"), status = find("#run-status"), setup = find("#run-setup")
  const start = find("#start-run"), stop = find("#stop-run"), input = find("#run-input")
  let disposeFilm
  if (live?.sample) input.value = live.sample
  if (live?.film) editBrief(input, start)
  if (review) {
    const select = find("#sample-case")
    const showDiff = () => { find("#sample-diff").textContent = reviewExamples[select.value].diff }
    select.onchange = showDiff
    showDiff()
  }
  const rows = new Map(), events = []
  dialog.dataset.workflow = flow.name
  let controller, receipt, mode = live ? "browser" : review ? "sample" : modelSteps ? "dry" : "manual"
  function refreshReview() {
    setup.querySelector(".review-summary")?.remove()
    if (timer) void setupTimer(setup, start, input, status)
    else void setupReview(setup, start, input, status, live.id)
  }
  if (reviewing) refreshReview()
  const apiFields = ["url", "model", "key"]
  const apiSettings = () => Object.fromEntries(apiFields.map(key => [key, find("#api-" + key).value.trim()]))
  function showTools() {
    if (!tools.length) return
    find("#tool-preflight").hidden = mode === "providers"
    if (mode === "providers") return
    const bindings = bindingsFor(mode, hostServices)
    const manual = tools.filter(step => !bindings?.tools.get(step.role.trim())).length
    find("#tool-preflight summary").textContent = manual
      ? `${manual} tool${manual === 1 ? "" : "s"} may need your input`
      : "All tools provided by host"
    find("#tool-preflight ul").innerHTML = tools.map(step =>
      `<li><b>${esc(step.role.trim())}</b> · ${esc(toolStatus(step, false, bindings))}</li>`).join("")
  }
  let providerTimer
  function refreshProviders() {
    if (mode !== "providers" || setup.hidden || !dialog.contains(start)) return
    const { ready, summary } = liveStatus(flow)
    const line = find("#live-summary")
    if (line.textContent !== summary) line.textContent = summary
    if (start.disabled === ready) {
      start.disabled = !ready
      status.textContent = ""
    }
  }
  if (!live) find("#live-setup").onclick = () => openSetup(flow, refreshProviders)
  function switchMode(next) {
    clearInterval(providerTimer)
    if (mode === "providers") start.disabled = false
    if (mode === "cloud" && next !== "cloud") find("#cloud-token").value = ""
    mode = next
    if (mode === "providers") {
      refreshProviders()
      // Host pairing can change without a registry event.
      providerTimer = setInterval(refreshProviders, 500)
    }
    showTools()
    status.textContent = ""
    for (const button of setup.querySelectorAll("[data-run-mode]")) {
      button.setAttribute("aria-pressed", String(button.dataset.runMode === mode))
    }
    for (const panel of setup.querySelectorAll("[data-mode-panel]")) {
      panel.hidden = panel.dataset.modePanel !== mode
    }
    if (conditions) find("#manual-paths").parentElement.hidden = mode === "dry" || mode === "sample"
    if (review) {
      input.hidden = find('label[for="run-input"]').hidden = mode === "sample"
      start.innerHTML = icon("play") + (mode === "sample" ? "Run sample test" : "Start run")
    }
  }
  for (const button of setup.querySelectorAll("[data-run-mode]")) {
    button.onclick = () => switchMode(button.dataset.runMode)
  }
  if (!modelSteps) showTools()
  if (modelSteps) {
    switchMode(mode)
    find("#try-dry").onclick = () => {
      switchMode("dry")
      find("[data-run-mode=dry]").focus()
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem(apiStorageKey))
      for (const key of apiFields) {
        if (typeof saved?.[key] === "string") find("#api-" + key).value = saved[key]
      }
    } catch {}
    find("[data-mode-panel=api]").oninput = () => {
      try { sessionStorage.setItem(apiStorageKey, JSON.stringify(apiSettings())) } catch {}
    }
  }
  // Even an API response that echoes credentials must not put them in a trace.
  function safeText(text) {
    if (mode !== "api" || !text) return text
    const key = find("#api-key").value.trim()
    return key ? text.replaceAll(key, "[redacted]") : text
  }
  function mark() {
    for (const [step, el] of rows) {
      const node = document.querySelector('[data-node="' + nodes.indexOf(step) + '"]')
      if (node) {
        node.dataset.status = el.dataset.status
        node.classList.toggle("blocked", el.dataset.status === "waiting" && (step.kind === "approve" || (reviewing && !timer && live.id !== "wait-for-signal")))
      }
    }
  }
  const observer = new MutationObserver(mark)
  observer.observe(document.querySelector("#world"), { childList: true })
  const progress = find("#run-progress")
  let completed = 0
  function showProgress() {
    // Count completed actions rather than predicting a total across loops or branches.
    const active = [...rows].filter(([, row]) => ["running", "waiting", "writing"].includes(row.dataset.status))
    const current = active.find(([, row]) => row.dataset.status === "waiting") ?? active.at(-1)
    const more = active.length > 1 ? " +" + (active.length - 1) : ""
    const state = current?.[1].dataset.status === "waiting" ? "Waiting for " : ""
    const line = (current ? state + current[0].name + more + " · " : "") + completed + " done"
    if (progress.textContent !== line) progress.textContent = line
  }
  function emit({ step, status: phase, text, decision, provenance, result }) {
    if (controller.signal.aborted || !dialog.open) return
    text = safeText(text)
    recording?.event(step, phase, result ?? text, provenance)
    tracing?.event(step, phase, text, { decision, provenance })
    let el = rows.get(step)
    const index = nodes.indexOf(step)
    if (!el || el.dataset.status === "done") {
      el = document.createElement("details")
      el.open = true
      el.innerHTML = `<summary>${icon(step.kind, 16)}<b>${esc(step.name)}</b><small></small></summary><div></div>`
      rows.set(step, el)
      trace.append(el)
      el.scrollIntoView({ block: "nearest" })
    }
    el.dataset.status = phase
    el.querySelector("small").textContent = phase === "decision" ? "running" : phase
    const body = el.querySelector("div")
    if (phase === "decision") {
      const line = document.createElement("p")
      line.textContent = text
      el.insertBefore(line, body)
    }
    if (phase === "done") {
      if (step !== t) completed++
      inbox.record(flow, context.original?.(step) ?? step, text, mode, decision)
      if (!provenance && mode !== "dry" && mode !== "sample") context.scored?.(step, text)
    }
    showProgress()
    const compact = !live && mode !== "dry" && mode !== "sample" && ["writing", "done"].includes(phase)
    showOutput(el, body, phase === "waiting" || phase === "decision" ? "" : text ?? "", compact, phase === "done" && step !== t)
    if (phase === "done" || phase === "decision" || phase === "failed" || phase === "stopped") {
      events.push({ index, name: step.name, status: phase, text })
    }
    mark()
    if (phase === "done" && step !== nodes.at(-1) && mode !== "dry" && mode !== "sample" && text !== "Winner") el.open = false
  }
  function reset() {
    disposeFilm?.()
    disposeFilm = undefined
    document.querySelectorAll(".node[data-status]").forEach(e => e.removeAttribute("data-status"))
    trace.replaceChildren()
    rows.clear()
    events.length = completed = 0
    progress.textContent = ""
    receipt = undefined
    status.textContent = ""
    start.hidden = setup.hidden = false
    refreshProviders()
    find(".foot").hidden = stop.hidden = true
    const option = find(".cache")?.closest("label")
    if (option && cached !== undefined) option.outerHTML = cacheOption()
  }
  async function ask(request) {
    const message = safeText(request.message)
    const answer = await question(rows.get(request.step), { ...request, message })
    if (request.step.kind === "approve") {
      inbox.record(flow, request.step, message, mode, answer === 0 ? "Approved" : "Declined")
    }
    return answer
  }
  const prompts = new MutationObserver(refreshInbox)
  prompts.observe(trace, { childList: true, subtree: true })
  start.onclick = async () => {
    if (mode === "providers") {
      try { liveOptions(flow) } catch {
        refreshProviders()
        status.textContent = "Needs setup"
        return find("#live-setup").focus()
      }
    }
    const inputs = {}
    for (const item of named) {
      const field = find(`[data-run-input="${item.key}"]`)
      if (!field.value.trim()) {
        status.textContent = `Provide “${item.label}” for this run.`
        return field.focus()
      }
      inputs[item.key] = field.value
    }
    const runInput = mode === "sample" ? reviewExamples[find("#sample-case").value].diff : input.value
    if (!named.length && !runInput.trim()) {
      status.textContent = "Enter trigger input."
      return input.focus()
    }
    if (live && mode === "cloud") {
      const workspace = find("#cloud-workspace")
      const token = find("#cloud-token")
      const validWorkspace = /^cloud-[a-zA-Z0-9_-]{1,120}$/.test(workspace.value.trim())
      if (!validWorkspace || !token.value.trim()) {
        status.textContent = "Enter your running Cloud workspace ID and token."
        return (validWorkspace ? token : workspace).focus()
      }
    }
    const api = mode === "api" ? apiSettings() : null
    const invalidUrl = api && (!/^https?:\/\//i.test(api.url) || !find("#api-url").checkValidity())
    if (api && (invalidUrl || !api.model)) {
      status.textContent = "Enter an API base URL and model name."
      return find(invalidUrl ? "#api-url" : "#api-model").focus()
    }
    const runModelStep = mode === "mcp" ? options => window.__smithersMcp.runStep(options) : null
    dialog.dataset.mode = mode
    controller = new AbortController()
    const { signal } = controller
    const record = recording = beginHistory(flow, context, mode, find("#keep-results").checked,
      [api?.key, find("#cloud-token")?.value.trim()].filter(Boolean), notify, inputs)
    find("#keep-results").checked = false
    // Only a flow the engine runs step by step can pause, reuse or pin.
    tracing = context.debug?.begin(flow, { runId: record.runId, family: context.family, mode, input: runInput, inputs,
      controlled: !!context.docked && !(live && mode !== "dry"), rerun: context.rerun, owner: context.owner })
    let outcome = "failed"
    setup.hidden = start.hidden = true
    stop.hidden = false
    status.textContent = mode === "dry" ? "Dry run · Simulated" : "Running…"
    try {
      if (live && mode !== "dry") {
        const host = mode === "cloud" ? "Smithers Cloud" : "This browser"
        emit({ step: t, status: "done", text: input.value })
        emit({ step: flow.steps[0], status: "running", text: host })
        if (reviewing) {
          receipt = await (timer ? runTimer : runReview)({ definition: live, text: input.value, mode, dialog, signal, status, start,
            steps: flow.steps, emit, rows, services: hostServices?.live })
          outcome = "completed"
          status.textContent = "Completed · " + host
          return
        }
        receipt = await runLive(live, input.value, mode, dialog, signal, hostServices?.live)
        signal.throwIfAborted()
        if (live.film) disposeFilm = showFilm(find("#film-result"), JSON.parse(receipt.result), live.id)
        if (live.id === "localized-screenshots") disposeFilm = showSvgFiles(find("#film-result"), svgFiles(receipt.result))
        const group = flow.steps[0]
        if (group.kind === "parallel") {
          if (!Array.isArray(receipt.lanes) || receipt.lanes.length !== group.lists.length) {
            throw new Error("Missing lane results.")
          }
          for (const [i, list] of group.lists.entries()) {
            const text = receipt.lanes[i]
            const phase = text === "failed" ? "failed" : ["interrupted", "Not started"].includes(text) ? "stopped" : "done"
            emit({ step: list[0], status: phase, text })
          }
        }
        if (group.kind === "repeat") {
          if (!Array.isArray(receipt.rounds) || !receipt.rounds.length || receipt.rounds.length > Number(group.limit)) {
            throw new Error("Missing iteration results.")
          }
          for (const [index, text] of receipt.rounds.entries()) {
            emit({ step: group.lists[0][0], status: "done", text: "Round " + (index + 1) + " · " + text })
          }
        }
        emit({ step: group, status: receipt.exhausted ? "stopped" : "done", text: host + " · " + receipt.executionId, result: receipt.result })
        if (live.research || live.id === "durable-memory" || live.id === "idempotent-side-effects") {
          emit({ step: flow.steps[1], status: "done", text: receipt.result.split("\n", 1)[0] })
        }
        if (live.id === "subflow") {
          if (typeof receipt.childExecutionId !== "string" || !/^[a-f0-9]{64}$/.test(receipt.childExecutionId)) {
            throw new Error("Missing child execution ID.")
          }
          emit({ step: flow.steps[1], status: "done", text: "word-count · " + receipt.childExecutionId, result: receipt.result })
        }
        if (group.kind === "branch") {
          const path = group.lists[receipt.branch]
          if (path?.length !== 1) throw new Error("Missing branch result.")
          emit({ step: path[0], status: "done", text: receipt.result })
        } else {
          const text = live.id === "localized-screenshots" ? svgSummary(receipt.result) : receipt.result
          emit({ step: flow.steps.at(-1), status: "done", text, result: receipt.result })
        }
        outcome = receipt.exhausted ? "stopped" : "completed"
        status.textContent = (receipt.exhausted ? "Limit reached · " : "Completed · ") + host
        return
      }
      const { execute } = await import("./smithers-runtime.mjs")
      const send = hostServices?.fetch ?? ((...args) => globalThis.fetch(...args))
      const result = await play(flow, runInput, { signal, emit, ask, execute: tracing?.wrap(execute, emit) ?? execute, host: hostServices,
        mode, inputs, api, runModelStep, fetch: mode === "api" && tracing ? tracing.fetch(send) : hostServices?.fetch, local: hostServices?.local,
        ...(mode === "providers" ? liveOptions(flow) : {}), ...(mode === "dry" ? {} : { memory: context.memory }),
        stepThrough: mode === "dry" && !!find("#step-through")?.checked,
        manual: !!find("#manual-paths")?.checked, cache: mode === "local" && !!find(".cache")?.checked })
      if (signal.aborted) return
      outcome = "completed"
      status.textContent = mode === "sample" ? "Completed · Sample test" : mode === "dry" ? "Completed · Dry run (simulated)" :
        mode === "manual" ? "Completed" : "Completed · Check model output"
      const final = rows.get(flow.steps.at(-1))
      final.open = true
      if (mode !== "dry") showOutput(final, final.querySelector("div"), safeText(result), mode !== "sample", true)
      final.scrollIntoView({ block: "nearest" })
    } catch (e) {
      status.textContent = signal.aborted
        ? mode === "cloud" ? "Stopped waiting. Check the workspace." : "Stopped"
        : safeText(String(e?.message ?? e))
      if (live && mode !== "dry" && !signal.aborted) emit({ step: flow.steps[0], status: "failed", text: status.textContent })
    } finally {
      const ended = signal.aborted ? "stopped" : outcome
      record.finish(ended, tracing?.finish(ended))
      recording = tracing = undefined
      if (reviewing && mode === "cloud" && dialog.contains(start)) find("#cloud-token").value = ""
      controller.abort()
      if (!dialog.contains(start)) return
      for (const row of rows.values()) {
        if (!["done", "failed"].includes(row.dataset.status)) {
          row.dataset.status = "stopped"
          row.querySelector("small").textContent = "stopped"
        }
      }
      mark()
      progress.textContent = ""
      stop.hidden = true
      find(".foot").hidden = false
    }
  }
  stop.onclick = () => controller?.abort()
  find("#another-run").onclick = () => { reset(); if (reviewing) refreshReview(); (mode === "sample" ? find("#sample-case") : input).focus() }
  find("#save-run").onclick = () => download(JSON.stringify({
    flow: flow.name, mode, status: status.textContent, events, receipt
  }, null, 2), "run.json", "application/json")
  find('[aria-label="Close run"]').onclick = () => dialog.close()
  dialog.onclose = () => {
    clearInterval(providerTimer)
    prompts.disconnect()
    observer.disconnect()
    controller?.abort()
    reset()
    dialog.replaceChildren()
    if (!live) context.refreshCanvas?.()
  }
  if (live) {
    // Warm the local engine as soon as Play opens. No input leaves the tab.
    void import("./smithers-runtime.mjs").then(() => {
      setup.dataset.runtime = "ready"
    }, () => { setup.dataset.runtime = "unavailable" })
  }
  const { prefill, preview } = context
  if (prefill) {
    input.value = prefill.input ?? ""
    for (const [key, value] of Object.entries(prefill.inputs ?? {})) {
      const field = setup.querySelector(`[data-run-input="${CSS.escape(key)}"]`)
      if (field) field.value = value
    }
    if (setup.querySelector(`[data-run-mode="${CSS.escape(prefill.mode ?? "")}"]`)) switchMode(prefill.mode)
    const example = mode === "sample" ? reviewExamples.findIndex(item => item.diff === prefill.input) : -1
    if (example >= 0) { find("#sample-case").value = example; find("#sample-case").onchange() }
  }
  if (preview) setup.insertAdjacentHTML("afterbegin", `<div class="rerun-preview">${preview.map(([name, value]) =>
    `<div class="fact"><span>${esc(name)}</span><b>${esc(value)}</b></div>`).join("")}</div>`)
  // Debug keeps the canvas and its timeline usable beside the run.
  if (context.docked) dialog.show()
  else dialog.showModal()
  find("[data-run-input]")?.focus()
}
