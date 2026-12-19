import { runLive } from "./live-play.mjs"

// One read/write transaction per change. Two tabs can display the same pending
// proposal, but only one may settle it. No credentials or workspace IDs persist.
function reviewState(change) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("smithers.examples.reviews", 1)
    open.onupgradeneeded = () => open.result.createObjectStore("reviews")
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction("reviews", change ? "readwrite" : "readonly")
      const store = tx.objectStore("reviews")
      const read = store.get("human-approval")
      let state, error
      read.onsuccess = () => {
        state = read.result ?? {}
        if (!change) return
        try {
          state = change(state)
          store.put(state, "human-approval")
        } catch (cause) {
          error = cause
          tx.abort()
        }
      }
      tx.oncomplete = () => resolve(state)
      tx.onabort = () => reject(error ?? tx.error)
      db.close()
    }
  })
}

export async function setupReview(setup, start, input, status) {
  start.disabled = true
  const summary = document.createElement("div")
  summary.className = "review-summary"
  setup.querySelector(".modes").before(summary)
  try {
    const { pending, note, last } = await reviewState()
    if (pending) {
      input.value = pending.text
      input.readOnly = true
      start.textContent = "Resume review"
    } else {
      input.readOnly = false
      start.textContent = "Review note"
    }
    const line = text => {
      const p = document.createElement("p")
      p.textContent = text
      summary.append(p)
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
            await reviewState(current => {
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
    status.textContent = "Enable browser storage to review a note."
  }
}

const stale = () => new Error("The review changed in another tab. Reopen Play.")

function askReviewer(row, pending, note, host, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const panel = document.createElement("div")
    panel.className = "question review-note"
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
      button.onclick = () => {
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

export async function reviewNote({ definition, text, mode, dialog, signal, status, steps, emit, rows }) {
  const [prepare, approval, save] = steps
  const { runCatalog } = await import("./smithers-runtime.mjs")
  const previous = await reviewState()
  let { pending, note } = previous
  if (!pending) {
    const parked = await runCatalog(definition.id, JSON.stringify({ text }), signal)
    const result = JSON.parse(parked.result)
    if (result.status !== "pending") throw new Error("The review did not pause.")
    pending = { executionId: parked.executionId, digest: result.digest, text }
    await reviewState(current => {
      signal.throwIfAborted()
      if (current.pending || current.last?.executionId !== previous.last?.executionId) throw stale()
      return { ...current, pending }
    })
  }
  if (pending.text !== text) throw stale()
  const { executionId, digest } = pending
  emit({ step: prepare, status: "done", text: "Review · " + executionId })
  emit({ step: approval, status: "waiting", text: "" })
  status.textContent = "Waiting for your decision"
  const answer = await askReviewer(rows.get(approval), pending, note, mode, signal)
  status.textContent = "Recording decision…"
  const decision = { ...answer, executionId, digest }
  const receipt = await runLive(definition, JSON.stringify({ text, decision }), mode, dialog, signal)
  const outcome = JSON.parse(receipt.result)
  if (receipt.executionId !== executionId || outcome.digest !== digest || outcome.comment !== answer.comment ||
    outcome.status !== (answer.approved ? "approved" : "denied")) throw new Error("Review receipt mismatch.")
  const last = { ...outcome, executionId }
  await reviewState(current => {
    signal.throwIfAborted()
    if (current.pending?.executionId !== executionId || current.pending.digest !== digest || current.pending.text !== text) {
      throw stale()
    }
    return { last, note: answer.approved ? { text, executionId } : current.note }
  })
  emit({ step: approval, status: "done", text: outcome.status + (answer.comment ? " · " + answer.comment : "") })
  const result = answer.approved ? "Approved · saved in this browser\n" + text : "Denied · saved note unchanged"
  emit({ step: save, status: "done", text: result })
  return { ...receipt, result, decision: last }
}
