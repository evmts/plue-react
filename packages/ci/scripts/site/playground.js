const get = (id) => document.getElementById(id)
const { examples, layers, styles, samples, viewer } = JSON.parse(get("catalog").textContent)
const frame = document.querySelector("iframe")
const search = document.querySelector("input[type=\"search\"]")
const links = [...document.querySelectorAll("nav a")]
const devices = [...document.querySelectorAll(".devices button")]
const theme = get("theme")
const variant = get("variant")
const bench = document.querySelector(".bench")
let timer

function notify(message) {
  clearTimeout(timer)
  get("notice").textContent = message
  timer = setTimeout(() => {
    get("notice").textContent = ""
  }, 3000)
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    notify("Copied to clipboard")
  } catch {
    window.prompt("Copy this text", text)
  }
}

const current = () => location.hash.slice(1).split("?")[0]
let id
function remember() {
  const params = new URLSearchParams()
  if (variant.selectedIndex > 0) params.set("state", variant.value)
  if (theme.value !== "system") params.set("theme", theme.value)
  if (frame.dataset.device !== "fit") params.set("width", frame.dataset.device)
  history.replaceState(null, "", "#" + id + (params.size ? "?" + params : ""))
}

function size(device) {
  frame.dataset.device = device
  for (const button of devices) button.setAttribute("aria-pressed", String(button.id === device))
}

function showTokens() {
  const doc = frame.contentDocument
  if (!doc?.body) return
  const css = frame.contentWindow.getComputedStyle(doc.querySelector(".sm-paper") ?? doc.body)
  for (const button of doc.querySelectorAll("[data-token]")) {
    button.lastElementChild.textContent = css.getPropertyValue(button.dataset.token).trim()
  }
}

// srcdoc inherits the OS preference in some browsers even with a forced
// iframe color-scheme. Switch the real CSS media rules, preserving live state.
const darkQuery = "(prefers-color-scheme: dark)"
const overrides = new WeakSet()
function setTheme() {
  const mode = theme.value
  frame.style.colorScheme = mode === "system" ? "light dark" : mode
  const doc = frame.contentDocument
  if (!doc?.body) return
  const forced = mode === "system" ? darkQuery : mode === "dark" ? "all" : "not all"
  for (const sheet of doc.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (rule.media?.mediaText !== darkQuery && !overrides.has(rule)) continue
      overrides.add(rule)
      rule.media.mediaText = forced
    }
  }
  doc.documentElement.style.colorScheme = frame.style.colorScheme
  doc.body.style.colorScheme = frame.style.colorScheme
  showTokens()
}

function preview() {
  const item = examples[id]
  const state = item.states[variant.selectedIndex]
  const run = id === "run"
  const css = run ? viewer.css : layers[state.surface]?.map((name) => styles[name] ?? get(name).textContent).join("\n")
  const js = run ? viewer.js : item.js
  get("snippet").textContent = state.usage
  get("props").hidden = id !== "controls"
  frame.dataset.sample = id
  frame.title = item.title + " preview"
  // Only the build-time catalog supplies markup or scripts. Never interpolate
  // URL inputs. Forms retain native validation but have no network access.
  frame.srcdoc = state.document ?? `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="color-scheme" content="light dark">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'">
    <style>${css}\n${samples}</style></head>
    <body class="${state.surface === "forms" ? "home" : state.surface === "charts" ? "guide" : state.surface}"
      data-sample="${id}" data-example="${state.value}">${state.body}
    <script>${js.replaceAll("</script", "<\\/script")}<\/script></body></html>`
  remember()
}

