// The same artifact as export. Never evaluate draft text or write it as markup.
import { instructionChanges } from "./instruction-edit.mjs"
import { exportTypeScript, instructionTemplate } from "./codegen.mjs"
import { executableProblem as problem } from "./flow.mjs"
import { liveDefinition } from "./live.mjs"
import { esc } from "./icons.mjs"
import { download } from "./skill-io.mjs"

const token = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:import|export|from|default|type|const|let|if|else|for|return|async|function|await|throw|new|of|as|typeof|try|catch|finally|true|false|undefined|null|readonly)\b|\b\d+(?:\.\d+)?\b|\b[A-Z]\w*|\b\w+(?=\()/g
function highlight(text) {
  let html = "", cursor = 0
  for (const m of text.matchAll(token)) {
    const term = m[0]
    const kind = term.startsWith("/") ? "comment" : /["'`]/.test(term[0]) ? "string"
      : /^\d/.test(term) ? "number" : /^[A-Z]/.test(term) ? "type" : text[m.index + term.length] === "(" ? "call" : "keyword"
    html += esc(text.slice(cursor, m.index)) + term.split("\n").map(part => `<span class="ts-${kind}">${esc(part)}</span>`).join("\n")
    cursor = m.index + term.length
  }
  return html + esc(text.slice(cursor))
}

const messages = {
  instructions: "Edit only instruction or request strings. No code runs here. Download to keep other changes.",
  unsupported: "Canvas only applies edits to instruction or request strings. Download flow.ts to keep other changes.",
  conflict: "The canvas changed. Download flow.ts or cancel to reload.",
  discard: "Discard your TypeScript edits?"
}

function setupMenu(current, notify) {
  const more = document.querySelector("#more")
  const menu = document.querySelector("#advanced")
  menu.querySelector("[data-source=download]").onclick = () => {
    const flow = current().resolved()
    const issue = problem(flow)
    if (issue) notify(issue)
    else download(exportTypeScript(flow), "flow.ts", "text/plain")
  }
  const canvas = menu.closest("#canvas")
  // The canvas clips its children, so keep the menu inside it and scroll the rest.
  function place() {
    if (menu.hidden) return
    menu.style.right = "0"
    const bounds = canvas.getBoundingClientRect(), box = menu.getBoundingClientRect()
    menu.style.right = Math.min(0, box.left - bounds.left - 8) + "px"
    menu.style.maxHeight = bounds.bottom - box.top - 8 + "px"
  }
  function toggle(open) {
    menu.hidden = !open
    more.setAttribute("aria-expanded", String(open))
    place()
    if (open) menu.querySelector("button").focus()
  }
  new ResizeObserver(place).observe(canvas)
  // The canvas pans on wheel and cancels native scrolling.
  menu.addEventListener("wheel", event => event.stopPropagation())
  menu.parentElement.addEventListener("focusout", event => {
    if (!menu.hidden && event.relatedTarget && !menu.parentElement.contains(event.relatedTarget)) toggle(false)
  })
  // The command will be hidden when the dialog closes. Give the browser a
  // visible return target before the delegated action opens its dialog.
  menu.addEventListener("click", event => {
    if (event.target.closest("button")) more.focus({ preventScroll: true })
  })
  more.onclick = () => toggle(menu.hidden)
  document.addEventListener("click", event => {
    if (!menu.hidden && !more.contains(event.target)) toggle(false)
  })
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || menu.hidden) return
    event.stopImmediatePropagation()
    toggle(false)
    more.focus()
  })
}

