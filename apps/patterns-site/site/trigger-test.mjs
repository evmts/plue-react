import { caption, problem } from "./flow.mjs"
import { icon } from "./icons.mjs"
import { assignments, selection, openSetup } from "./setup.mjs"
import { preflight } from "./providers.mjs"
import { createPublication, exampleEvent } from "./trigger-policy.mjs"

// The receipt belongs to the host that issued it, even after switching drafts.
// Never store test events or activation authority in a draft or share link.
const publication = createPublication()
let active, retry, pending = false

function sameTarget(a, b) {
  return a.service === b.service && JSON.stringify(a.pick) === JSON.stringify(b.pick)
}

export function triggerTarget(flow, source = {}) {
  if (flow.trigger.kind === "manual") return { issue: "Start manual workflows with Play." }
  const { registry, host, triggers } = source
  if (!registry?.account || typeof triggers?.publish !== "function" || typeof triggers.disable !== "function") {
    return { issue: "No host connected. Export the trigger to register it on your host." }
  }
  const pick = selection(flow, assignments(flow, registry.account))
  const check = preflight(flow, pick, registry, host)
  if (!check.ready) return { issue: "Complete Setup before enabling this trigger." }
  if (!check.github.webhooks.ready) return { issue: "Check the repository and webhook in Setup." }
  const repository = check.github.webhooks.required ? pick.github.repository : undefined
  return { service: triggers, pick: structuredClone(pick), label: [registry.account, repository].filter(Boolean).join(" · ") }
}

export function openTriggerTest(current) {
  const flow = current()
  const snapshot = JSON.stringify(flow)
  const dialog = document.createElement("dialog")
  dialog.className = "connect"
  dialog.setAttribute("aria-label", "Test trigger")
  dialog.innerHTML = `
    <div class="heading"><h2>Test trigger</h2><button aria-label="Close">${icon("close")}</button></div>
    <div class="config">
      <strong class="muted"></strong>
      <label>Test event (JSON)<textarea rows="7" maxlength="32000" spellcheck="false"></textarea></label>
      <p class="muted">This checks the event locally. It won’t run the workflow or send the event to a host.</p>
      <button class="btn primary" data-check>Test trigger</button>
      <p role="status"></p>
      <p class="muted" data-host></p>
      <button class="btn" data-setup>Setup</button>
      <button class="btn" data-enable>Enable trigger</button>
      <button class="btn danger" data-disable>Disable trigger</button>
    </div>`
  const find = selector => dialog.querySelector(selector)
  const event = find("textarea"), result = find("[role=status]")
  const enable = find("[data-enable]"), disable = find("[data-disable]")
  const setup = find("[data-setup]")
  const summary = flow.name + " · " + caption(flow.trigger)
  find("strong").textContent = summary
  find("button").onclick = () => dialog.close()
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  let matched = false, target
  const stale = () => flow !== current() || JSON.stringify(flow) !== snapshot
  function refresh() {
    const source = window.__smithersProviders
    target = triggerTarget(flow, source)
    const manual = flow.trigger.kind === "manual"
    setup.hidden = manual || !source?.registry?.account || !!active
    enable.hidden = manual || !!active
    const blocked = retry && (retry.snapshot !== snapshot || !sameTarget(retry.target, target))
    enable.disabled = pending || !matched || !!target.issue || stale() || !!blocked
    find("[data-check]").disabled = pending
    setup.disabled = pending
    disable.hidden = !active
    disable.disabled = pending || !active || source?.triggers !== active.service || source?.registry?.account !== active.account
    const host = find("[data-host]")
    const status = publication.status(flow)
    if (blocked) {
      host.textContent = "Previous activation unconfirmed on " + retry.target.label + ". Check that host before retrying the original workflow."
    } else if (active && status === "pending" && !pending) {
      host.textContent = "Disable unconfirmed on " + active.label + ". Check the host or retry."
    } else if (active) {
      host.textContent = (status === "changed" ? "Earlier draft enabled on " : "Enabled on ") +
        active.label + " · " + active.summary + ". Draft edits stay local." +
        (disable.disabled && !pending ? " Reconnect that account to disable." : "")
    } else {
      host.textContent = target.issue ?? "Matching events will start this workflow on " + target.label + "."
    }
  }
  event.oninput = () => {
    matched = false
    result.textContent = ""
    refresh()
  }
  find("[data-check]").onclick = () => {
    matched = false
    let input
    try { input = JSON.parse(event.value) }
    catch {
      result.textContent = "Enter valid JSON."
      refresh()
      return
    }
    try {
      if (stale()) result.textContent = "This workflow changed. Reopen Test trigger."
      else if (problem(flow)) result.textContent = problem(flow)
      else {
        matched = publication.test(flow, input)
        result.textContent = matched ? "Event matched." : "Event didn’t match."
      }
    } catch { result.textContent = "Check the event fields and trigger settings." }
    refresh()
  }
  setup.onclick = () => openSetup(flow, refresh)
  async function submit(turnOn) {
    if (pending) return
    const previous = target
    refresh()
    if (turnOn && (enable.hidden || enable.disabled || !sameTarget(previous, target))) {
      result.textContent = "Settings changed. Review the target and test again."
      matched = false
      refresh()
      return
    }
    if (!turnOn && disable.disabled) return
    pending = true
    const destination = target
    refresh()
    result.textContent = turnOn ? "Enabling…" : "Disabling…"
    try {
      if (turnOn) {
        matched = false
        const { service, pick, label } = destination
        await publication.publish(flow, {
          publish: request => service.publish({ ...request, selection: pick })
        })
        retry = undefined
        active = { service, label, summary, account: pick.account }
      } else {
        await publication.disable(active.service)
        active = undefined
      }
      result.textContent = turnOn ? "Trigger enabled." : "Trigger disabled."
    } catch (error) {
      if (turnOn && error.code === "unknown") retry = { target: destination, snapshot }
      result.textContent = "Host could not confirm the change. Check the trigger on your host."
    } finally {
      pending = false
      refresh()
    }
  }
  enable.onclick = () => submit(true)
  disable.onclick = () => submit(false)
  try { event.value = JSON.stringify(exampleEvent(flow.trigger), null, 2) }
  catch { result.textContent = "Check the trigger settings." }
  refresh()
  dialog.showModal()
}