frame.onload = () => {
  const doc = frame.contentDocument
  if (!doc?.body) return
  if (doc.body.dataset.sample === "buttons") {
    doc.addEventListener("click", (event) => {
      const button = event.target.closest("button")
      if (button) doc.querySelector("output").textContent = button.textContent + " selected"
    })
  }
  if (doc.body.dataset.sample === "paper") {
    const form = doc.querySelector("form")
    const input = form.elements.namedItem("branch")
    const clear = () => {
      input.removeAttribute("aria-invalid")
      input.removeAttribute("aria-describedby")
      doc.querySelector(".sm-error")?.remove()
    }
    input.addEventListener("input", clear)
    form.addEventListener("reset", clear)
  }
  doc.addEventListener("submit", (event) => {
    event.preventDefault()
    if (doc.body.dataset.sample === "paper") {
      const fields = new FormData(event.target)
      notify(fields.get("scope") + " checks · " + fields.get("branch") + " · Preview only")
    } else notify("Valid form · Nothing was sent")
  })
  doc.addEventListener("click", (event) => {
    const link = event.target.closest("a")
    if (link) {
      event.preventDefault()
      notify("Link to " + link.getAttribute("href"))
    }
    const token = event.target.closest("[data-token]")
    if (token) copy("var(" + token.dataset.token + ")")
  })
  doc.addEventListener("keydown", escape)
  get("field-label").oninput = get("button-label").oninput = null
  if (doc.body.dataset.sample === "controls") {
    const input = doc.querySelector("input")
    const send = doc.querySelector("button")
    const label = input.labels[0].firstChild
    const fieldLabel = get("field-label")
    const buttonLabel = get("button-label")
    fieldLabel.value = label.textContent
    buttonLabel.value = send.textContent
    buttonLabel.disabled = doc.body.dataset.example === "busy"
    fieldLabel.oninput = buttonLabel.oninput = () => {
      const name = fieldLabel.value.trim() || "Work email"
      const text = buttonLabel.value.trim() || "Send inquiry →"
      label.textContent = name
      if (!buttonLabel.disabled) send.textContent = text
      get("snippet").textContent = `field(h, "email", ${JSON.stringify(name)}, "email", 254)\nsubmit(h, ${
        JSON.stringify(text)
      })`
    }
    if (doc.body.dataset.example === "busy") {
      input.disabled = send.disabled = true
      send.textContent = "Sending…"
    }
    if (doc.body.dataset.example === "invalid") {
      input.value = "incomplete@"
      input.setAttribute("aria-invalid", "true")
      const clear = () => input.removeAttribute("aria-invalid")
      input.addEventListener("input", clear)
      input.form.addEventListener("reset", clear)
    }
  }
  setTheme()
  frame.contentWindow.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", showTokens)
}

function openExample() {
  const params = new URLSearchParams(location.hash.split("?")[1])
  id = Object.hasOwn(examples, current()) ? current() : "checks"
  const item = examples[id]
  for (const link of links) {
    if (link.hash === "#" + id) link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  }
  document.querySelector("h1").textContent = item.title
  document.title = item.title + " · Smithers CI playground"
  get("help").textContent = item.help
  get("source").href = item.href
  get("source").textContent = item.href.split("/").pop() + " ↗"
  variant.replaceChildren(...item.states.map((state) => new Option(state.label, state.label)))
  variant.hidden = item.states.length === 1
  if (item.states.some((state) => state.label === params.get("state"))) variant.value = params.get("state")
  const device = devices.find((button) => button.id === params.get("width"))
  size(device?.id ?? frame.dataset.device ?? "fit")
  if (["system", "dark", "light"].includes(params.get("theme"))) theme.value = params.get("theme")
  preview()
}

function filter() {
  const query = search.value.trim().toLowerCase()
  for (const link of links) link.hidden = !link.textContent.toLowerCase().includes(query)
  for (const group of document.querySelectorAll("nav section")) group.hidden = !group.querySelector("a:not([hidden])")
  get("empty").hidden = links.some((link) => !link.hidden)
}
search.oninput = filter
search.onkeydown = (event) => {
  if (event.key === "Enter") links.find((link) => !link.hidden)?.click()
}
for (const link of links) {
  link.onclick = () => {
    search.value = ""
    filter()
    if (link.hash === "#" + id) openExample()
    document.querySelector("h1").focus()
  }
}
function expand(active) {
  bench.classList.toggle("expanded", active)
  get("expand").setAttribute("aria-pressed", String(active))
  get("expand").title = active ? "Exit expanded preview" : "Expand preview"
  get("expand").setAttribute("aria-label", get("expand").title)
  for (const el of document.querySelectorAll("header,aside,.intro,.usage,#props")) el.inert = active
}
function escape(event) {
  if (event.key === "Escape" && bench.classList.contains("expanded")) {
    expand(false)
    get("expand").focus()
  }
}
document.addEventListener("keydown", (event) => {
  const editing = event.target.matches("input, textarea, select") || event.target.isContentEditable
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !editing && !bench.classList.contains("expanded")) {
    event.preventDefault()
    search.focus()
  }
  escape(event)
})
new ResizeObserver(() => {
  get("width").textContent = frame.clientWidth + " px"
}).observe(frame)
for (const button of devices) {
  button.onclick = () => {
    size(button.id)
    remember()
  }
}
theme.onchange = () => {
  setTheme()
  remember()
}
variant.onchange = preview
get("reset").onclick = () => {
  variant.selectedIndex = 0
  preview()
}
get("expand").onclick = () => expand(!bench.classList.contains("expanded"))
get("copy").onclick = () => copy(get("snippet").textContent)
get("share").onclick = () => copy(location.href)
window.addEventListener("hashchange", openExample)
openExample()
