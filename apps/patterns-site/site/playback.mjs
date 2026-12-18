import { caption, problem, walk } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { cached } from "./local-model.mjs"
import { play } from "./run.mjs"

const cacheOption = () => `<label class="check"><input type="checkbox" class="cache" ${cached === undefined ? "" : "disabled"} ${cached ? "checked" : ""}> ${cached === undefined ? "Keep model on this device for future visits" : cached ? "Model cached on this device" : "Model in memory for this tab"}</label>`

export const modelNotice = () => `<p class="muted">Model steps run on this device with Qwen 2.5 (0.5B). The first use downloads 492 MB from Hugging Face and a verified runtime from jsDelivr. Input stays in this tab. Check results before using them.</p>
  ${cacheOption()}`

function question(parent, { message, choices, signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const el = document.createElement("div")
    el.className = "question"
    el.innerHTML = `<p>${esc(message)}</p>${choices ? "" :
      '<textarea rows="3" maxlength="12000" aria-label="Tool result" placeholder="Paste the authorized tool result…" required></textarea>'}<div></div>`
    const field = el.querySelector("textarea")
    const stop = () => {
      el.remove()
      reject(signal.reason)
    }
    signal.addEventListener("abort", stop, { once: true })
    for (const [i, label] of (choices ?? ["Continue"]).entries()) {
      const button = document.createElement("button")
      button.className = "btn" + (i ? "" : " primary")
      button.textContent = label
      button.onclick = () => {
        if (field && !field.value.trim()) return field.focus()
        signal.removeEventListener("abort", stop)
        el.remove()
        resolve(field ? field.value : i)
      }
      el.lastElementChild.append(button)
    }
    parent.append(el)
    el.scrollIntoView({ block: "nearest" })
    parent.open = true
  })
}

export function openRun(flow, notify, download) {
  const error = problem(flow)
  if (error) return notify(error)
  const dialog = document.querySelector("#playback")
  const find = selector => dialog.querySelector(selector)
  const nodes = [flow.trigger, ...walk(flow.steps)]
  const modelSteps = nodes.some(s => ["agent", "output", "parallel", "branch", "repeat"].includes(s.kind))
  const conditions = nodes.some(s => ["branch", "repeat"].includes(s.kind))
  const t = flow.trigger
  dialog.innerHTML = `<div class="heading"><h2>Run flow</h2>
    <button aria-label="Close run" title="Close run">${icon("close")}</button></div>
    <div id="run-setup">
      <p class="muted">${esc(flow.name)} · ${esc(caption(t))}</p>
      <label for="run-input">Trigger input</label>
      <textarea id="run-input" maxlength="12000" rows="5" autofocus placeholder="${esc(t.kind === "pull" ? "Paste a pull request and diff…" : t.kind === "push" ? "Paste pushed commits…" : t.text)}"></textarea>
      <p class="muted">This runs once with your input. Tool blocks pause for results you supply. No external actions run.</p>
      ${conditions ? '<label class="check"><input type="checkbox" id="manual-paths"> Choose paths and loop decisions myself</label>' : ""}
      ${modelSteps ? modelNotice() : ""}
    </div>
    <div class="run-controls">
      <strong role="status" id="run-status"></strong>
      <button id="start-run" class="btn primary">${icon("play")}Start run</button>
      <button id="stop-run" class="btn" hidden>Stop</button>
    </div>
    <div id="trace"></div>
    <div class="foot" hidden><button class="btn" id="save-run">${icon("download")}Save run</button>
      <button class="btn" id="another-run">Run again</button></div>`
  const trace = find("#trace"), status = find("#run-status"), setup = find("#run-setup")
  const start = find("#start-run"), stop = find("#stop-run"), input = find("#run-input")
  const rows = new Map(), events = []
  let controller
  function mark() {
    for (const [step, el] of rows) {
      const node = document.querySelector('[data-node="' + nodes.indexOf(step) + '"]')
      if (node) node.dataset.status = el.dataset.status
    }
  }
  const observer = new MutationObserver(mark)
  observer.observe(document.querySelector("#world"), { childList: true })
  function emit({ step, status: phase, text }) {
    if (controller.signal.aborted || !dialog.open) return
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
    body.textContent = phase === "waiting" || phase === "decision" ? "" : text
    if (phase === "done" || phase === "decision" || phase === "failed") {
      events.push({ index, name: step.name, status: phase, text })
    }
    mark()
    if (phase === "done" && step !== nodes.at(-1)) el.open = false
  }
  function reset() {
    document.querySelectorAll(".node[data-status]").forEach(e => e.removeAttribute("data-status"))
    trace.replaceChildren()
    rows.clear()
    events.length = 0
    status.textContent = ""
    start.hidden = setup.hidden = false
    find(".foot").hidden = stop.hidden = true
    const option = find(".cache")?.closest("label")
    if (option && cached !== undefined) option.outerHTML = cacheOption()
  }
  const ask = request => question(rows.get(request.step), request)
  start.onclick = async () => {
    if (!input.value.trim()) {
      status.textContent = "Enter trigger input."
      return input.focus()
    }
    controller = new AbortController()
    const { signal } = controller
    setup.hidden = start.hidden = true
    stop.hidden = false
    status.textContent = "Running…"
    try {
      const { execute } = await import("./smithers-runtime.mjs")
      const result = await play(flow, input.value, { signal, emit, ask, execute,
        manual: !!find("#manual-paths")?.checked, cache: !!find(".cache")?.checked })
      if (signal.aborted) return
      status.textContent = "Completed"
      const final = rows.get(flow.steps.at(-1))
      final.open = true
      final.querySelector("div").textContent = result
      final.scrollIntoView({ block: "nearest" })
    } catch (e) {
      status.textContent = signal.aborted ? "Stopped" : String(e?.message ?? e)
    } finally {
      controller.abort()
      if (!dialog.contains(start)) return
      for (const row of rows.values()) {
        if (!["done", "failed"].includes(row.dataset.status)) {
          row.dataset.status = "stopped"
          row.querySelector("small").textContent = "stopped"
        }
      }
      mark()
      stop.hidden = true
      find(".foot").hidden = false
    }
  }
  stop.onclick = () => controller?.abort()
  find("#another-run").onclick = () => { reset(); input.focus() }
  find("#save-run").onclick = () => download(JSON.stringify({
    flow: flow.name, status: status.textContent, events
  }, null, 2), "run.json", "application/json")
  find(".heading button").onclick = () => dialog.close()
  dialog.onclose = () => {
    observer.disconnect()
    controller?.abort()
    reset()
    dialog.replaceChildren()
  }
  dialog.showModal()
}
