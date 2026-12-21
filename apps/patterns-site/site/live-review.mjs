import { pendingState } from "./pending-state.mjs"
import { notifySignal, runSignal } from "./signal-inbox.mjs"
import { triageForm } from "./triage.mjs"
import { runLive } from "./live-play.mjs"

export async function setupReview(setup, start, input, status, id) {
  const task = id === "human-task"
  const waiting = id === "wait-for-signal"
  const label = pending => waiting ? pending ? "Resume wait" : "Start wait"
    : task ? pending ? "Resume task" : "Start task"
    : pending ? "Resume review" : "Review note"
  start.disabled = true
  const summary = document.createElement("div")
  summary.className = "review-summary"
  setup.querySelector(".modes").before(summary)
  try {
    const { pending, note, last } = await pendingState(id)
    if (pending) input.value = pending.text
    input.readOnly = Boolean(pending)
    start.textContent = label(pending)
    const line = text => {
      const p = document.createElement("p")
      p.textContent = text
      summary.append(p)
    }
    if (task || waiting) {
      if (waiting) {
        if (!pending) line("Use a topic like build.ready. This browser keeps one wait until it finishes or you discard it.")
        else line((pending.event ? "Signal received · " : "Listening · ") + pending.executionId)
      } else line(pending ? "Task pending on this device. Resume to complete the form."
        : "The issue stays in this browser until the form is completed or discarded.")
      if (pending) {
        const discard = document.createElement("button")
        discard.type = "button"
        discard.className = "btn"
        discard.textContent = waiting ? "Discard wait" : "Discard task"
        discard.onclick = async () => {
          try {
            await pendingState(id, current => {
              if (current.pending?.executionId !== pending.executionId) throw stale()
              return {}
            })
            input.readOnly = false
            if (waiting) notifySignal(pending.executionId)
            start.textContent = label(false)
            summary.replaceChildren()
            status.textContent = waiting ? "Wait discarded." : "Task discarded."
          } catch (error) { status.textContent = error.message }
        }
        summary.append(discard)
      }
      start.disabled = false
      return
    }
    if (last) line("Last decision · " + last.status + (last.comment ? " · " + last.comment : ""))
    if (note) line("Saved note · " + note.text)
    if (pending) line("Review pending on this device. Resume to approve or deny.")
    else {
      if (note || last) {
        const clear = document.createElement("button")
        clear.type = "button"
        clear.className = "btn"
        clear.textContent = "Delete local record"
        clear.onclick = async () => {
          try {
            await pendingState(id, current => {
              if (current.pending || current.last?.executionId !== last?.executionId) throw stale()
              return {}
            })
            summary.replaceChildren()
            status.textContent = "Local record deleted."
          } catch (error) { status.textContent = error.message }
        }
        summary.append(clear)
      }
      line("Review saves the proposal on this device. Only approval replaces the saved note.")
    }
    start.disabled = false
  } catch {
    status.textContent = "Enable browser storage to resume this flow."
  }
}

const stale = () => new Error("The review changed in another tab. Reopen Play.")

function askReviewer(row, pending, note, host, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const panel = document.createElement("div")
    panel.className = "question review-note"
    panel.dataset.review = ""
    panel.innerHTML = `<strong></strong><p dir="auto"></p><p class="muted"></p>
      <label>Comment (optional)<textarea maxlength="128" rows="2"></textarea></label>
      <div><button class="btn" type="button">Deny</button><button class="btn primary" type="button" value="approve">Approve and save</button></div>`
    panel.querySelector("strong").textContent = note ? "Replace the saved note?" : "Save this note in this browser?"
    panel.querySelector("p").textContent = pending.text
    panel.querySelector(".muted").textContent = (note ? "Current note · " + note.text + "\n" : "") +
      "Deny keeps the current state. Reopen Play to delete the local record." +
      (host === "cloud" ? " Either answer sends the proposal, decision and comment to Smithers Cloud." : "")
    const cancel = () => { panel.remove(); reject(signal.reason) }
    signal.addEventListener("abort", cancel, { once: true })
    for (const button of panel.querySelectorAll("button")) {
      button.onclick = event => {
        if (!event.isTrusted || !panel.isConnected || signal.aborted) return
        const approved = button.value === "approve"
        const comment = panel.querySelector("textarea").value
        signal.removeEventListener("abort", cancel)
        panel.remove()
        resolve({ approved, comment })
      }
    }
    row.append(panel)
    row.open = true
    panel.scrollIntoView({ block: "nearest" })
  })
}

