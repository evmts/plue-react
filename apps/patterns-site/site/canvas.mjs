import { caption, lanes, types, walk } from "./flow.mjs"
import { face } from "./component-frame.mjs"
import { conditionLabel, parseCondition, scored } from "./conditions.mjs"
import { closing, isControl } from "./controls.mjs"
import { esc, icon } from "./icons.mjs"
import { blockHeight as height, bodyHeight, exceptional, frame, framed, outline, suiteRows } from "./shapes.mjs"

const gap = 68

function triggerShape(width) {
  const right = width - 12
  return `<svg class="shape" width="${width}" height="91" aria-hidden="true">
    <path d="M12 1H${right}Q${width-1} 1 ${width-1} 12V70Q${width-1} 81 ${right} 81H68c-6 0-6 7-12 7H39c-6 0-6-7-12-7H12Q1 81 1 70V12Q1 1 12 1Z"/>
  </svg>`
}

export function tile(kind) {
  const { label, color } = types[kind]
  return `<button class="tile ${color}" data-kind="${kind}">${icon(kind, 19)}${label}${icon("grip", 15)}</button>`
}

// Each nested list occupies its widest row. The incoming wire is also
// the insertion target, so even empty arms have a reachable drop slot.
export function draw(flow, selected, compact = false, creator = false) {
  const width = compact ? 196 : 266, lane = compact ? 218 : 316
  const nodes = [], slots = [], pieces = [], wires = []
  const connectors = []
  const spans = new Map(), faces = new Map()
  const component = step => {
    if (creator) return
    if (!faces.has(step)) faces.set(step, face(step, width, draw))
    return faces.get(step)
  }
  function measure(list) {
    const span = Math.max(lane, ...list.map(step => component(step)?.width + 50 || step.lists.reduce((n, sub) => n + measure(sub), framed(step) ? 48 : 0)))
    spans.set(list, span)
    return span
  }
  const w = measure(flow.steps)
  const condition = step => {
    const typed = ["branch", "repeat"].includes(step.kind) && parseCondition(step.text)
    const source = typed && [...walk(flow.steps)].find(item => item.key === typed.key)
    return source && conditionLabel(typed, source.name)
  }
  const wire = (x, y, a, b, pattern, exception) => {
    const mid = Math.round((y + b) / 2)
    const curve = `M${x} ${y} V${y + 5} C${x} ${mid + 14} ${a} ${mid - 14} ${a} ${b - 5} V${b}`
    if (exception) return connectors.push(`<path class="exception-wire" d="${curve}"/>`)
    if (!pattern?.join && !pattern?.close) return wires.push(curve)
    const r = Math.sign(a - x) * 12
    const path = pattern === types.fanout && r
      ? `M${x} ${y}V${mid-12}q0 12 ${r} 12H${a-r}q${r} 0 ${r} 12V${b}`
      : curve
    connectors.push(`<path class="pattern-wire ${pattern.color}" d="${path}"/>`)
  }
  function node(step, list, x, y, w = width) {
    const reference = component(step)
    const { kind, name } = step
    const tall = bodyHeight(step)
    const id = nodes.push({ step, list, x, y, width: w, height: reference?.height ?? tall }) - 1
    if (reference) {
      pieces.push(reference.render({ id, x, y, attributes: `data-node="${id}" aria-pressed="${step === selected}"` }))
      return { id }
    }
    const position = pieces.length
    const render = shape => `<button class="node ${types[kind].color}${compact ? " small" : ""}${isControl(kind) || kind === "approve" ? " shape-" + kind : ""}" data-${creator ? "cfw-node-id" : "node"}="${id}" style="left:${x-w/2}px;top:${y}px;width:${w}px${tall === height ? "" : `;height:${tall}px`}"
      aria-pressed="${step === selected}" aria-label="Edit ${esc(name)}" title="${esc(name)}">
      ${shape}<span class="glyph">${icon(kind, 23)}</span>
      <span class="lines"><b>${esc(name || types[kind].label)}</b><small>${kind === "tool" && step.role === "Subflow" ? "Subflow" : esc(kind === "branch" && condition(step) || caption(step))}</small>
        ${kind === "eval" && /^\d{1,3}$/.test(step.threshold) ? `<span aria-hidden="true" class="score-track" style="--pass:${Math.min(100, Number(step.threshold))}%"></span>` : ""}
      </span>
      ${list && !creator ? icon("grip", 16) : ""}
    </button>`
    pieces.push(framed(step) ? "" : render(list === null ? triggerShape(width) : outline(step, width, tall)))
    if (kind === "suite") pieces.push(suiteRows(step, id, x - w / 2, y, w, creator))
    if (!creator && scored(step)) for (const [pin, type, mark, dy] of [["verdict", "Pass or fail", "M6 1l5 5-5 5-5-5z", 18], ["score", "Number", "M2 2h8v8H2z", 64]]) {
      pieces.push(`<button class="pin rose" draggable="true" data-pin="${pin}" data-pin-node="${id}" style="left:${x+w/2}px;top:${y+dy}px"
        title="${pin === "score" ? "Score" : "Verdict"} · ${type}. Choose where it goes." aria-label="${esc(name)} ${pin}"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="${mark}"/></svg></button>`)
    }
    if (!creator) pieces.push(`<button class="port ${types[kind].color}" draggable="true" data-output="${id}" style="left:${x+w/2}px;top:${y+41}px"
      title="Drag output from ${esc(name)} into a later block or prompt" aria-label="Output of ${esc(name)}">${icon("arrow", 12)}</button>`)
    return { id, close: h => { pieces[position] = render(frame(step, w, h)) } }
  }
  function control(step, id, className, x, y, w, content) {
    const tag = creator ? "span" : "button"
    const target = creator ? "" : `data-control="${id}" aria-pressed="${step === selected}"`
    pieces.push(`<${tag} class="${className} ${types[step.kind].color}" ${target}
      style="left:${x-w/2}px;top:${y}px;width:${w}px">${content}</${tag}>`)
  }
  function slot(list, index, x, y, label = "") {
    if (creator) {
      if (label) pieces.push(`<span class="end" style="left:${x + 12}px;top:${y - 9}px">${esc(label)}</span>`)
      return
    }
    const id = slots.push({ list, index, x, y }) - 1
    pieces.push(`<button class="slot ${label ? "route" : ""}" data-slot="${id}" style="left:${x}px;top:${y}px"
      title="Insert step${label ? " · " + esc(label) : ""}"><span>${esc(label)}</span>${icon("plus", label ? 13 : 16)}</button>`)
  }
  function sequence(list, x, y) {
    for (const [index, step] of list.entries()) {
      const loop = framed(step)
      const w = loop ? spans.get(step.lists[0]) + 48 - (lane - width) : component(step)?.width ?? width
      const { id, close } = node(step, list, x, y, w)
      const top = y
      y += component(step)?.height ?? bodyHeight(step)
      if (loop) {
        const body = step.lists[0], center = x + 12
        const distance = body.length ? 58 : 74
        wire(center, y, center, y + distance)
        slot(body, 0, center, y + distance / 2, body.length ? "" : "Add inside")
        y += distance
        if (body.length) {
          y = sequence(body, center, y)
          wire(center, y, center, y + 60)
          slot(body, body.length, center, y + 31)
          y += 60
        }
        control(step, id, "loop-return", x, y, w, step.kind === "repeat"
          ? `<b>Until</b><span>${esc(condition(step) || step.text)}</span>${icon("repeat", 17)}`
          : `<b>${types[step.kind].close}</b><span>${esc(closing(step))}</span>${icon(step.kind, 17)}`)
        y += 39
        close(y - top)
      } else if (step.lists.length) {
        let left = x - step.lists.reduce((sum, sub) => sum + spans.get(sub), 0) / 2
        const ends = step.lists.map((sub, i) => {
          const center = left + spans.get(sub) / 2
          left += spans.get(sub)
          wire(x, y, center, y + 96, types[step.kind], exceptional(step, i))
          slot(sub, 0, center, y + 70, lanes(step)[i])
          return { x: center, y: sub.length ? sequence(sub, center, y + 96) : y + 96 }
        })
        const bottom = Math.max(...ends.map(end => end.y))
        y = bottom + 61
        for (const end of ends) {
          if (end.y < bottom) wires.push(`M${end.x} ${end.y}V${bottom}`)
          wire(end.x, bottom, x, y, types[step.kind])
        }
        const own = isControl(step.kind), join = types[step.kind].join ?? types[step.kind].close
        if (join) {
          control(step, id, "fork-join" + (own ? " closes-" + step.kind : ""), x, y, width,
            icon(own ? step.kind : step.kind === "fanout" ? "fanin" : "synthesis", 21) + `<b>${join}</b><span>${own ? esc(closing(step)) : ends.length + " inputs"}</span>`)
          y += 48
        }
      }
      if (index < list.length - 1) {
        wire(x, y, x, y + gap)
        slot(list, index + 1, x, y + gap / 2)
        y += gap
      }
    }
    return y
  }
  const x = w / 2
  node(flow.trigger, null, x, 0)
  wire(x, height, x, height + gap)
  slot(flow.steps, 0, x, height + gap / 2)
  let h = height + gap
  if (flow.steps.length) {
    h = sequence(flow.steps, x, h)
    const tail = ["branch", "parallel"].includes(flow.steps.at(-1).kind) ? 12 : 42
    wire(x, h, x, h + tail)
    h += tail
    slot(flow.steps, flow.steps.length, x, h)
  } else {
    pieces.push(`<button class="empty-step" data-slot="0" style="left:${x}px;top:${h}px">Add your first step</button>`)
    h += 56
  }
  const html = `<svg class="wires" width="${w}" height="${h}"><path d="${wires.join(" ")}"/>${connectors.join("")}</svg>${pieces.join("")}`
  return { nodes, slots, html, w, h: h + 15 }
}
