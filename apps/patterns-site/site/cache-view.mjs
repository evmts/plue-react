// Draws imported cache evidence as the dependency graph it describes. Files
// are read in this tab and are never stored or sent.
import { createAgentEvidence, evidencePointer } from "./agent-evidence.mjs"
import { affected, change, depths, maxBytes, producerOf, readEvidence, saved, shortKey, states, withGraph } from "./cache-evidence.mjs"
import { esc, icon } from "./icons.mjs"
import { count, duration, row, swap } from "./modes.mjs"

const commands = {
  build: ["smthrs test '//...' --json > build.json", "smthrs graph '//...' --json > graph.json",
    "node cache-inspect.mjs build.json --cache .flows/cache --graph graph.json > evidence.json"],
  workflow: ["smthrs runs logs <run-id> --format jsonl --limit 10000 > run.jsonl", "node cache-inspect.mjs run.jsonl --db <state.sqlite> > evidence.json"]
}
const wide = 236, high = 58, across = 296, down = 76

export function mountCache({ ctx, surface, panel, showPanel, setMode }) {
  let active = false, runs = [], graphs = [], kind = "build", current = null, before = null, focus = null, error = "", pasting = false
  const input = document.createElement("input")
  input.type = "file"
  input.multiple = true
  input.accept = ".json,.jsonl,.ndjson,application/json"
  input.hidden = true
  input.id = "evidence-import"
  document.body.append(input)
  const shared = createAgentEvidence()
  const pointer = evidencePointer(ctx.canvas, () => { if (shared.point()) { shared.clearPoint(); mark() } }, () => ctx.agentCanRead())
  function mark(arrived = false) {
    const point = shared.point()
    if (active) pointer.draw(surface, point?.run === current ? point : null, arrived)
  }

  // The agent's runs keep their own graph. An imported graph never joins them.
  const shown = () => [...runs.map(run => withGraph(run, graphs)), ...shared.runs()].filter(run => run.kind === kind)
  const peers = run => shown().filter(item => item.agent === run.agent)
  const pickOf = id => shown().find(run => run.id === id)
  const stamp = run => run.at ? new Date(run.at).toLocaleString() : run.name

  function add(raw, name) {
    const found = readEvidence(raw, name)
    graphs.push(...found.graphs)
    for (const run of found.runs) if (!runs.some(item => item.id === run.id)) runs.push(run)
    const latest = found.runs.at(-1)
    if (latest) { kind = latest.kind; select(latest.id) }
    else if (runs.some(run => run.kind === "build")) kind = "build"
  }
  // A comparison starts with the run imported before this one, if it is the same work.
  function select(id) {
    current = id
    focus = null
    const all = shown(), run = pickOf(id), at = all.findIndex(item => item.id === id)
    before = all.slice(0, at).findLast(item => item.title === run?.title && item.agent === run?.agent)?.id ?? null
  }
  async function read(files) {
    error = ""
    for (const file of files) {
      try {
        if (file.size > maxBytes) throw new Error("This file is larger than 8 MB.")
        add(await file.text(), file.name)
      } catch (problem) { error = file.name + " · " + problem.message }
    }
    render()
    surface.querySelector('[data-key="run"]')?.focus({ preventScroll: true })
  }
  input.onchange = () => { void read([...input.files]); input.value = "" }

  // ---- Graph

  function layout(run) {
    const depth = depths(run), columns = [], place = new Map()
    for (const node of run.nodes) (columns[depth.get(node.id)] ??= []).push(node)
    for (const [x, column] of columns.entries()) {
      // Keep a step beside what it needs, so wires cross less.
      const pull = node => { const ys = node.dependsOn.map(id => place.get(id)?.y ?? 0); return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0 }
      if (x) column.sort((a, b) => pull(a) - pull(b))
      for (const [y, node] of column.entries()) place.set(node.id, { x, y })
    }
    return { columns, place, width: columns.length * across - (across - wide), height: Math.max(...columns.map(column => column.length)) * down }
  }

  function graph(run, old) {
    const { columns, place, width, height } = layout(run)
    const down_ = focus ? new Set(affected(run, focus)) : null
    const linked = id => !focus || id === focus || down_.has(id) || run.nodes.find(node => node.id === focus)?.dependsOn.includes(id)
    const wires = run.nodes.flatMap(node => node.dependsOn.map(needs => {
      const a = place.get(needs), b = place.get(node.id)
      const x = a.x * across + wide, y = a.y * down + high / 2, x2 = b.x * across, y2 = b.y * down + high / 2, mid = (x + x2) / 2
      const lit = focus && (needs === focus || down_.has(needs)) && down_.has(node.id)
      return `<path class="${lit ? "lit" : ""}${focus && !lit ? " dim" : ""}" d="M${x} ${y}C${mid} ${y} ${mid} ${y2} ${x2} ${y2}"/>`
    }))
    const cards = columns.flatMap((column, x) => column.map((node, y) => {
      const state = states[node.state], moved = old && change(run, old, node.id)
      return `<button class="cache-node ${node.state} ${state.tone}" data-step="${esc(node.id)}" data-key="step-${esc(node.id)}" data-x="${x}" data-y="${y}"
        aria-pressed="${node.id === focus}" ${linked(node.id) ? "" : "data-dim"} style="left:${x * across}px;top:${y * down}px">
        <span class="name">${esc(node.label)}</span><small>${esc(state.label)}${node.ms === undefined ? "" : " · " + duration(node.ms)}</small>
        ${moved?.kind === "changed" ? '<em>Key changed</em>' : moved?.kind === "new" ? "<em>New</em>" : ""}</button>`
    }))
    return `<div class="cache-graph" tabindex="-1"><div style="width:${width}px;height:${height}px">
      <svg width="${width}" height="${height}" aria-hidden="true">${wires.join("")}</svg>${cards.join("")}</div></div>`
  }

  // ---- Page

  const command = text => `<div class="command"><code>${esc(text)}</code><button data-copy="${esc(text)}" aria-label="Copy command" title="Copy command">${icon("copy", 15)}</button></div>`
  function render() {
    if (!active) return
    const all = shown(), run = pickOf(current) ?? all.at(-1), old = run && pickOf(before)
    if (run && run.id !== current) current = run.id
    const tab = (id, label, glyph) => `<button data-kind-tab="${id}" data-key="tab-${id}" aria-pressed="${kind === id}">${icon(glyph, 15)}${label}</button>`
    const named = item => `${item.agent ? "Agent · " : ""}${esc(item.title)} · ${esc(item.runId ? "#" + item.runId.slice(0, 8) : stamp(item))}`
    swap(surface, `<div class="mode-card wide">
      <div class="mode-head"><h2>Cache activity</h2><div class="modes" role="group" aria-label="Evidence">${tab("build", "Repository", "code")}${tab("workflow", "Workflow", "flow")}</div>
        <button class="btn" data-key="paste" data-do="paste" aria-expanded="${pasting}">Paste</button>
        <button class="btn primary" data-key="import" data-do="import">${icon("upload", 15)}Import</button></div>
      ${error ? `<p class="bad" role="alert">${esc(error)}</p>` : ""}
      ${pasting ? '<form class="paste"><textarea rows="5" aria-label="Paste evidence" placeholder="JSON or JSONL" required></textarea><button class="btn primary">Read</button></form>' : ""}
      ${!run ? `<div class="empty">${commands[kind].map(command).join("")}<p class="muted">Import the files. They stay in this tab.</p></div>` : `
        <div class="cache-pick"><label>Run<select data-key="run" data-pick="run">${all.map(item => `<option value="${item.id}" ${item.id === run.id ? "selected" : ""}>${named(item)}</option>`).join("")}</select></label>
          ${all.length > 1 ? `<label>Compare with<select data-key="before" data-pick="before"><option value="">None</option>${all.filter(item => item.id !== run.id).map(item =>
            `<option value="${item.id}" ${item.id === old?.id ? "selected" : ""}>${named(item)}</option>`).join("")}</select></label>` : ""}${run.agent ? '<span class="from-agent">From agent</span>' : ""}</div>
        <ul class="counts" aria-label="Results">${Object.keys(states).filter(state => run.counts[state]).map(state =>
          `<li class="${states[state].tone} ${state}"><b>${run.counts[state]}</b> ${states[state].label}</li>`).join("")}
          ${run.ms === undefined ? "" : `<li>${duration(run.ms)}</li>`}${run.revision ? `<li>${esc(run.revision)}${run.dirty ? " + edits" : ""}</li>` : ""}</ul>
        ${run.notes.map(note => `<p class="muted">${esc(note)}</p>`).join("")}
        ${run.graph ? "" : `<p class="muted">This report has no dependencies.</p>${command(commands.build[1])}`}
        ${graph(run, old)}`}</div>`)
    renderPanel(run, old)
    mark()
  }

  function renderPanel(run, old) {
    const node = run?.nodes.find(item => item.id === focus)
    const head = title => `<div class="heading"><h2>${esc(title)}</h2>
      <button class="narrow-close" data-close-panel aria-label="Close details" title="Close details">${icon("close")}</button></div>`
    if (!node) return swap(panel, head("Evidence"))
    const label = id => run.nodes.find(item => item.id === id)?.label ?? id
    const links = (title, ids) => ids.length ? `<section><h3>${title}</h3><div class="links">${ids.slice(0, 40).map(id =>
      `<button class="btn" data-step="${esc(id)}" data-key="link-${title}-${esc(id)}">${esc(label(id))}</button>`).join("")}${ids.length > 40 ? `<small>+${ids.length - 40}</small>` : ""}</div></section>` : ""
    const moved = old && change(run, old, node.id), measured = saved(run, peers(run), node.id), source = producerOf(run, peers(run), node.id)
    swap(panel, `${head(node.label)}
      <section><span class="cache-state ${node.state} ${states[node.state].tone}">${esc(states[node.state].label)}</span>
        ${run.agent ? row("Source", "Connected agent") : ""}${row("Kind", node.type)}${row(node.wait ? "Schedule to settle" : "Duration", duration(node.ms))}
        ${node.key ? row("Key", node.key.split("+").map(shortKey).join(", ")) : row("Key", "Not recorded")}</section>
      <section><h3>Evidence</h3>${node.facts.map(([name, value]) => row(name, value)).join("") || '<p class="muted">No reason recorded</p>'}
        ${measured ? row("Measured", `Ran in ${duration(measured.ran)} · read in ${duration(measured.read)}`) : ""}
        ${source ? row("Producer", (run.agent ? "Shared" : "Imported") + " · key matches") : ""}
        ${source ? `<button class="btn" data-key="producer" data-open="${source.run.id}" data-at="${esc(source.node.id)}">Open producer</button>` : ""}</section>
      ${moved ? `<section><h3>Since ${esc(old.runId ? "#" + old.runId.slice(0, 8) : old.name)}</h3>
        ${moved.kind === "changed" ? row("Key", `${shortKey(moved.old.key)} → ${shortKey(node.key)}`) + row("Changed dependency", moved.causes.length ? moved.causes.map(label).join(", ") : "None · this step's own inputs")
          : row("Key", { same: "Same", new: "New step", unknown: "Not recorded in both" }[moved.kind])}</section>` : ""}
      ${links("Needs", node.dependsOn)}${links("Affects", affected(run, node.id))}`)
  }

  function open(id) {
    focus = id
    render()
    showPanel()
  }
  surface.addEventListener("click", event => {
    const button = active && event.target.closest("button")
    if (!button) return
    const { step, kindTab, copy } = button.dataset
    if (step !== undefined) return open(step)
    if (kindTab) { kind = kindTab; focus = null; current = shown().at(-1)?.id ?? null; before = null; if (current) select(current); return render() }
    if (copy) return void navigator.clipboard.writeText(copy).then(() => ctx.notify("Copied."), () => ctx.notify("Select the command to copy it."))
    if (button.dataset.do === "import") input.click()
    if (button.dataset.do === "paste") {
      pasting = !pasting
      render()
      surface.querySelector(".paste textarea")?.focus()
    }
  })
  surface.addEventListener("submit", event => {
    event.preventDefault()
    const raw = event.target.querySelector("textarea").value
    error = ""
    try { add(raw, "Pasted"); pasting = false } catch (problem) { error = problem.message; return render() }
    render()
    surface.querySelector('[data-key="run"]')?.focus()
  })
  surface.addEventListener("change", event => {
    if (event.target.dataset.pick === "run") { select(event.target.value); render() }
    if (event.target.dataset.pick === "before") { before = event.target.value || null; render() }
  })
  panel.addEventListener("click", event => {
    if (!active) return
    const step = event.target.closest("[data-step]"), source = event.target.closest("[data-open]")
    if (source) { select(source.dataset.open); focus = source.dataset.at; render() }
    if (step) {
      focus = step.dataset.step
      render()
      surface.querySelector(`[data-key="${CSS.escape("step-" + focus)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
  })
  surface.addEventListener("keydown", event => {
    const node = event.target.closest(".cache-node"), move = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[event.key]
    if (!node || !move) return
    const x = Number(node.dataset.x) + move[0], y = Number(node.dataset.y) + move[1]
    const column = [...surface.querySelectorAll(`.cache-node[data-x="${x}"]`)]
    const next = move[0] ? column.at(Math.min(Number(node.dataset.y), column.length - 1)) : column[y]
    if (next) { event.preventDefault(); next.focus(); next.scrollIntoView({ block: "nearest", inline: "nearest" }) }
  })
  surface.addEventListener("dragover", event => {
    if (!active || !event.dataTransfer.types.includes("Files")) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = "copy"
  })
  surface.addEventListener("drop", event => {
    if (!active || !event.dataTransfer.files.length) return
    event.preventDefault()
    event.stopPropagation()
    void read([...event.dataTransfer.files])
  })

  return {
    enter() { active = true; swap(surface, ""); render() },
    leave() { shared.clearPoint(); mark(); active = false },
    // Checked against the agent's own evidence before anything on screen changes.
    command(args) {
      if (surface.querySelector(".paste textarea")?.value) throw new Error("The person is adding evidence. Wait for them to finish.")
      const showing = args.action === "show_evidence", next = showing ? shared.read(args) : shared.find(args)
      if (next) {
        setMode("cache")
        if (!active) throw new Error("The person is editing. Wait for them to finish.")
      }
      if (showing) {
        shared.add(next)
        kind = next.at(-1).kind
        select(next.at(-1).id)
      } else {
        shared.pointAt(next)
        if (next) {
          kind = next.kind
          if (current !== next.run) select(next.run)
          focus = next.step
        }
      }
      render()
      if (next && !showing) mark(true)
    },
    // Counts only for imported files. They belong to the person who imported them.
    state: () => ({ builds: runs.filter(run => run.kind === "build").length, workflows: runs.filter(run => run.kind === "workflow").length,
      shared: shared.state() })
  }
}
