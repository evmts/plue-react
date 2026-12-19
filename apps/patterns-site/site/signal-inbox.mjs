import { pendingState } from "./pending-state.mjs"
import { runLive } from "./live-play.mjs"

const id = "wait-for-signal"
const channel = "smithers.examples.signals.v1"
const unmatched = () => new Error("No open wait for that topic and execution ID.")

// This is a same-origin browser inbox. Notifications only prompt a fresh
// IndexedDB read. A channel message alone can never settle a wait.
export async function deliverSignal({ executionId, topic, message }) {
  if (typeof message !== "string" || !message.trim() || message.length > 480) {
    throw new Error("Enter a message of 1–480 characters.")
  }
  await pendingState(id, ({ pending }) => {
    if (!pending || pending.executionId !== executionId || pending.text !== topic) throw unmatched()
    if (pending.event) throw new Error("A signal has already arrived.")
    return { pending: { ...pending, event: { topic, message } } }
  })
  notifySignal(executionId)
}

export function notifySignal(executionId) {
  const sender = new BroadcastChannel(channel)
  sender.postMessage(executionId)
  sender.close()
}

function receive(row, pending, host, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const listener = new BroadcastChannel(channel)
    const panel = document.createElement("form")
    panel.className = "question triage"
    panel.innerHTML = `<p></p><p class="muted"></p>
      <label>Signal topic<input name="topic" maxlength="64" required></label>
      <label>Message<textarea name="message" maxlength="480" required></textarea></label>
      <p role="alert"></p><button class="btn primary">Send signal</button>`
    panel.querySelector("p").textContent = "Waiting for " + pending.text + "\n" + pending.executionId
    panel.querySelector(".muted").textContent = "Send here or from another tab on this site." +
      (host === "cloud" ? " The matching message goes to Smithers Cloud." : "")
    panel.elements.topic.value = pending.text
    const finish = (callback, value) => {
      signal.removeEventListener("abort", cancel)
      listener.close()
      panel.remove()
      callback(value)
    }
    const cancel = () => finish(reject, signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    const read = async () => {
      try {
        const current = (await pendingState(id)).pending
        if (current?.executionId !== pending.executionId) throw unmatched()
        if (current.event) finish(resolve, current.event)
      } catch (error) { finish(reject, error) }
    }
    listener.onmessage = e => { if (e.data === pending.executionId) void read() }
    panel.onsubmit = async event => {
      event.preventDefault()
      const { topic, message } = panel.elements
      try {
        await deliverSignal({ executionId: pending.executionId, topic: topic.value, message: message.value })
      } catch (error) { panel.querySelector("[role=alert]").textContent = error.message }
    }
    row.append(panel)
    row.open = true
    panel.scrollIntoView({ block: "nearest" })
    // Subscribe before reading so a delivery racing this open cannot be lost.
    void read()
  })
}

export async function runSignal({ pending, row, status, definition, mode, dialog, signal, settle }) {
  status.textContent = "Waiting for signal"
  const { executionId, digest, text } = pending
  const event = await receive(row, pending, mode, signal)
  status.textContent = "Resuming…"
  // A closed tab releases its lock. The event remains stored until a host
  // returns the matching receipt, so another tab can retry after a failure.
  return navigator.locks.request(channel + "." + executionId, { signal }, async () => {
    const current = (await pendingState(id)).pending
    if (current?.executionId !== executionId || current.event?.message !== event.message) throw unmatched()
    const delivery = { executionId, digest, ...event }
    const receipt = await runLive(definition, JSON.stringify({ text, delivery }), mode, dialog, signal)
    const value = JSON.parse(receipt.result)
    if (receipt.executionId !== executionId || value.topic !== text || value.message !== event.message) {
      throw new Error("Signal receipt mismatch.")
    }
    await settle(() => ({}))
    return receipt
  })
}
