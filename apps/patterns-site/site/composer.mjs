import { caption, lanes, types } from "./flow.mjs"
import { describe, generate } from "./generate.mjs"
import { esc, icon } from "./icons.mjs"
import { modelNotice } from "./playback.mjs"

const examples = [
  "Every Friday at 9am, review open issues and summarize commits in parallel, then ask for approval, then write a team digest.",
  "On a pull request to main, review the changes, then if tests are missing, request changes, otherwise write a summary.",
  "Edit the proposal until it meets the brief, up to 3 times, then return a concise version."
]

function outline(list) {
  return list.map(step => `<div class="outline ${types[step.kind].color}">
    <span class="glyph">${icon(step.kind, 17)}</span>
    <div><b>${esc(step.name)}</b> <small>${esc(caption(step))}</small>
      <p>${esc(step.text)}</p>
      ${step.lists.map((children, i) => `<strong>${esc(lanes(step)[i])}</strong>${outline(children)}`).join("")}
    </div>
  </div>`).join("")
}

export function compose(cards, load) {
  const dialog = document.querySelector("#composer")
  const find = selector => dialog.querySelector(selector)
  dialog.innerHTML = `<div class="heading"><h2>Describe a flow</h2><button title="Close" aria-label="Close">${icon("close")}</button></div>
    <p class="muted">Start with a trigger, then describe each step. Use “then” or a new line to separate tasks.</p>
    <textarea id="description" aria-label="Workflow description" rows="4" maxlength="2000" autofocus placeholder="${esc(examples[0])}"></textarea>
    <div class="examples">${["Weekly digest", "Pull request", "Revision loop"].map((name, i) => `<button data-example="${i}">${name}</button>`).join("")}</div>
    <label class="check"><input type="checkbox" id="use-model"> Use local AI to plan the steps</label>
    <div class="model-info" hidden>${modelNotice()}</div>
    <div id="proposal"></div>
    <p id="generate-status" role="status"></p>
    <div class="foot">
      <button id="generate" class="btn primary">${icon("spark")}Generate draft</button>
      <button id="use-draft" class="btn primary" hidden>${icon("check")}Use this flow</button>
    </div>`
  const prompt = find("#description"), create = find("#generate"), use = find("#use-draft")
  const proposal = find("#proposal"), status = find("#generate-status"), ai = find("#use-model")
  let draft, pending
  const reset = () => {
    draft = undefined
    use.hidden = true
    create.classList.add("primary")
    proposal.replaceChildren()
    status.textContent = ""
    find(".model-info").hidden = !ai.checked
  }
  const busy = value => {
    if (!dialog.contains(create)) return
    for (const field of dialog.querySelectorAll("input, textarea, [data-example]")) {
      if (!field.matches(".cache")) field.disabled = value
    }
    if (!value && ai.checked) find(".model-info").innerHTML = modelNotice()
    create.innerHTML = value ? "Stop" : icon("spark") + "Generate draft"
  }
  prompt.oninput = ai.onchange = reset
  find(".heading button").onclick = () => dialog.close()
  for (const example of dialog.querySelectorAll("[data-example]")) {
    example.onclick = () => {
      prompt.value = examples[example.dataset.example]
      reset()
      prompt.focus()
    }
  }
  create.onclick = async () => {
    if (pending) return pending.abort()
    reset()
    pending = new AbortController()
    const { signal } = pending
    const progress = value => { if (!signal.aborted) status.textContent = value }
    try {
      const text = prompt.value.trim()
      if (!text) throw new Error("Describe your flow or pick an example above.")
      if (ai.checked) {
        busy(true)
        const { execute } = await import("./smithers-runtime.mjs")
        draft = await generate(text, { execute, signal, cache: find(".cache").checked, progress })
      } else draft = describe(text, cards)
      signal.throwIfAborted()
      proposal.innerHTML = outline([draft.trigger, ...draft.steps])
      status.textContent = "Review these steps before replacing your current draft. You can undo the change."
      use.hidden = false
      create.classList.remove("primary")
    } catch (error) {
      status.textContent = signal.aborted ? "Stopped" : String(error?.message ?? error)
    } finally {
      busy(false)
      pending = undefined
    }
  }
  use.onclick = () => {
    if (!draft) return
    dialog.close()
    load(draft)
  }
  dialog.onclose = () => {
    pending?.abort()
    dialog.replaceChildren()
  }
  dialog.showModal()
}
