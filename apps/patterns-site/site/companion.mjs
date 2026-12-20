// Ephemeral, tab-scoped guidance. Never put a pointer into the workflow or the run trace.
export function companion(canvas, sync) {
  let target = null, paused = false, activity = "Connected"
  const bar = document.createElement("div")
  bar.id = "agent-activity"
  bar.hidden = true
  bar.innerHTML = '<span role="status"></span><button type="button"></button>'
  canvas.append(bar)
  const label = bar.querySelector("span"), toggle = bar.querySelector("button")
  function render() {
    label.textContent = paused ? "You have control" : "Agent · " + activity
    toggle.textContent = paused ? "Resume agent" : "Take over"
  }
  function paint(nodes) {
    canvas.querySelector(".agent-target")?.classList.remove("agent-target")
    const i = nodes.findIndex(n => n.step === target)
    if (i < 0) {
      if (target) { target = null; activity = "Connected"; render() }
      return
    }
    canvas.querySelector('[data-node="' + i + '"]')?.classList.add("agent-target")
  }
  toggle.onclick = event => {
    event.stopPropagation()
    setPaused(!paused)
    sync()
  }
  function setPaused(value) {
    paused = value
    target = null
    activity = "Connected"
    paint([])
    render()
  }
  return {
    setPaused,
    paint,
    connected(value) {
      bar.hidden = !value
      if (!value) { target = null; activity = "Connected"; paint([]) }
      render()
    },
    state(nodes) {
      const i = nodes.findIndex(n => n.step === target)
      return { paused, ...(paused ? { access: "Observe only until the person resumes." } : {}), activity, pointingAt: i < 0 ? null : i }
    },
    check() {
      if (paused) throw new Error("The person has taken over this tab. Wait for them to resume agent control.")
    },
    point(nodes, index, message) {
      if (index !== null && (!Number.isInteger(index) || !nodes[index])) throw new Error("Choose a current block index or null.")
      target = nodes[index]?.step ?? null
      activity = target ? "Showing " + target.name + (message ? " · " + String(message).slice(0, 120) : "") : "Connected"
      paint(nodes)
      render()
    },
    action(text) {
      target = null
      paint([])
      activity = text
      render()
    }
  }
}

export function guideView(guide, cards) {
  if (!guide.open) return null
  const active = key => guide.querySelector("[data-" + key + "].active")?.dataset[key] ?? "all"
  const visible = [...guide.querySelectorAll(".card:not([hidden])")]
  return {
    query: guide.querySelector("#search").value,
    category: active("filter"), topic: active("topic"), trigger: active("trigger"),
    count: visible.length,
    matches: visible.slice(0, 20).map(el => cards[el.dataset.index].name)
  }
}
