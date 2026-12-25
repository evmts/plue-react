// The page: a list anyone can drive from the keyboard, and a picture of the
// same steps. Pick a step and the whole run answers.
import { compile, edit, effects, estimate, MAYBE, retry, REUSE, RUN, SKIP, why } from "./forecast.mjs"
import { read } from "./journal.mjs"
import { card, layout } from "./layout.mjs"

const words = { [RUN]: "Runs again", [MAYBE]: "Might run", [REUSE]: "Reused", [SKIP]: "Not reached" }
const el = id => document.getElementById(id)
const count = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`
const rowHeight = 44

export function duration(ms) {
  if (ms < 1000) return Math.round(ms) + "ms"
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return (ms < 9950 ? (ms / 1000).toFixed(1).replace(/\.0$/, "") : seconds) + "s"
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ""}` : `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`
}
const money = value => "$" + (value && value < 1 ? value.toFixed(3).replace(/0$/, "") : value.toFixed(2))
const range = ({ low, middle, high }, print) => print(low) === print(high) ? print(middle) : `${print(low)} – ${print(high)}`

let run, graph, map, says, shown = [], picked = -1, changed = new Set(), mode = "edit", view = { x: 0, y: 0, scale: 1 }, frame = 0, turn = 0, colors
const canvas = el("map"), pen = canvas.getContext("2d"), roll = el("steps"), rows = el("rows")

export function load(next) {
  run = next
  graph = compile(run)
  map = layout(graph)
  picked = -1; changed = new Set(); says = undefined
  el("title").textContent = run.title
  el("size").textContent = count(run.steps.length, "step")
  el("hint").textContent = "Pick a step to see what runs again."
  el("find").value = ""
  filter()
  fit()
  pick(-1)
  return run
}

// ---- What changes

const reasonOf = i => {
  const step = run.steps[i], from = says.cause[i] >= 0 ? run.steps[says.cause[i]].name : ""
  return { [why.edited]: mode === "retry" ? "Retried" : "Changed", [why.person]: "Asks a person again", [why.unshared]: "Result is not shared between runs", [why.first]: "Has not finished yet", [why.late]: "May have finished as the run stopped", [why.host]: "No second run shows it is reused",
    [why.effect]: step.tier === "irreversible" ? "Acts outside the workspace" : "Changes the workspace",
    [why.input]: `Reads ${from}`, [why.path]: `Path depends on ${from}`, [why.later]: `Not finished before ${from}` }[says.reason[i]] ?? ""
}

export function pick(i, add = false) {
  if (i >= 0 && add && mode === "edit") { changed.has(i) && changed.size > 1 ? changed.delete(i) : changed.add(i) }
  else changed = new Set(i >= 0 ? [i] : [])
  picked = i
  says = i < 0 ? undefined : mode === "retry" ? retry(graph, i) : edit(graph, changed)
  headline()
  if (i >= 0) reveal(i)
  paintRows()
  draw()
  const mine = ++turn
  // The picture answers first. The range is worked out once that frame is on screen.
  if (says) requestAnimationFrame(() => setTimeout(() => { if (mine === turn) price() }))
  return says
}

function headline() {
  const box = el("answer")
  box.hidden = picked < 0
  el("hint").hidden = picked >= 0
  if (picked < 0) { el("said").textContent = ""; return }
  el("which").textContent = changed.size > 1 ? count(changed.size, "changed step") : run.steps[picked].name
  el("counts").hidden = el("range").hidden = !says
  el("because").textContent = says ? says.state[picked] === SKIP ? "Not on the path that ran" : reasonOf(picked) : "This step did not run, so there is nothing to retry from."
  if (!says) { el("said").textContent = el("because").textContent; return }
  for (const [name, value] of [["run", says.run], ["maybe", says.maybe], ["reuse", says.reuse]]) el("n-" + name).textContent = value.toLocaleString("en-US")
  const again = effects(graph, says)
  el("effects").textContent = again.length ? again.slice(0, 3).map(i => run.steps[i].name).join(", ") + (again.length > 3 ? ` +${again.length - 3}` : "") : "None"
  el("time").textContent = el("cost").textContent = "…"
}