export async function runReview({ definition, services, text, mode, dialog, signal, status, steps, emit, rows }) {
  const [prepare, approval, save] = steps
  const id = definition.id
  const engine = await import("./smithers-runtime.mjs")
  const waiting = id === "wait-for-signal"
  if (waiting && !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(text)) {
    throw new Error("Start with a letter. Use letters, digits, dots, hyphens or underscores.")
  }
  const previous = await pendingState(id)
  let { pending, note } = previous
  if (!pending) {
    const parked = await engine.runCatalog(id, JSON.stringify({ text }), signal)
    const result = JSON.parse(parked.result)
    if (result.status !== "pending") throw new Error("The review did not pause.")
    pending = { executionId: parked.executionId, digest: result.digest, text }
    await pendingState(id, current => {
      signal.throwIfAborted()
      if (current.pending || current.last?.executionId !== previous.last?.executionId) throw stale()
      return { ...current, pending }
    })
  }
  if (pending.text !== text) throw stale()
  const { executionId, digest } = pending
  const settle = commit => pendingState(id, current => {
    signal.throwIfAborted()
    if (current.pending?.executionId !== executionId || current.pending.digest !== digest || current.pending.text !== text) {
      throw stale()
    }
    return commit(current)
  })
  const task = id === "human-task"
  emit({ step: prepare, status: "done", text: (waiting ? "Wait · " : task ? "Task · " : "Review · ") + executionId })
  emit({ step: approval, status: "waiting", text: "" })
  if (waiting) {
    const receipt = await runSignal({ pending, row: rows.get(approval), status, definition, mode, dialog, signal, settle })
    emit({ step: approval, status: "done", text: "Received · " + text })
    emit({ step: save, status: "done", text: receipt.result })
    return receipt
  }
  if (task) {
    status.textContent = "Waiting for triage"
    const answer = await triageForm(rows.get(approval), text, mode, engine, signal)
    status.textContent = "Validating triage…"
    const submission = { executionId, digest, answer }
    const receipt = await runLive(definition, JSON.stringify({ text, submission }), mode, dialog, signal, services)
    const { issue, ...fields } = JSON.parse(receipt.result)
    engine.validateTriage(fields)
    if (receipt.executionId !== executionId || issue !== text || Object.keys(answer).some(key => fields[key] !== answer[key])) {
      throw new Error("Task receipt mismatch.")
    }
    await settle(() => ({}))
    emit({ step: approval, status: "done", decision: "Validated", text: "Validated · " + answer.owner })
    emit({ step: save, status: "done", text: receipt.result })
    return receipt
  }
  status.textContent = "Waiting for your decision"
  const answer = await askReviewer(rows.get(approval), pending, note, mode, signal)
  status.textContent = "Recording decision…"
  const decision = { ...answer, executionId, digest }
  const receipt = await runLive(definition, JSON.stringify({ text, decision }), mode, dialog, signal, services)
  const outcome = JSON.parse(receipt.result)
  if (receipt.executionId !== executionId || outcome.digest !== digest || outcome.comment !== answer.comment ||
    outcome.status !== (answer.approved ? "approved" : "denied")) throw new Error("Review receipt mismatch.")
  const last = { ...outcome, executionId }
  await settle(current => ({ last, note: answer.approved ? { text, executionId } : current.note }))
  emit({ step: approval, status: "done", decision: answer.approved ? "Approved" : "Denied", text: outcome.status + (answer.comment ? " · " + answer.comment : "") })
  const result = answer.approved ? "Approved · saved in this browser\n" + text : "Denied · saved note unchanged"
  emit({ step: save, status: "done", text: result })
  return { ...receipt, result, decision: last }
}
