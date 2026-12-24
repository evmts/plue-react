// Ephemeral, tab-scoped collaboration: where the agent points, what it changed, what it
// proposes and what the person asks about. None of it enters the workflow or the run trace.
import { agentAsk } from "./agent-ask.mjs"
import { blockIds, changeText, diffFlows, landing, planChanges, plans, summarizeDiff, trace } from "./agent-diff.mjs"
import { agentOverlay } from "./agent-overlay.mjs"
import { instanceCommands } from "./component-ops.mjs"
import { esc } from "./icons.mjs"
import { isSubflowRef } from "./subflows.mjs"
import { indexNodes } from "./workflow-ops.mjs"

const PROPOSABLE = new Set(["rename_workflow", "set_trigger", "add_block", "insert_pattern", "update_block",
  "move_block", "duplicate_block", "delete_block", "manage_lanes", "connect_output", ...instanceCommands])

export function companion(canvas, sync, host) {
  let paused = false, activity = "Connected", online = false
  let target = null, others = [], source = null // block IDs the agent is explaining
  let subject // the block an agent edit named
  let marks = [], marked = "", editing = false, lastChange = null
  let proposal = null, proposals = 0, follow = "off", cardKey = ""

  const ids = blockIds()
  const world = canvas.querySelector("#world")
  const stepOf = id => id === null ? null : indexNodes(host.flow()).find(({ step }) => ids.of(step) === id)?.step ?? null
  const text = () => JSON.stringify(host.flow())
  const overlay = agentOverlay(canvas, world, { ...host, id: ids.of })
  const ask = agentAsk(canvas, {
    ...host, id: ids.of, sync, reveal,
    revise({ id, note }) { proposal = { ...proposal, status: "revision_requested", note, requestId: id } }
  }, () => render())

  const bar = document.createElement("div")
  bar.id = "agent-activity"
  bar.hidden = true
  bar.innerHTML = '<span role="status"></span><button type="button" data-follow></button><button type="button" data-takeover></button>'
  const jump = document.createElement("button")
  jump.type = "button"
  jump.id = "agent-jump"
  jump.className = "btn"
  jump.hidden = true
  const card = document.createElement("section")
  card.id = "agent-card"
  card.hidden = true
  card.setAttribute("aria-label", "Agent requests and proposals")
  card.innerHTML = '<strong role="status"></strong><div></div>'
  canvas.append(bar, jump, card)
  const [label, following, toggle] = bar.children
  const [title, body] = card.children
  const say = (el, value) => { if (el.textContent !== value) el.textContent = value }

  const pending = () => proposal?.status === "pending"
  const focused = () => target ?? marks.find(c => c.type !== "removed")?.id ?? null

  function onScreen(step) {
    const at = overlay.box(step), { scale, tx, ty } = host.camera()
    if (!at) return { visible: true }
    const x = (at.x + at.w / 2) * scale + tx, y = (at.y + Math.min(at.h, 82) / 2) * scale + ty
    const w = canvas.clientWidth, h = canvas.clientHeight
    return { at, scale, side: y < 60 ? "up" : y > h - 40 ? "down" : x < 24 ? "left" : x > w - 24 ? "right" : "", get visible() { return !this.side } }
  }
  function center(step) {
    const { at, scale } = onScreen(step)
    if (at) host.pan(canvas.clientWidth / 2 - (at.x + at.w / 2) * scale, canvas.clientHeight / 2 - (at.y + Math.min(at.h, 82) / 2) * scale)
  }
  function reveal(step) {
    const before = overlay.capture()
    center(step)
    overlay.travel(before)
  }

  function proposed() {
    if (!pending() || proposal.base !== text()) return { changes: [], ghosts: [] }
    const { slots } = host.view(), before = { flow: host.flow(), ids: ids.list(host.flow()) }
    const changes = proposal.plan.diff.changes.map(c => ({ ...c, pending: true, step: stepOf(c.id) }))
    const gaps = new Map(), planned = indexNodes(proposal.plan.flow)
    const glyph = ({ id, kind }) => isSubflowRef(planned[proposal.plan.ids.indexOf(id)].step) ? "box" : kind
    for (const change of changes) {
      if (change.type !== "added" && change.type !== "moved") continue
      const at = landing(before, proposal.plan, change.id)
      const slot = at && slots.find(s => s.list === at.list && s.index === at.index)
      if (slot) gaps.set(slot, [...gaps.get(slot) ?? [], change])
    }
    return { changes, ghosts: [...gaps].map(([{ x, y }, list]) => ({
      x, y, kind: glyph(list[0]), names: list[0].name, more: list.length - 1, numbers: list.map(c => c.number).join(", ")
    })) }
  }

  function draw() {
    canvas.querySelector(".agent-target")?.classList.remove("agent-target")
    const step = stepOf(target)
    if (step) world.querySelector('[data-node="' + host.view().nodes.findIndex(n => n.step === step) + '"]')?.classList.add("agent-target")
    // While the person points, show only what they chose.
    if (ask.active()) return overlay.draw({ target: null, asked: ask.asked() })
    const plan = proposed()
    overlay.draw({
      target: stepOf(focused()), source: stepOf(source), others: [target, ...others].map(stepOf).filter(Boolean),
      changes: plan.changes.length ? plan.changes
        : marks.map(c => c.type === "removed" ? { ...c, gone: true, step: stepOf(c.afterId), slot: slotOf(c.gap) } : { ...c, step: stepOf(c.id) }),
      ghosts: plan.ghosts, asked: ask.asked()
    })
  }
  function slotOf({ parentId, laneIndex, index }) {
    const list = parentId ? stepOf(parentId)?.lists[laneIndex] : host.flow().steps
    return host.view().slots.find(s => s.list === list && s.index === index)
  }

  function proposalCard() {
    const { diff } = proposal.plan, stale = proposal.base !== text()
    const short = s => s.length > 120 ? s.slice(0, 119) + "…" : s
    const rename = diff.renamed ? `<li><span>Rename flow to ${esc(diff.renamed)}</span></li>` : ""
    return {
      key: proposal.id, label: "Agent proposes · " + proposal.summary,
      html: `<ol>${diff.changes.map(c => `<li><button type="button" data-proposal="show" data-i="${c.number - 1}"><b class="${c.type}">${c.number}</b><span>${esc(changeText({ ...c, fields: [] }, plans))}</span></button>${
        c.fields.map(f => `<p><span>${esc(f.label)}</span> <del>${esc(short(f.before) || "empty")}</del> <ins>${esc(short(f.after) || "empty")}</ins></p>`).join("")}</li>`).join("")}${rename}</ol>
        ${stale ? '<p role="alert">The flow changed since this proposal.</p>' : ""}
        <div class="foot"><button type="button" class="btn primary" data-proposal="accept"${stale ? " disabled" : ""}>Accept</button><button type="button" class="btn" data-proposal="revise">Revise</button><button type="button" class="btn" data-proposal="reject">Reject</button></div>`
    }
  }

  function drawCard() {
    const next = ask.active() ? ask.card(online) : pending() ? proposalCard() : ask.card(online)
    card.hidden = !next
    if (!next) { cardKey = ""; body.replaceChildren(); return }
    say(title, next.label)
    const key = next.key + next.html
    if (key === cardKey) return
    const opening = card.dataset.for !== next.key || !cardKey
    card.dataset.for = next.key
    cardKey = key
    if (opening) queueMicrotask(dock)
    const active = body.contains(document.activeElement) ? document.activeElement : null
    const selection = active?.matches("textarea") ? [active.selectionStart, active.selectionEnd] : null
    const again = active && Object.entries(active.dataset).map(([k, v]) => `[data-${k.replace(/[A-Z]/g, c => "-" + c.toLowerCase())}="${v}"]`).join("")
    body.innerHTML = next.html
    if (!active) return
    const back = body.querySelector(again) ?? body.querySelector("button")
    back?.focus({ preventScroll: true })
    if (selection && back?.matches("textarea")) back.setSelectionRange(...selection)
  }

  // Open the card in the corner that hides the least of the flow. It stays there while in use.
  function dock() {
    if (card.hidden) return
    const { scale, tx, ty } = host.camera(), w = card.offsetWidth, h = Math.max(card.offsetHeight, 200)
    const top = canvas.querySelector(".tools").getBoundingClientRect().bottom - canvas.getBoundingClientRect().top + 10
    const blocks = host.view().nodes.map(({ step }) => overlay.box(step)).filter(Boolean)
      .map(b => [b.x * scale + tx, b.y * scale + ty, (b.x + b.w) * scale + tx, (b.y + b.h) * scale + ty])
    const hidden = ([, x, y]) => blocks.reduce((sum, [l, t, r, b]) =>
      sum + Math.max(0, Math.min(r, x + w) - Math.max(l, x)) * Math.max(0, Math.min(b, y + h) - Math.max(t, y)), 0)
    const left = 21, right = canvas.clientWidth - 21 - w, bottom = canvas.clientHeight - 108 - h
    const corners = [["bottom left", left, bottom], ["bottom right", right, bottom], ["top left", left, top], ["top right", right, top]]
    // A phone has one place for sheets.
    card.dataset.corner = innerWidth <= 600 ? "bottom" : corners.reduce((best, c) => hidden(c) < hidden(best) ? c : best)[0]
    card.style.setProperty("--card-top", top + "px")
  }

  function drawBar() {
    say(label, paused ? "You have control" : "Agent · " + activity)
    say(toggle, paused ? "Resume agent" : "Take over")
    following.hidden = paused
    following.setAttribute("aria-pressed", String(follow === "on"))
    say(following, follow === "paused" ? "Follow paused" : "Follow")
    following.title = follow === "on" ? "Stop moving the view with the agent" : "Move the view with the agent"
    const step = online && !paused ? stepOf(focused()) : null
    const { side } = step ? onScreen(step) : {}
    jump.hidden = !side
    if (side) {
      jump.dataset.side = side
      say(jump, "Jump to agent")
    }
  }

  function render() {
    draw()
    drawBar()
    drawCard()
  }

  function clear() {
    target = source = null
    others = []
    marks = []
  }
  function setPaused(value) {
    paused = value
    clear()
    activity = "Connected"
    render()
  }

  // The person's own gestures always win over the agent's motion.
  function interrupt(event) {
    if (!event.isTrusted || event.target.closest?.("#agent-activity, #agent-card, #agent-jump")) return
    if (event.type !== "keydown") overlay.rest()
    if (follow !== "on") return
    follow = "paused"
    drawBar()
  }
  for (const type of ["pointerdown", "wheel"]) canvas.addEventListener(type, interrupt, { capture: true, passive: true })
  canvas.addEventListener("keydown", event => { if (["Enter", " "].includes(event.key)) interrupt(event) }, true)
  document.addEventListener("input", interrupt, true)
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || document.querySelector("dialog[open]")) return
    if (ask.active()) {
      event.preventDefault()
      event.stopPropagation()
      ask.stop()
    } else interrupt(event)
  }, true)

  bar.onclick = jump.onclick = event => {
    event.stopPropagation()
    if (event.target === toggle) {
      setPaused(!paused)
      sync()
    } else if (event.target === following) {
      follow = follow === "on" ? "off" : "on"
      const step = stepOf(focused())
      if (follow === "on" && step && !onScreen(step).visible) reveal(step)
      drawBar()
    } else if (event.target === jump) {
      const step = stepOf(focused())
      if (step) reveal(step)
    }
  }

  function decide(action, i) {
    if (action === "show") {
      const change = proposal.plan.diff.changes[i]
      const step = stepOf(change.id) ?? landingStep(change)
      if (step) reveal(step)
      return
    }
    if (action === "revise") {
      const steps = proposal.plan.diff.changes.map(c => stepOf(c.id) ?? landingStep(c)).filter(Boolean)
      return ask.revise(proposal.id, [...new Set(steps)])
    }
    if (action === "accept") {
      if (!pending() || proposal.base !== text()) return render()
      const { flow, ids: list } = proposal.plan
      const settle = api.edit()
      proposal = { ...proposal, status: "accepted" }
      ids.adopt(flow, list)
      host.apply(flow)
      settle()
    } else {
      proposal = { ...proposal, status: "rejected" }
      activity = "Proposal rejected"
      render()
    }
    const step = stepOf(focused())
    const el = step && world.querySelector('[data-node="' + host.view().nodes.findIndex(n => n.step === step) + '"]')
    ;(el ?? canvas.querySelector("#agent-point")).focus({ preventScroll: true })
    sync()
  }
  // An added block has no place of its own yet. Show the block it follows.
  function landingStep(change) {
    const before = { flow: host.flow(), ids: ids.list(host.flow()) }
    const at = landing(before, proposal.plan, change.id)
    if (!at) return null
    return at.index ? at.list[at.index - 1] : indexNodes(host.flow()).find(e => e.step.lists.includes(at.list))?.step ?? host.flow().trigger
  }

  card.addEventListener("wheel", event => event.stopPropagation())
  card.onclick = event => {
    event.stopPropagation()
    const el = event.target.closest("button")
    if (el?.dataset.ask) ask.act(el.dataset.ask, Number(el.dataset.i))
    if (el?.dataset.proposal) decide(el.dataset.proposal, Number(el.dataset.i))
  }
  card.oninput = event => ask.input(event.target.value)
  card.onkeydown = event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || !event.target.matches("textarea")) return
    event.preventDefault()
    ask.act("send")
  }

  const publicChanges = changes => changes.map(({ id, afterId, inside, gap, ...c }) => ({
    ...c, blockId: id, ...(inside ? { inside } : {}), ...(afterId ? { afterBlockId: afterId } : {})
  }))

  const api = {
    setPaused,
    ids,
    ask: steps => ask.start(steps),
    camera() { overlay.camera(); drawBar() },
    /** Called after every canvas repaint and every saved edit. */
    paint() {
      ids.sync(host.flow())
      if (target && !stepOf(target)) { clear(); activity = "Connected" }
      // Marks describe one agent edit. The person's next edit retires them.
      if (!editing && marks.length && marked !== text()) marks = []
      render()
    },
    connected(value) {
      if (online !== value) {
        online = value
        bar.hidden = !value
        if (!value) { clear(); activity = "Connected"; follow = "off" }
      }
      render()
    },
    delivered: ask.delivered,
    state(nodes) {
      const i = nodes.findIndex(n => ids.of(n.step) === target)
      const request = ask.state()
      return {
        paused, ...(paused ? { access: "Observe only until the person resumes." } : {}), activity,
        pointingAt: target === null || i < 0 ? null : i,
        following: follow === "on",
        ...(request ? { request } : {}),
        ...(proposal ? { proposal: {
          id: proposal.id, status: pending() && proposal.base !== JSON.stringify(host.root()) ? "outdated" : proposal.status, summary: proposal.summary,
          ...(proposal.note ? { note: proposal.note } : {}), ...(proposal.requestId ? { requestId: proposal.requestId } : {}),
          changes: publicChanges(proposal.plan.diff.changes)
        } } : {}),
        ...(lastChange ? { lastChange } : {})
      }
    },
    check() {
      if (paused) throw new Error("The person has taken over this tab. Wait for them to resume agent control.")
    },
    /** Point at one block, several blocks, or the route from one block's output to another. */
    point(nodes, { nodeIndex, blockIds: wanted, sourceNodeIndex, message }) {
      const at = i => {
        if (!Number.isInteger(i) || !nodes[i]) throw new Error("Choose a current block index or null.")
        return ids.of(nodes[i].step)
      }
      let list = []
      if (wanted !== undefined) {
        if (!Array.isArray(wanted) || !wanted.length || wanted.length > 20) throw new Error("Provide 1 to 20 blockIds.")
        const missing = wanted.find(id => typeof id !== "string" || !stepOf(id))
        if (missing !== undefined) throw new Error(`Block ${missing} is no longer in this flow. Call get_studio_state for current IDs.`)
        list = [...new Set(wanted)]
      } else if (nodeIndex !== null) list = [at(nodeIndex)]
      const from = sourceNodeIndex === undefined || !list.length ? null : at(sourceNodeIndex)
      const before = overlay.capture()
      clear()
      ;[target = null, ...others] = list
      source = from
      const step = stepOf(target)
      const name = step && (from ? stepOf(from).name + " → " : "") + step.name + (others.length ? " and " + others.length + " more" : "")
      activity = step ? "Showing " + name + (message ? " · " + String(message).slice(0, 120) : "") : "Connected"
      const travel = step && follow === "on" && !onScreen(step).visible
      if (travel) center(step)
      render()
      if (travel) overlay.travel(before)
    },
    action(value) {
      target = source = null
      others = []
      activity = value
      render()
    },
    /**
     * Apply one mutation while keeping every surviving block's ID. A mutation that saves
     * blocks elsewhere gets the plain flow, and identical blocks keep their IDs instead.
     */
    run(change, traced = true) {
      if (!traced) return change(host.flow())
      const { ids: list, ...outcome } = trace(host.flow(), ids.list(host.flow()), change, ids.nextId)
      ids.adopt(outcome.flow, list)
      subject = new Set([list[outcome.selectedNodeIndex]])
      return outcome
    },
    /** Call before replacing the flow. The returned function shows what changed. */
    edit(from = { flow: JSON.parse(text()), ids: ids.list(host.flow()) }) {
      const shot = overlay.capture()
      editing = true
      const done = () => {
        editing = false
        const diff = diffFlows(from, { flow: host.flow(), ids: ids.list(host.flow()) }, subject, host.component)
        subject = undefined
        const opened = !diff.kept && diff.changes.some(c => c.type === "added") && from.ids.length > 1
        const count = host.view().nodes.length
        activity = opened ? `Opened ${host.flow().name} · ${count} ${count === 1 ? "block" : "blocks"}` : summarizeDiff(diff)
        clear()
        marks = opened ? [] : diff.changes
        marked = text()
        lastChange = { summary: activity, changes: publicChanges(diff.changes) }
        const step = stepOf(focused())
        if (step && follow === "on" && !onScreen(step).visible) center(step)
        render()
        if (diff.changes.length) overlay.move(shot, { entering: true, removed: diff.changes.filter(c => c.type === "removed").map(c => c.id) })
      }
      done.cancel = () => { editing = false }
      return done
    },
    propose({ summary, changes }, mutate) {
      if (typeof summary !== "string" || !summary.trim() || summary.length > 160) throw new Error("Summarize the proposal in 1 to 160 characters.")
      const base = { flow: JSON.parse(text()), ids: ids.list(host.flow()) }
      const plan = planChanges(base, changes, (flow, change) => {
        if (!PROPOSABLE.has(change?.tool)) throw new Error("Choose a tool from: " + [...PROPOSABLE].join(", ") + ".")
        return mutate(flow, change.tool, change.arguments ?? {})
      }, ids.nextId, host.component)
      clear()
      proposal = { id: "proposal-" + ++proposals, status: "pending", summary: summary.trim(), base: text(), plan }
      activity = "Waiting for your decision"
      render()
    }
  }
  drawBar()
  return api
}

export function guideView(guide, cards) {
  if (!guide.open) return null
  const active = key => guide.querySelector("[data-" + key + "].active")?.dataset[key] ?? "all"
  const mine = !guide.querySelector("#my-flows").hidden
  const shown = kind => mine ? [] : [...guide.querySelectorAll(`.card[data-${kind}]:not([hidden])`)]
  // Catalog patterns and starters load through different tools, so list them apart.
  const visible = shown("index")
  return {
    view: mine ? "my-flows" : "patterns",
    starters: shown("starter").map(el => el.dataset.starter),
    query: guide.querySelector("#search").value,
    category: active("filter"), topic: active("topic"), trigger: active("trigger"),
    count: visible.length,
    matches: visible.slice(0, 20).map(el => cards[el.dataset.index].name)
  }
}