function price() {
  const big = run.steps.length > 3000, guess = estimate(graph, says, { rounds: big ? 96 : 256 })
  const live = says.run + says.maybe
  // Steps with no history can only add to the total, so without them there is a floor and no range.
  const say = (sums, missing, print) => missing && missing === live ? "Unknown" : missing ? "At least " + print(sums.low) : range(sums, print)
  el("time").textContent = say(guess.time, guess.untimed, duration)
  el("cost").textContent = say(guess.cost, guess.unpriced, money)
  el("said").textContent = `${run.steps[picked].name}. ${count(says.run, "step runs", "steps run")} again, ${says.maybe} might, ${says.reuse} reused. Time ${el("time").textContent}. Cost ${el("cost").textContent}.`
  document.documentElement.dataset.ready = String(turn)
}

// ---- The list

function filter() {
  if (!run) return
  const text = el("find").value.trim().toLowerCase()
  shown = [...graph.order].sort((a, b) => map.y[a] - map.y[b] || map.x[a] - map.x[b]).filter(i => !text || run.steps[i].name.toLowerCase().includes(text) || run.steps[i].id.toLowerCase().includes(text))
  rows.style.height = shown.length * rowHeight + "px"
  el("none").hidden = shown.length > 0
  paintRows()
}

function reveal(i) {
  const at = shown.indexOf(i), top = at * rowHeight
  if (at >= 0 && (top < roll.scrollTop || top + rowHeight > roll.scrollTop + roll.clientHeight)) roll.scrollTop = Math.max(0, top - roll.clientHeight / 2)
  const x = (map.x[i] + card.width / 2) * view.scale + view.x, y = (map.y[i] + card.height / 2) * view.scale + view.y
  if (x < 60 || y < 40 || x > canvas.clientWidth - 60 || y > canvas.clientHeight - 40) {
    view.x += canvas.clientWidth / 2 - x; view.y += canvas.clientHeight / 2 - y
  }
}

function paintRows() {
  const first = Math.max(0, Math.floor(roll.scrollTop / rowHeight) - 4), last = Math.min(shown.length, Math.ceil((roll.scrollTop + roll.clientHeight) / rowHeight) + 4)
  const made = []
  for (let at = first; at < last; at++) {
    const i = shown[at], row = document.createElement("div"), name = document.createElement("b"), note = document.createElement("span")
    row.id = "step-" + i
    row.className = "row"
    row.style.top = at * rowHeight + "px"
    row.dataset.step = i
    row.setAttribute("role", "option")
    row.setAttribute("aria-setsize", shown.length)
    row.setAttribute("aria-posinset", at + 1)
    row.setAttribute("aria-selected", changed.has(i))
    if (i === picked) row.dataset.picked = ""
    name.textContent = run.steps[i].name
    if (says) {
      row.dataset.state = says.state[i]
      note.textContent = words[says.state[i]] + (reasonOf(i) ? " · " + reasonOf(i) : "")
    } else note.textContent = run.steps[i].samples?.length ? duration(run.steps[i].samples.at(-1)) : run.steps[i].outcome === "skipped" ? "Not reached" : ""
    row.append(name, note)
    made.push(row)
  }
  rows.replaceChildren(...made)
  picked >= 0 && shown.includes(picked) ? roll.setAttribute("aria-activedescendant", "step-" + picked) : roll.removeAttribute("aria-activedescendant")
}

roll.addEventListener("scroll", paintRows, { passive: true })
rows.addEventListener("click", event => {
  const row = event.target.closest(".row")
  if (row) { pick(Number(row.dataset.step), event.metaKey || event.ctrlKey || event.shiftKey); roll.focus({ preventScroll: true }) }
})
roll.addEventListener("keydown", event => {
  const at = shown.indexOf(picked), page = Math.max(1, Math.floor(roll.clientHeight / rowHeight) - 1)
  const go = { ArrowDown: at + 1, ArrowUp: Math.max(0, at - 1), Home: 0, End: shown.length - 1, PageDown: at + page, PageUp: at - page }[event.key]
  if (event.ctrlKey || event.metaKey || event.altKey || !shown.length) return
  if (go !== undefined) { event.preventDefault(); return void pick(shown[Math.max(0, Math.min(shown.length - 1, go))]) }
  // Left and right follow the links: what this step waits for, and what waits for it.
  const links = { ArrowLeft: graph.waits, ArrowRight: graph.next }[event.key]
  if (links && picked >= 0 && links.start[picked] < links.start[picked + 1]) { event.preventDefault(); return void pick(links.list[links.start[picked]]) }
  if (event.key === "Escape") { event.preventDefault(); pick(-1) }
})
el("find").addEventListener("input", filter)

// ---- The picture