export function sourceView(panel, notify, current, commit) {
  setupMenu(current, notify)
  const edit = panel.querySelector("[data-source=edit]")
  const cancel = panel.querySelector("[data-source=cancel]")
  const apply = panel.querySelector("[data-source=apply]")
  const raw = panel.querySelector("textarea")
  const message = panel.querySelector(".source-status")
  const code = panel.querySelector("pre")
  const copy = panel.querySelector("[data-source=copy]")
  const save = panel.querySelector("[data-source=save]")
  const wrap = panel.querySelector("[data-source=wrap]")
  let source, status, line, base, initial
  const dirty = () => !raw.hidden && raw.value !== initial
  const contents = () => raw.hidden ? source : raw.value
  function editing(on) {
    code.hidden = wrap.hidden = edit.hidden = document.querySelector("#top").inert = on
    apply.hidden = cancel.hidden = raw.hidden = !on
    message.classList.remove("error")
    message.textContent = on ? messages.instructions : status
    if (!on) {
      raw.value = ""
      edit.focus()
    }
  }
  function fail(reason) {
    message.classList.add("error")
    message.textContent = reason
    raw.focus()
    return false
  }
  function accept() {
    if (raw.hidden) return true
    const { flow } = current()
    if (dirty()) {
      if (JSON.stringify(flow) !== base) return fail(messages.conflict)
      const changes = instructionChanges(flow, raw.value)
      if (!changes) return fail(messages.unsupported)
      editing(false)
      commit(changes)
    } else {
      editing(false)
      refresh(flow)
    }
    return true
  }
  edit.onclick = () => {
    const { flow, selected } = current()
    base = JSON.stringify(flow)
    editing(true)
    raw.value = source
    initial = raw.value
    const { fields, parts } = instructionTemplate(flow)
    const index = Math.max(0, fields.findIndex(({ step }) => step === selected))
    let start = 0
    for (let i = 0; i < index; i++) start += parts[i].length + JSON.stringify(fields[i].text).length
    start += parts[index].length + 1
    const end = start + JSON.stringify(fields[index].step.text.trim()).length - 2
    raw.focus()
    raw.setSelectionRange(start, end)
    reveal(start, end)
  }
  // setSelectionRange does not scroll. Show the start of the selection, with
  // extra context before it only where the selection leaves room.
  function reveal(start, end) {
    const { font, lineHeight, paddingLeft, paddingTop } = getComputedStyle(raw)
    const pen = document.createElement("canvas").getContext("2d")
    pen.font = font
    const before = source.slice(0, start).split("\n")
    const x = parseFloat(paddingLeft) + pen.measureText(before.at(-1)).width
    const width = pen.measureText(source.slice(start, end)).width + parseFloat(paddingLeft)
    const row = parseFloat(lineHeight)
    const y = parseFloat(paddingTop) + (before.length - 1) * row
    raw.scrollLeft = x - Math.max(raw.clientWidth / 4, raw.clientWidth - width)
    raw.scrollTop = y - Math.min(3 * row, (raw.clientHeight - row) / 2)
  }
  cancel.onclick = () => {
    if (dirty() && !confirm(messages.discard)) return
    editing(false)
    refresh(current().flow)
  }
  apply.onclick = accept
  window.addEventListener("beforeunload", event => {
    if (dirty()) {
      event.preventDefault()
      event.returnValue = true
    }
  })
  function refresh(flow) {
    if (panel.hidden || !raw.hidden) return
    const issue = problem(flow)
    const next = issue ? "" : exportTypeScript(flow)
    const label = issue || (liveDefinition(flow) ? "Implementation" : "Generated plan · Bind actions before running")
    edit.disabled = !!issue || current().flow !== flow || !instructionTemplate(flow).fields.length
    if (source === next && status === label) return
    source = next
    status = label
    line = null
    const lines = source ? highlight(source.replace(/\n$/, "")).split("\n") : []
    panel.querySelector(".source-status").textContent = label
    panel.querySelector(".source-size").textContent = issue ? "" : lines.length + " lines"
    save.disabled = copy.disabled = wrap.disabled = !!issue
    code.innerHTML = lines.map((content, i) =>
      `<span class="source-row"><button aria-label="Highlight line ${i + 1}" tabindex="-1" data-line="${i + 1}"></button><code>${content}</code></span>`
    ).join("")
    if (issue) code.textContent = "Return to Canvas to complete this flow. " + issue
  }
  code.onclick = event => {
    const number = event.target.dataset.line
    if (!number) return
    code.querySelector(".marked")?.classList.remove("marked")
    line = line === Number(number) ? null : Number(number)
    if (line) event.target.parentNode.classList.add("marked")
  }
  wrap.onclick = () => wrap.setAttribute("aria-pressed", String(code.classList.toggle("wrapped")))
  save.onclick = () => download(contents(), "flow.ts", "text/plain")
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(contents())
      notify("Copied flow.ts")
    } catch {
      if (!raw.hidden) raw.select()
      else {
        code.focus()
        getSelection().selectAllChildren(code)
      }
      notify("Press ⌘/Ctrl+C to copy")
    }
  }
  return { accept, dirty, refresh, state: () => panel.hidden ? null : { file: "flow.ts", status, line } }
}
