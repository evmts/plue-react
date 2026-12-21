import { pendingState } from "./pending-state.mjs"
import { runLive } from "./live-play.mjs"

const id = "durable-timer"
const stale = () => new Error("Timer changed in another tab. Reopen Play to refresh.")
const utc = time => new Date(time).toISOString()
const withTimer = change => navigator.locks.request("smithers.examples.timer", { ifAvailable: true }, lock => {
  if (!lock) throw new Error("Timer running in another tab.")
  return change()
})

export async function setupTimer(setup, start, input, status) {
  start.disabled = true
  const summary = document.createElement("div")
  summary.className = "review-summary"
  setup.querySelector(".modes").before(summary)
  try {
    const { pending, last } = await pendingState(id)
    const show = timer => {
      input.readOnly = Boolean(timer)
      start.dataset.timer = timer?.executionId ?? ""
      start.dataset.previous = last ?? ""
      start.textContent = timer ? "Resume timer" : "Start timer"
      summary.textContent = timer ? "Due " + utc(timer.until) + " · " + timer.executionId :
        "1–86,400 seconds locally. Cloud can run the final 15 seconds. Closing or stopping keeps the timer here for manual resume."
      if (!timer) return
      input.value = JSON.stringify({ seconds: timer.seconds, message: timer.message })
      const discard = document.createElement("button")
      discard.className = "btn"
      discard.type = "button"
      discard.textContent = "Discard timer"
      discard.onclick = async () => {
        try {
          await withTimer(() => pendingState(id, current => {
            if (current.pending?.executionId !== timer.executionId) throw stale()
            return { last: timer.executionId }
          }))
          show(null)
          start.dataset.previous = timer.executionId
          status.textContent = "Timer discarded."
        } catch (error) { status.textContent = error.message }
      }
      summary.append(document.createElement("br"), discard)
    }
    show(pending)
    start.disabled = false
  } catch {
    status.textContent = "Enable browser storage to resume timers."
  }
}

export function runTimer({ definition, services, text, mode, dialog, signal, status, start, steps, emit }) {
  return withTimer(async () => {
    const { seconds, message } = JSON.parse(text)
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400 ||
        typeof message !== "string" || !message.trim() || message.length > 180) {
      throw new Error("Choose 1–86,400 whole seconds and a message of up to 180 characters.")
    }
    const { pending } = await pendingState(id, current => {
      signal.throwIfAborted()
      if ((current.pending?.executionId ?? "") !== start.dataset.timer ||
          (current.last ?? "") !== start.dataset.previous) throw stale()
      const timer = current.pending ?? { executionId: crypto.randomUUID(), seconds, message,
        until: Date.now() + seconds * 1000 }
      if (mode === "cloud" && timer.until - Date.now() > 15000) {
        throw new Error("The Cloud command is time-limited. Start locally or resume within 15 seconds of the deadline.")
      }
      return { ...current, pending: timer }
    })
    const { executionId, until } = pending
    emit({ step: steps[0], status: "done", text: executionId + " · due " + utc(until) })
    emit({ step: steps[1], status: "running", text: "Due " + utc(until) })
    status.textContent = "Waiting until " + utc(until)
    const receipt = await runLive(definition, JSON.stringify({ executionId, until, message: pending.message }),
      mode, dialog, signal, services)
    if (receipt.executionId !== executionId || receipt.timer?.until !== until ||
        !Number.isSafeInteger(receipt.timer.firedAt) || receipt.timer.firedAt < until ||
        receipt.result !== pending.message) throw new Error("Invalid wake receipt.")
    await pendingState(id, current => {
      signal.throwIfAborted()
      if (current.pending?.executionId !== executionId) throw stale()
      return { last: executionId }
    })
    emit({ step: steps[1], status: "done", text: "Woke at " + utc(receipt.timer.firedAt) })
    emit({ step: steps[2], status: "done", text: receipt.result })
    return receipt
  })
}