export function fit() {
  if (!run) return
  const pad = 32, wide = canvas.clientWidth, high = canvas.clientHeight
  view.scale = Math.min(1.1, (wide - pad * 2) / map.width, (high - pad * 2) / map.height)
  view.x = (wide - map.width * view.scale) / 2
  view.y = (high - map.height * view.scale) / 2
}

export function zoom(factor, x = canvas.clientWidth / 2, y = canvas.clientHeight / 2) {
  const scale = Math.max(.01, Math.min(2.5, view.scale * factor))
  view.x = x - (x - view.x) * scale / view.scale
  view.y = y - (y - view.y) * scale / view.scale
  view.scale = scale
  draw()
}

const token = name => getComputedStyle(document.documentElement).getPropertyValue("--" + name).trim()
export function draw() { frame ||= requestAnimationFrame(() => { frame = 0; paint() }) }

export function paint() {
  colors ??= Object.fromEntries(["ground", "card", "line", "link", "ink", "quiet", "run", "run-soft", "run-ink"].map(name => [name, token(name)]))
  const ratio = window.devicePixelRatio || 1, wide = canvas.clientWidth, high = canvas.clientHeight, { scale } = view
  if (canvas.width !== Math.round(wide * ratio) || canvas.height !== Math.round(high * ratio)) { canvas.width = Math.round(wide * ratio); canvas.height = Math.round(high * ratio) }
  pen.setTransform(ratio, 0, 0, ratio, 0, 0)
  pen.clearRect(0, 0, wide, high)
  if (!run) return
  const w = card.width * scale, h = card.height * scale
  const visible = new Uint8Array(graph.count), boxes = [[], [], [], [], []]
  for (let i = 0; i < graph.count; i++) {
    const x = map.x[i] * scale + view.x, y = map.y[i] * scale + view.y
    if (x > wide || y > high || x + w < 0 || y + h < 0) continue
    visible[i] = 1
    boxes[says ? says.state[i] : run.steps[i].outcome === "skipped" ? SKIP : REUSE].push(i)
  }
  // Links that carry the change are drawn over the ones that do not.
  const small = w < 40
  for (const carry of [false, true]) {
    pen.beginPath()
    for (let i = 0; i < graph.count; i++) {
      const x2 = (map.x[i] + card.width / 2) * scale + view.x, y2 = map.y[i] * scale + view.y
      for (let e = graph.waits.start[i]; e < graph.waits.start[i + 1]; e++) {
        const p = graph.waits.list[e]
        if (!visible[i] && !visible[p]) continue
        const live = says !== undefined && says.cause[i] === p
        if (live !== carry) continue
        const x1 = (map.x[p] + card.width / 2) * scale + view.x, y1 = map.y[p] * scale + view.y + h
        pen.moveTo(x1, y1)
        if (small) pen.lineTo(x2, y2)
        else { const mid = (y1 + y2) / 2; pen.bezierCurveTo(x1, mid, x2, mid, x2, y2) }
      }
    }
    pen.strokeStyle = carry ? colors.run : colors.link
    pen.lineWidth = carry ? Math.max(1, 2 * scale) : small ? .5 : 1
    pen.stroke()
  }
  const box = i => pen.rect(map.x[i] * scale + view.x + .5, map.y[i] * scale + view.y + .5, Math.max(1, w), Math.max(1, h))
  for (const [state, fill, stroke, dash] of [[SKIP, "", colors.line, [2, 4]], [REUSE, colors.card, colors.line, []], [MAYBE, colors.ground, colors.run, [5, 4]], [RUN, colors["run-soft"], colors.run, []]]) {
    if (!boxes[state].length) continue
    pen.beginPath()
    for (const i of boxes[state]) box(i)
    if (small && state === RUN) { pen.fillStyle = colors.run; pen.fill(); continue }
    if (fill) { pen.fillStyle = fill; pen.fill() }
    pen.strokeStyle = stroke; pen.lineWidth = 1; pen.setLineDash(w < 16 ? [] : dash); pen.stroke()
  }
  pen.setLineDash([])
  if (changed.size) {
    pen.beginPath()
    for (const i of changed) if (visible[i]) pen.rect(map.x[i] * scale + view.x - 3, map.y[i] * scale + view.y - 3, Math.max(8, w + 7), Math.max(8, h + 7))
    pen.strokeStyle = colors.ink; pen.lineWidth = 2; pen.stroke()
  }
  if (13 * scale < 7.5) return
  const size = 13 * scale, room = Math.floor((w - 24 * scale) / (size * .602))
  pen.textBaseline = "alphabetic"
  for (const state of [SKIP, REUSE, MAYBE, RUN]) {
    for (const i of boxes[state]) {
      const x = map.x[i] * scale + view.x + 12 * scale, y = map.y[i] * scale + view.y, name = run.steps[i].name
      pen.font = `${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`
      pen.fillStyle = state === SKIP ? colors.quiet : colors.ink
      pen.fillText(name.length > room ? name.slice(0, Math.max(1, room - 1)) + "…" : name, x, y + 24 * scale)
      pen.font = `${11.5 * scale}px system-ui, sans-serif`
      pen.fillStyle = says && (state === RUN || state === MAYBE) ? colors["run-ink"] : colors.quiet
      const last = run.steps[i].samples?.at(-1)
      pen.fillText((says ? words[state] : state === SKIP ? words[SKIP] : "") + (last === undefined ? "" : (says ? " · " : "") + duration(last)), x, y + 43 * scale)
    }
  }
}

