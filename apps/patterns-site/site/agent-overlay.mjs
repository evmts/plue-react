// The agent's drawing layer. It sits inside #world so marks follow the camera,
// takes no pointer events, and never changes the flow.
import { plans, verbs } from "./agent-diff.mjs"
import { esc, icon } from "./icons.mjs"

const DURATION = 240, EASE = "cubic-bezier(.2,.7,.2,1)"
const still = matchMedia("(prefers-reduced-motion: reduce)")
const signs = { added: "+", updated: "~", moved: "↕", removed: "−" }

export function agentOverlay(canvas, world, host) {
  const layer = document.createElement("div")
  layer.id = "agent-layer"
  layer.setAttribute("aria-hidden", "true")
  const pointer = document.createElement("div")
  pointer.className = "agent-pointer"
  pointer.innerHTML = '<svg width="28" height="30" viewBox="0 0 20 22"><path d="M18 20 2.5 14.6 9 11.2 12.4 4.6Z"/></svg><b>Agent</b>'
  let tip = null, job = null, running = []

  const element = index => world.querySelector('[data-node="' + index + '"]')
  // Layout boxes ignore transforms, so a box is right even while its block glides.
  function box(step) {
    const nodes = host.view().nodes
    const el = element(nodes.findIndex(n => n.step === step))
    return el ? { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight } : null
  }
  const places = () => new Map(host.view().nodes.map(n => [host.id(n.step), box(n.step)]).filter(entry => entry[1]))
  function add(css, { x, y, w, h }, html = "") {
    const el = document.createElement("div")
    el.className = css
    Object.assign(el.style, { left: x + "px", top: y + "px" })
    if (w) el.style.width = w + "px"
    if (h) el.style.height = h + "px"
    el.innerHTML = html
    layer.append(el)
    return el
  }
  const badge = (change, x, y) => add("agent-badge " + change.type, { x, y },
    `<b>${change.number}</b><i>${signs[change.type]}</i><span>${(change.pending ? plans : verbs)[change.type]}</span>`)

  function animate(el, frames, options = {}) {
    if (!el || !job) return
    const animation = el.animate(frames, { duration: DURATION, easing: EASE, ...options })
    animation.currentTime = Math.min(performance.now() - job.at, DURATION)
    running.push(animation)
    return animation
  }
  function rest() {
    job = null
    for (const animation of running.splice(0)) animation.cancel()
    layer.querySelectorAll(".agent-leaving").forEach(el => el.remove())
  }

  // A repaint mid-glide (the inspector opening resizes the canvas) replaces the
  // blocks. Resume from the same moment instead of dropping the motion.
  function play() {
    for (const animation of running.splice(0)) animation.cancel()
    if (!job || performance.now() - job.at >= DURATION) return rest()
    const { nodes } = host.view()
    const offsets = new Map()
    nodes.forEach(({ step }, i) => {
      const el = element(i), was = job.boxes.get(host.id(step))
      if (!el) return
      if (!was) {
        if (job.entering) animate(el, [{ opacity: 0, scale: .94 }, { opacity: 1, scale: 1 }])
        return
      }
      const dx = was.x - el.offsetLeft, dy = was.y - el.offsetTop
      if (!dx && !dy) return
      offsets.set(String(i), [dx, dy])
      animate(el, [{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }])
    })
    for (const el of world.querySelectorAll("[data-output], [data-control]")) {
      const by = offsets.get(el.dataset.output ?? el.dataset.control)
      if (by) animate(el, [{ translate: `${by[0]}px ${by[1]}px` }, { translate: "0 0" }])
    }
    if (job.edit) for (const el of world.querySelectorAll(".wires, .slot")) animate(el, [{ opacity: .15 }, { opacity: 1 }])
    for (const ghost of job.leaving) {
      layer.append(ghost)
      const gone = animate(ghost, [{ opacity: .8, scale: 1 }, { opacity: 0, scale: .94 }], { fill: "forwards" })
      gone.onfinish = () => ghost.remove()
    }
    if (tip && job.tip) animate(pointer, [{ translate: job.tip }, { translate: tip }])
    pan()
  }
  let panning
  function pan() {
    panning?.forEach(a => a.cancel())
    panning = null
    if (!job?.camera) return
    const now = host.camera(), was = job.camera
    if (now.tx === was.tx && now.ty === was.ty && now.scale === was.scale) return
    const paper = c => { const size = 20 * Math.max(c.scale, .65) + "px"; return { backgroundPosition: `${c.tx}px ${c.ty}px`, backgroundSize: size + " " + size } }
    const place = c => ({ transform: `translate(${c.tx}px,${c.ty}px) scale(${c.scale})` })
    panning = [animate(world, [place(was), place(now)]), animate(canvas, [paper(was), paper(now)])]
  }

  return {
    box,
    rest,
    layer,
    /** Remember where everything is before a change, then call `play` after it. */
    capture() {
      const clones = new Map(host.view().nodes.map(({ step }, i) => [host.id(step), element(i)]))
      return { boxes: places(), clones, camera: host.camera(), tip }
    },
    move(before, { entering = false, removed = [] } = {}) {
      rest()
      if (still.matches) return
      const leaving = removed.flatMap(id => {
        const from = before.clones?.get(id), at = before.boxes.get(id)
        if (!from) return []
        const ghost = document.createElement("div")
        // Never `.node`: the block is gone from the flow, only its picture fades.
        ghost.className = from.className.replace(/\bnode\b/, "agent-leaving")
        ghost.style.cssText = from.style.cssText
        ghost.innerHTML = from.innerHTML
        ghost.style.top = at.y + "px"
        return [ghost]
      })
      job = { ...before, at: performance.now(), edit: true, entering, leaving }
      play()
    },
    /** Redraw every mark for the current layout. */
    draw({ target, others = [], source, changes = [], ghosts = [], asked = [] }) {
      if (job && performance.now() - job.at >= DURATION) rest()
      layer.replaceChildren()
      world.append(layer)
      const width = host.view().w
      for (const step of asked) {
        const at = box(step)
        if (at) add("agent-asked", at)
      }
      for (const change of changes) {
        const at = change.step && box(change.step)
        if (!at) continue
        if (change.gone) {
          // The block has left. Mark the gap it leaves, beside the wire.
          const { x, y } = change.slot ?? { x: at.x + at.w / 2, y: at.y + at.h + 34 }
          badge(change, x + (change.slot?.index === 0 ? 62 : 24), y - 10).classList.add("gap")
          continue
        }
        add("agent-change " + change.type + (change.pending ? " pending" : ""), at)
        badge(change, at.x + at.w, at.y)
      }
      for (const { x, y, numbers, names, kind, more } of ghosts) {
        add("agent-ghost", { x, y }, `<b>${esc(numbers)}</b>${icon(kind, 17)}<span>${esc(names)}</span>${more ? `<small>+${more}</small>` : ""}`)
      }
      for (const step of others) {
        const at = box(step)
        if (at) add("agent-ring", at)
      }
      const at = target && box(target)
      const from = at && source && box(source)
      if (from) {
        // Follow the output's own side of the canvas, past anything in between.
        const x = from.x + from.w, end = at.x + at.w, y = from.y + 41, foot = at.y + 41
        const outer = Math.max(x, end) + 34
        layer.insertAdjacentHTML("beforeend", `<svg class="agent-route" width="${width + 60}" height="${Math.max(y, foot) + 10}">
          <circle cx="${x}" cy="${y}" r="7"/><path d="M${x} ${y}C${outer} ${y} ${outer} ${foot} ${end + 4} ${foot}"/></svg>`)
        add("agent-ring", from)
      }
      const last = tip
      tip = at ? `${at.x + 16}px ${at.y - 1}px` : null
      if (tip) {
        pointer.style.translate = tip
        layer.append(pointer)
      }
      if (job) play()
      else if (tip && last && last !== tip && !still.matches) {
        job = { at: performance.now(), boxes: places(), leaving: [], tip: last }
        play()
      }
      this.camera()
    },
    /** Glide the view and the pointer from a captured moment to the current one. */
    travel(before) {
      rest()
      if (still.matches) return
      job = { ...before, at: performance.now(), leaving: [] }
      play()
    },
    camera() {
      const { scale } = host.camera()
      // Labels keep a readable size when the canvas is zoomed out.
      layer.style.setProperty("--agent-size", Math.min(2, Math.max(1, 1 / scale)))
      layer.classList.toggle("far", scale < .55)
      if (job?.camera && performance.now() - job.at < DURATION) pan()
      else if (job?.camera) rest()
    }
  }
}
