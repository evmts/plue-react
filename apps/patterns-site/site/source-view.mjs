// The same artifact as export. Never evaluate draft text or write it as markup.
import { exportTypeScript } from "./codegen.mjs"
import { problem } from "./flow.mjs"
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

export function sourceView(panel, notify) {
  const code = panel.querySelector("pre")
  const copy = panel.querySelector("[data-source=copy]")
  const save = panel.querySelector("[data-source=save]")
  const wrap = panel.querySelector("[data-source=wrap]")
  let source, status, line
  function refresh(flow) {
    if (panel.hidden) return
    const issue = problem(flow)
    const next = issue ? "" : exportTypeScript(flow)
    const label = issue || (liveDefinition(flow) ? "Implementation" : "Generated plan · Bind actions before running")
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
  save.onclick = () => download(source, "flow.ts", "text/plain")
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(source)
      notify("Copied flow.ts")
    } catch {
      code.focus()
      getSelection().selectAllChildren(code)
      notify("Press ⌘/Ctrl+C to copy")
    }
  }
  return { refresh, state: () => panel.hidden ? null : { file: "flow.ts", status, line } }
}