const hit = event => {
  if (!run) return -1
  const box = canvas.getBoundingClientRect(), x = (event.clientX - box.left - view.x) / view.scale, y = (event.clientY - box.top - view.y) / view.scale
  const slack = Math.max(0, 6 / view.scale - card.height / 2)
  for (let i = 0; i < graph.count; i++) if (x >= map.x[i] - slack && x <= map.x[i] + card.width + slack && y >= map.y[i] - slack && y <= map.y[i] + card.height + slack) return i
  return -1
}
let drag
canvas.addEventListener("pointerdown", event => { drag = { x: event.clientX, y: event.clientY, far: false }; canvas.setPointerCapture(event.pointerId) })
canvas.addEventListener("pointermove", event => {
  if (!drag) return void (canvas.style.cursor = hit(event) < 0 ? "grab" : "pointer")
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y
  if (!drag.far && Math.hypot(dx, dy) < 4) return
  drag.far = true; drag.x = event.clientX; drag.y = event.clientY
  view.x += dx; view.y += dy
  draw()
})
canvas.addEventListener("pointerup", event => {
  if (drag && !drag.far) { const i = hit(event); pick(i, i >= 0 && (event.metaKey || event.ctrlKey || event.shiftKey)) }
  drag = undefined
})
canvas.addEventListener("pointercancel", () => { drag = undefined })
canvas.addEventListener("wheel", event => {
  event.preventDefault()
  const box = canvas.getBoundingClientRect()
  zoom(Math.exp(-event.deltaY * (event.ctrlKey ? .01 : .0016)), event.clientX - box.left, event.clientY - box.top)
}, { passive: false })
el("in").addEventListener("click", () => zoom(1.4))
el("out").addEventListener("click", () => zoom(1 / 1.4))
el("fit").addEventListener("click", () => { fit(); draw() })
new ResizeObserver(() => { if (run) { if (!turn || picked < 0) fit(); paintRows(); draw() } }).observe(canvas)
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { colors = undefined; draw() })

// ---- Mode and files

for (const button of document.querySelectorAll("[data-mode]")) button.addEventListener("click", () => {
  mode = button.dataset.mode
  for (const other of document.querySelectorAll("[data-mode]")) other.setAttribute("aria-pressed", other === button)
  if (picked >= 0) pick(picked)
})

export async function open(files) {
  const texts = await Promise.all([...files].map(file => file.text()))
  el("bad").hidden = true
  try {
    const plans = [], logs = []
    for (const text of texts) {
      let whole
      try { whole = JSON.parse(text) } catch { /* A log is one record a line. */ }
      if (whole?.steps && whole.links) return void load(whole)
      whole?.nodes?.[0]?.material ? plans.push(whole) : logs.push(text)
    }
    load(read(logs.join("\n"), plans[0]))
  } catch (error) { el("bad").textContent = error.message; el("bad").hidden = false }
}
el("open").addEventListener("click", () => el("file").click())
el("file").addEventListener("change", event => { void open(event.target.files); event.target.value = "" })
addEventListener("dragover", event => event.preventDefault())
addEventListener("drop", event => { event.preventDefault(); if (event.dataTransfer.files.length) void open(event.dataTransfer.files) })

window.forecast = { load, pick, open, paint, fit, zoom, get says() { return says }, get run() { return run }, get graph() { return graph }, view, map: () => map }
const example = el("example")?.textContent
if (example) load(JSON.parse(example))
