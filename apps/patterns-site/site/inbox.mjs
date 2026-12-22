import { createInbox } from "./inbox-model.mjs"
import { esc, icon } from "./icons.mjs"

export const inbox = createInbox()

export function subscription(step) {
  const button = document.createElement("button")
  button.className = "btn"
  button.dataset.subscription = ""
  button.title = "Receive completed outputs in Inbox for this step in this draft until reload."
  function update() {
    button.textContent = inbox.subscribed(step) ? "Sending to Inbox · Stop" : "Send output to Inbox"
  }
  button.onclick = () => {
    inbox.subscribe(step, !inbox.subscribed(step))
    update()
  }
  update()
  return button
}

const pending = () => [...document.querySelectorAll("#playback[open] #trace [data-review]")]
export function refreshInbox() {
  const button = document.querySelector("#run-inbox")
  const count = pending().length
  if (button) button.textContent = count ? "Inbox · " + count : "Inbox"
}

export function showInbox() {
  if (document.querySelector("#inbox")) return
  const dialog = document.createElement("dialog")
  dialog.id = "inbox"
  dialog.setAttribute("aria-labelledby", "inbox-title")
  dialog.innerHTML = `<div class="heading"><h2 id="inbox-title">Inbox</h2>
    <button aria-label="Close inbox">${icon("close")}</button></div>
    <p class="muted">This tab only · Last 50 decisions and subscribed outputs. Reload clears them.</p>
    <section></section><button class="btn" hidden>Clear history</button>`
  const content = dialog.querySelector("section")
  const clear = dialog.lastElementChild
  const playback = document.querySelector("#playback")
  // Move the original form so the same validator, human gate, comment and
  // abort handler apply. A marker keeps the prompt human-only for MCP.
  const moved = new Map()
  function restore() {
    observer.disconnect()
    for (const [form, marker] of moved) {
      if (form.isConnected) marker.replaceWith(form)
      else marker.remove()
    }
    moved.clear()
    refreshInbox()
  }
  const observer = new MutationObserver(() => {
    if (!playback.open || [...moved.keys()].some(form => !form.isConnected)) {
      dialog.close()
      restore()
    } else if (pending().length) render()
  })
  function render() {
    restore()
    const requests = pending()
    const history = inbox.list()
    clear.hidden = !history.length
    content.innerHTML = requests.length ? "<h3>Approvals · Blocked</h3>" : ""
    for (const form of requests) {
      const row = form.closest("details")
      const marker = document.createElement("div")
      marker.className = "question"
      marker.textContent = "Waiting in Inbox"
      form.replaceWith(marker)
      moved.set(form, marker)
      const article = document.createElement("article")
      article.innerHTML = `<small>${esc(playback.dataset.workflow)} · ${esc(playback.dataset.mode)}</small>
        <h4>${esc(row.querySelector("summary b").textContent)}</h4>`
      article.append(form)
      content.append(article)
    }
    for (const [title, entries] of [
      ["Resolved", history.filter(item => item.decision)],
      ["Artifacts", history.filter(item => !item.decision)]
    ]) {
      if (!entries.length) continue
      content.insertAdjacentHTML("beforeend", `<h3>${title}</h3>` + entries.map(item =>
        `<details><summary>${esc(item.name)} · ${esc(item.decision || "Output")}
          <small>${esc(item.workflow)} · ${esc(item.mode)}</small></summary>
          <pre>${esc(item.output)}</pre></details>`).join(""))
    }
    if (!content.children.length) content.innerHTML = "<h3>Nothing here yet</h3><p>Select Send output to Inbox in Block settings, then run the flow.</p>"
    if (playback.open) {
      observer.observe(playback, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] })
      observer.observe(content, { childList: true, subtree: true })
    }
  }
  dialog.querySelector("button").onclick = () => dialog.close()
  clear.onclick = () => { inbox.clear(); render() }
  dialog.onclose = () => { restore(); dialog.remove() }
  document.body.append(dialog)
  render()
  dialog.showModal()
}
