import { art, skyline, doughnut } from "./art.js"
const $ = (s) => document.querySelector(s),
  app = $("#app"),
  dialog = $("#modal")
const esc = (x) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
const ic = (n, s = 16) => `<svg class="ico" aria-hidden="true" width="${s}" height="${s}"><use href="#i-${n}"/></svg>`
const btn = (a, b, cl = "", label = "") =>
  `<button type="button" data-do="${a}" class="${cl}" ${label ? 'aria-label="' + label + '" title="' + label + '"' : ""}>${b}</button>`
const tiny = (a, n, label) => btn(a, ic(n), "tiny", label)
const inline = (n, text) => ic(n) + text
const pill = (s) =>
  `<span class="pill ${s.toLowerCase()}">${ic(s === "Verified" ? "circle-check" : s === "Review" ? "circle-dot" : "circle-dashed", 14)} ${s === "Review" ? "In review" : s}</span>`

let data,
  changes = [],
  runs = [],
  nav = "Code",
  mode = "Mythical",
  selected,
  zoom = 1,
  progress = -1,
  tab = "Spec",
  tool = "factory__changes",
  tools,
  toastTimer,
  filter = "All",
  focusGraph = false
const current = () => changes.find((c) => c.id === selected)
const code = (c) => "C" + String(c.order + 1).padStart(3, "0")
const age = (t) => {
  if (!t) return "—"
  const s = (Date.now() - t) / 1000
  return s < 60
    ? "Now"
    : s < 3600
      ? Math.floor(s / 60) + "m ago"
      : s < 86400
        ? Math.floor(s / 3600) + "h ago"
        : Math.floor(s / 86400) + "d ago"
}
const short = (x) => x.slice(0, 7)
const duration = (ms) => (ms == null ? "—" : ms < 1000 ? ms + "ms" : (ms / 1000).toFixed(1) + "s")
const indicator = (s) =>
  ic(
    s === "Failed"
      ? "circle-alert"
      : s === "Running"
        ? "loader-circle"
        : s === "Passed"
          ? "circle-check"
          : "circle-dashed"
  )
const stages = [
  [
    "Specification",
    "Read the ordered stack at a specific Git commit. Each revision preserves its predecessors.",
    "stack.json"
  ],
  ["Generate", "Smithers Flows evaluates each recipe against pinned Git blobs and named outputs.", "factory/Produce"],
  [
    "Build",
    "An identical input packet can reuse a prior output. Factory checks each file against its requirements again.",
    "Smithers Flows"
  ],
  [
    "Verify",
    "Smithers CI runs a fresh target over the candidate files. JavaScript is syntax checked without executing it.",
    "//:verify"
  ],
  ["Repository", "Review the resulting files, then export the accepted stack into a new directory.", "Generated files"]
]
const alertUser = (t) => {
  clearTimeout(toastTimer)
  $("#toast").textContent = t
  $("#toast").classList.add("pop")
  toastTimer = setTimeout(() => $("#toast").classList.remove("pop"), 3100)
}

const outstanding = () => changes.filter((c) => c.state !== "Accepted")
const reviewer = new URLSearchParams(location.hash.slice(1)).get("review")
if (reviewer) {
  sessionStorage.setItem("factory-review", reviewer)
  history.replaceState(null, "", location.pathname + location.search)
}
async function api(path, body = {}) {
  const res = await fetch("/api/" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(body.tag === "approve" ? { "X-Factory-Reviewer": sessionStorage.getItem("factory-review") ?? "" } : {})
    },
    body: JSON.stringify(body)
  })
  const response = await res.json()
  if (!res.ok) throw Error(response.error)
  return response
}
const act = (tag, fields) => api("action", { tag, fields })
const rpcCall = async (method, params = {}) => {
  const res = await api("mcp", { jsonrpc: "2.0", id: 1, method, params })
  if (res.error) throw Error(res.error.message)
  return res.result
}
let ticket = 0,
  pollTimer
async function refresh() {
  const n = ++ticket,
    state = await api("state")
  if (n !== ticket) return
  const before = runs[0]
  const latest = state.runs[0]
  const key = [state.edition, state.seq, latest?.state, latest?.change, latest?.stage].join("/")
  if (key === data?.key) return
  data = { ...state, key }
  changes = data.changes.map((c, i) => ({ ...c, ...data.artifacts[i] }))
  if (!current()) selected = changes.at(-1)?.id
  runs = data.runs
  progress =
    latest?.state === "Running"
      ? Math.max(
          0,
          stages.findIndex(([name]) => name === latest.stage)
        )
      : -1
  shell()
  if (progress >= 0) schedulePoll()
  if (before?.state === "Running" && progress === -1)
    alertUser(
      latest.state === "Passed"
        ? "Checks passed · " + latest.reused + " outputs reused"
        : "Build failed · See the latest run"
    )
  if (dialog.open && $("#running")?.dataset.request === latest?.request && latest) await runInfo(latest.request)
}
function show(html, wide = false) {
  dialog.className = wide ? "wide" : ""
  dialog.innerHTML = html
  if (!dialog.open) dialog.showModal()
  dialog.scrollTop = 0
}
function head(label, title) {
  return `<div class="dh"><div class="row spread"><span class="over">${label}</span>${tiny("close", "x", "Close")}</div><h2>${esc(title)}</h2></div>`
}
const foot = (str) => '<div class="foot row">' + str + "</div>"
const chunk = (str) => '<div class="chunk">' + str + "</div>"
const side = [
  ["Code", "code-xml", "Code"],
  ["Stack", "layers-3", "Mythical history"],
  ["Runs", "circle-play", "Actions"],
  ["Factory", "workflow", "Factory"],
  ["Files", "package", "Outputs"],
  ["Agents", "bot", "Agents"],
  ["Knowledge", "book-open", "Wiki"],
  ["Inbox", "inbox", "Reviews"]
]
const labelFor = (key) => side.find(([id]) => id === key)?.[2] ?? key
const ext = (path, label, cls = "") =>
  `<a class="${cls}" href="${esc(data.github + path)}" target="_blank" rel="noopener noreferrer">${label} ${ic("arrow-up-right", 13)}</a>`
const project = () => esc(data.name.split("/").at(-1))
let introFolded = false
const count = (n) => `<span class="counter">${n}</span>`
const isDark = () => document.body.classList.contains("night")
function appearanceButton(compact = false) {
  return `<button type="button" data-do="theme" class="${compact ? "tiny" : "outline"}"
    title="Dark mode" aria-label="Dark mode" aria-pressed="${isDark()}">${ic(isDark() ? "sun" : "moon")}${compact ? "" : "Dark mode"}</button>`
}
function setAppearance(dark) {
  document.body.classList.toggle("night", dark)
  for (const toggle of document.querySelectorAll("[data-do=theme]")) {
    toggle.setAttribute("aria-pressed", String(dark))
    toggle.querySelector("svg").outerHTML = ic(dark ? "sun" : "moon")
  }
}
let initialDark = matchMedia("(prefers-color-scheme: dark)").matches
try {
  introFolded = localStorage.getItem("factory.introFolded") === "true"
  const saved = localStorage.getItem("factory.theme")
  if (saved) initialDark = saved === "night"
} catch {
  // Storage may be disabled. The toggle still works for this tab.
}
setAppearance(initialDark)
function shell() {
  const group = data.name.includes("/") ? `<span>${esc(data.name.split("/")[0])}</span><span class="sep">/</span>` : ""
  const tabs = side
    .map(([key, icon, label]) => {
      const extra = key === "Stack" ? count(changes.length) : key === "Inbox" ? count(outstanding().length) : ""
      const link = `<button type="button" data-do="goto:${key}" ${nav === key ? 'aria-current="page"' : ""}>${ic(icon)}${label}${extra}</button>`
      if (key !== "Code" || !data.github) return link
      return (
        link +
        ext("/issues", inline("circle-dot", "Issues")) +
        ext("/pulls", inline("git-pull-request", "Pull requests"))
      )
    })
    .join("")
  app.innerHTML = `<header class="repohead">
 <div class="top row"><div class="row brandline">
 ${tiny("fold", "menu", "Repository menu")}${btn("goto:Code", '<img alt="Smithers" width="40" height="40" src="/icon.svg">', "smith-mark")}
 <div class="row repo-path">${group}${btn("goto:Code", "<b>" + project() + "</b>")}</div></div>
 <div class="row header-actions">${btn("search", ic("search") + "<span>Search repository</span><kbd>/</kbd>", "quick", "Search this repository")}
 ${btn("mcp", ic("bot", 18) + "<span>Connect agent</span>", "outline agent-link", "Connect agent")}
 ${tiny("new", "plus", "New change")}${tiny("goto:Inbox", "inbox", "Review inbox")}
 ${appearanceButton(true)}${btn("config", doughnut(), "userdot", "Reviewer settings")}</div></div>
 <nav aria-label="Repository">${tabs}${btn("config", inline("settings", "Settings"))}</nav></header>
 <main><div id="content"></div></main>`
  render()
  const active = $("nav [aria-current]")
  if (active) active.parentElement.scrollLeft = Math.max(0, active.offsetLeft - 70)
}

const pathKey = (path) => encodeURIComponent(path)
const browseButton = (path, label, cls = "") => btn("browse:" + pathKey(path), label, cls)
let path = "",
  viewSeq = 0,
  sourceData
const titleLink = (label, action) => btn(action, label + ic("arrow-right", 14), "textlink")
function locationView() {
  const q = new URLSearchParams(location.search)
  const view = q.get("view")
  nav = side.some(([id]) => view === id) ? view : "Code"
  path = nav === "Code" ? q.get("path") || "" : ""
  mode = q.get("history") === "git" ? "Git" : "Mythical"
}
function remember() {
  const q = new URLSearchParams()
  if (nav !== "Code") q.set("view", nav)
  if (nav === "Code" && path) q.set("path", path)
  if ((nav === "Stack" || nav === "Factory") && mode === "Git") q.set("history", "git")
  const url = location.pathname + (q.size ? "?" + q : "")
  if (url !== location.pathname + location.search) history.pushState(null, "", url)
}
function navigate(page, entry = "", historyMode = "Mythical") {
  dialog.close()
  nav = page
  path = entry
  mode = historyMode
  filter = "All"
  remember()
  shell()
  window.scrollTo(0, 0)
}
window.addEventListener("popstate", () => {
  if (!data) return
  dialog.close()
  locationView()
  shell()
})
function examplePair() {
  for (const bad of runs) {
    const step = bad.steps.find((s) => s.error?.includes("Input mismatch"))
    if (bad.state !== "Failed" || !step?.error.match(/missing [1-9]/)) continue
    const revision = (rev) => data.revisions.find((c) => c.id === step.id && c.rev === rev)
    if (revision(step.rev)?.spec !== "collect direct") continue
    const good = runs.find(
      (r) =>
        r.base === bad.base &&
        r.toolchain === bad.toolchain &&
        r.at >= bad.ended &&
        r.state === "Passed" &&
        r.steps.some((s) => s.id === step.id && s.rev > step.rev && revision(s.rev)?.spec === "collect transitive")
    )
    if (good) return { bad, good, id: step.id }
  }
}
function mythIntro(full = false) {
  const folding = full
    ? ""
    : `<button type="button" class="fold-intro" data-do="intro" aria-expanded="${!introFolded}" aria-label="Mythical history introduction" title="${introFolded ? "Expand" : "Collapse"} introduction">${ic("chevron-down")}</button>`
  if (full && mode === "Git")
    return `<section class="myth-intro"><div><h2>${ic("git-commit-horizontal", 19)}Git history</h2><p>These commits record what actually happened. Switch to mythical history to see the rules behind the fixes. Editing those rules leaves Git untouched.</p>${titleLink("Show the rules", "mode:Mythical")}</div>${skyline()}</section>`
  return `<section class="myth-intro${!full && introFolded ? " folded" : ""}">
    ${folding}<div><h2>Mythical <span>history<svg viewBox="0 0 100 12" aria-hidden="true"><path d="M2 8Q34-1 96 3Q100 4 98 7Q54 5 4 11Q1 11 2 8Z"/></svg></span></h2>
    <p>Git records how you built it. Mythical history is how you’d build it again, knowing what you know now. Turn a fix into a rule that agents can rerun as the code changes.</p>
    <div class="row intro-links">${full ? titleLink("How it works", "explain") : titleLink("Explore the rules", "goto:Stack")}
    ${examplePair() ? btn("example-run", inline("git-compare", "Compare two builds"), "textlink") : full ? btn("commits", "View Git history", "textlink") : btn("explain", "How it works", "textlink")}</div></div>${skyline()}</section>`
}
function explain() {
  show(
    head("Mythical history", "What would we keep if we started over?") +
      chunk(`<p>Imagine rewriting a proof after you’ve solved it. You keep the steps that explain the solution. Git still holds the original work, including every false start.</p>
    <h3>1. Find the reason behind a fix</h3><p>When a test breaks, adding the missing file fixes today’s failure. A rule that follows the test’s imports can find the next missing file too.</p>
    <h3>2. Save the rule in the stack</h3><p>Each change names its inputs, the file it produces and the checks it must pass. Amend that change in place. You can always inspect the earlier revision.</p>
    <h3>3. Try a simpler version</h3><p>Rebuild the stack and compare the output with the repository. If a shorter rule drops a required file, you can see which one and restore the previous rule. Nothing rewrites Git.</p>
    ${proofSummary(runs[0]?.edition === data.edition ? runs[0].proof : null)}`) +
      foot(
        btn("commits", "Git history", "outline") +
          btn(
            examplePair() ? "example-run" : "goto:Stack",
            examplePair() ? "Compare two builds" : "Explore rules",
            "primary"
          )
      )
  )
}
async function exampleRun() {
  const pair = examplePair()
  if (!pair) return explain()
  const [failed, passed] = await Promise.all([pair.bad, pair.good].map((r) => api("run", { request: r.request })))
  const step = (r) => r.rows.find((x) => x.id === pair.id)
  const rule = (r) => r.changes.find((x) => x.id === pair.id)
  const a = JSON.parse(step(failed).body).paths,
    b = JSON.parse(step(passed).body).paths
  const missing = b.filter((x) => !a.includes(x))
  const card = (r, list) =>
    btn(
      "run:" + r.request,
      `<strong>${indicator(r.state)} ${r.state}</strong><code>${esc(rule(r).spec)}</code><span>${list.length} inputs · r${rule(r).rev}</span><span class="input-meter" aria-hidden="true"><i style="width:${(100 * list.length) / Math.max(a.length, b.length, 1)}%"></i></span>`,
      "compare-card " + r.state
    )
  show(
    head("Mythical history · " + short(failed.base), "Why follow imports through helpers?") +
      chunk(`<p>${esc(rule(passed).title)} · Which rule finds all the required inputs?</p>
    <div class="compare-grid">${card(failed, a)}${card(passed, b)}</div>
    <h3>${missing.length} inputs missing from the failed run</h3>
    <p>A direct import points to a helper. That helper can import more files. Follow the whole chain and an agent can find those files again, even after the helper changes.</p>
    <pre class="added">${esc(missing.map((p) => "+ " + p).join("\n"))}</pre>
    <p>These are saved runs. Opening them won’t change your stack.</p>`) +
      foot(
        btn("run:" + failed.request, "View failure", "outline") +
          btn("change:" + pair.id, "Open current rule", "primary")
      ),
    true
  )
}
function stageStrip() {
  const shortNames = { Specification: "Spec", Repository: "Repo" }
  const buttons = stages.map(
    ([name], i) =>
      `<button type="button" data-do="stage:${i}" ${progress === i ? 'class="live" aria-current="step"' : ""} aria-label="${name}">${art(i)}<span>${shortNames[name] ?? name}</span></button>`
  )
  return `<div class="stage-strip" role="group" aria-label="Production flow">${buttons.join('<i aria-hidden="true"></i>')}</div>`
}
function sidebar(src) {
  const gitRoot = (p) => src.children?.some((c) => c.path === p)
  const total = src.languages.reduce((sum, [, n]) => sum + n, 0)
  const colors = ["#6287e8", "#a288ee", "#ffcd39", "#fc816e", "#d99b76", "#37bdb1", "#9194a5"]
  const languages = src.languages.slice(0, 6)
  const rest = total - languages.reduce((sum, [, n]) => sum + n, 0)
  if (rest) languages.push(["Other", rest])
  const live = runs[0]?.edition === data.edition ? runs[0] : null
  const refs = live?.proof?.files
  return `<aside class="repo-info"><section><h2>About</h2>
 <p>${esc(src.about.description || "Local Git workspace at " + short(src.base))}</p>
 ${gitRoot("README.md") ? browseButton("README.md", inline("book-open", "Readme")) : ""}
 ${gitRoot("LICENSE") ? browseButton("LICENSE", inline("book-marked", esc(src.about.license || "Repository") + " license")) : ""}
 ${btn("commits", inline("activity", "Activity"))}</section>
 <section class="factory-info"><h2>${btn("goto:Factory", "Factory" + ic("chevron-right", 15))}${btn(live ? "run:" + live.request : "goto:Factory", indicator(live?.state || "Draft") + status(), "repo-status " + status())}</h2>
 ${stageStrip()}
 ${live?.total ? btn("run:" + live.request, inline("repeat-2", live.reused + " of " + live.total + " outputs reused"), "statline") : ""}
 ${refs ? btn("goto:Files", inline("git-compare", refs.length + " tracked files reproduced")) : ""}
 ${btn("goto:Inbox", ic("git-pull-request") + changes.filter((c) => c.state === "Review").length + " awaiting review")}
 ${btn("runall", inline("play", progress < 0 ? "Run factory" : "Running…"), "outline runbutton")}</section>
 ${
   total
     ? `<section><h2>Languages</h2><div class="langbar">${languages.map(([, n], i) => `<i style="width:${(100 * n) / total}%;background:${colors[i]}"></i>`).join("")}</div>
 <div class="langlist">${languages.map(([name, n], i) => `<span><i style="background:${colors[i]}"></i>${esc(name)} <small>${((100 * n) / total).toFixed(1)}%</small></span>`).join("")}</div></section>`
     : ""
 }</aside>`
}
function sourceView(src) {
  const root = !src.path,
    parts = src.path.split("/")
  const last = root ? data.git.find((g) => g.sha === src.base) : src.commit
  const dirs = parts
    .map((name, i) =>
      i === parts.length - 1
        ? "<b>" + esc(name) + "</b>"
        : browseButton(parts.slice(0, i + 1).join("/"), esc(name), "textlink")
    )
    .join(" / ")
  const prev = parts.slice(0, -1).join("/")
  const links = changes.filter((c) => c.sources?.includes(src.path) || c.witness === src.path)
  const historyLink = btn("commits", inline("history", "Commits"), "historylink")
  const safeTitle = (t) => esc(t.replace(/^\p{Extended_Pictographic}\uFE0F?\s+/u, ""))
  const commitLink = (g, label, cls) =>
    data.git.some((x) => x.sha === g.sha)
      ? btn("git:" + g.sha, label, cls)
      : data.github
        ? ext("/commit/" + g.sha, label, cls)
        : `<span class="${cls}">${label}</span>`
  const item = (child) => {
    const dir = child.kind === "tree",
      g = child.commit
    const msg = g ? commitLink(g, safeTitle(g.title), "subject") : ""
    const detail = child.kind === "commit" ? "Submodule" : dir ? "" : child.bytes.toLocaleString() + " B"
    return `<div class="source-row">${browseButton(child.path, (dir ? '<svg class="ico" width="17" height="17" viewBox="0 0 16 16" aria-hidden="true"><path fill="#f8af32" d="M.6 3.6q0-1.2 1.2-1.2H6l1.7 1.8h6.5q1.2 0 1.2 1.2v7q0 1.2-1.2 1.2H1.8q-1.2 0-1.2-1.2Z"/><path fill="currentColor" d="M.6 6h14.8v6.4q0 1.2-1.2 1.2H1.8q-1.2 0-1.2-1.2Z"/></svg>' : ic("file", 16)) + "<span>" + esc(child.path.split("/").at(-1)) + "</span>", dir ? "dir" : "blob")}${msg}<small>${g ? age(g.at) : detail}</small></div>`
  }
  const tree = `<div class="source-box"><div class="commitbar">${last ? `<span class="author-mark" aria-hidden="true">${esc(last.author?.[0] || "G")}</span><b>${esc(last.author)}</b>${commitLink(last, safeTitle(last.title), "latest")}${commitLink(last, short(last.sha), "sha")}<small>${age(last.at)}</small>` : ""}${historyLink}</div>
  ${!root ? browseButton(prev, ic("arrow-left") + "..", "uplink") : ""}
  ${src.children?.map(item).join("") || '<p class="no-files">No files in this tree</p>'}</div>`
  const body =
    src.kind === "tree"
      ? tree
      : `<section class="source-box"><div class="commitbar"><b>${src.bytes.toLocaleString()} bytes</b><code>${short(src.oid)}</code>${src.notice ? "" : btn("copy:source-body", inline("copy", "Copy"), "outline source-copy")}</div>
  ${links.map((c) => btn("change:" + c.id, inline("layers-3", "Used by " + esc(c.title)), "usedby")).join("")}
  ${src.notice ? `<p class="no-files">${esc(src.notice)}</p>` : `<div class="source-code"><pre class="numbers" aria-hidden="true">${Array.from({ length: src.text.split("\n").length }, (_, i) => i + 1).join("\n")}</pre><pre id="source-body">${esc(src.text)}</pre></div>`}</section>`
  return `<div class="repo-title row spread"><div class="row">${ic("book-marked", 21)}<h1>${project()}</h1><span class="local-badge">Local</span></div><div class="row">${btn("goto:Inbox", ic("git-pull-request") + "Reviews" + count(outstanding().length), "outline")}${btn("new", inline("plus", "New change"), "outline")}</div></div>
  <div class="repo-layout ${root ? "" : "nested"}"><div class="repo-main">
  <div class="source-tools row spread"><div class="row">${btn("branch", ic("git-branch") + esc(src.branch || short(src.base)) + ic("chevron-down", 14), "outline branchbtn")}${root && src.branch ? btn("commits", inline("git-commit-horizontal", short(src.base)), "pinhash") : ""}</div>
  <div class="row">${btn("findfile", ic("search") + "Go to file <kbd>t</kbd>", "outline gofile")}${btn("clone", ic("code-xml") + "Code" + ic("chevron-down", 14), "primary")}</div></div>
  ${root ? mythIntro() : `<div class="pathline">${browseButton("", project(), "textlink")} / ${dirs}</div>`}
  ${body}</div>${root ? sidebar(src) : ""}</div>`
}
async function loadSource() {
  const id = ++viewSeq,
    base = data.base

  $("#content").innerHTML = '<p role="status" class="no-files">Loading repository…</p>'
  try {
    const s = await api("source", { path, base })
    if (id !== viewSeq || nav !== "Code" || data.base !== base || s.path !== path) return
    sourceData = s
    $("#content").innerHTML = sourceView(s)
  } catch (err) {
    if (id === viewSeq && nav === "Code")
      $("#content").innerHTML =
        '<div class="empty">' + esc(err.message) + btn("goto:Code", "Return to Code", "textlink") + "</div>"
  }
}
async function fileFinder() {
  show(
    head("Code", "Go to file") +
      chunk('<input id="filename" placeholder="Search tracked paths" aria-label="File name"><div id="findrows"></div>'),
    true
  )
  const field = $("#filename")
  let request = 0
  field.oninput = async () => {
    const id = ++request
    try {
      const r = await api("source", { base: data.base, query: field.value })
      if (id !== request || !field.isConnected) return
      $("#findrows").innerHTML =
        r.matches.map((name) => browseButton(name, ic("file") + esc(name), "gitrow")).join("") ||
        "<p>No matching files.</p>"
    } catch (err) {
      if (field.isConnected) fail(err)
    }
  }
  field.focus()
  await field.oninput()
}
const status = () =>
  !changes.length
    ? "Empty"
    : progress >= 0
      ? "Running"
      : runs[0]?.edition !== data.edition
        ? "Draft edits"
        : runs[0]?.state === "Passed"
          ? "Passing"
          : "Failed"
function graph() {
  const r = runs[0],
    live = r?.edition === data.edition,
    running = progress >= 0
  const labels = [
    changes.length + " changes",
    changes.length + " recipes",
    running ? "Checking inputs" : live && r.total ? r.reused + " of " + r.total + " reused" : "Waiting",
    !live ? "Pending" : r.ci ? "Checks passed" : "Incomplete",
    live && r.ci ? r.steps.length + " files" : "No release"
  ]
  const nodes = stages
    .map(([n, icon], i) =>
      btn(
        "stage:" + i,
        art(i) +
          `<b>${n}</b><small>${running && i >= progress ? (i === progress ? "Running…" : "Queued") : labels[i]}</small>`,
        "node " + (running ? (i === progress ? "live" : i > progress ? "queued" : "") : "")
      )
    )
    .join("")
  return `<section class="graph ${focusGraph ? "expanded" : ""}">
 <div class="canvas">
 <div class="controls row spread"><div class="row graphname">${ic("workflow", 16)} Production flow</div><div class="row zoom">${tiny("zoomout", "minus", "Zoom out")}${btn("resetZoom", Math.round(zoom * 100) + "%", "zval", "Reset zoom")}${tiny("zoomin", "plus", "Zoom in")}${tiny("expand", focusGraph ? "minimize-2" : "maximize-2", focusGraph ? "Collapse flow" : "Expand flow")}</div></div>
 <div class="viewport"><div class="machine" style="width:${zoom * 100}%">${nodes}
 ${[0, 1, 2, 3].map((i) => `<span class="wire ${running && i === progress - 1 ? "liquid" : ""}" style="left:${(i + 1) * 20}%"><i></i><u></u></span>`).join("")}
 </div></div></div>

 <div class="metrics row">${r ? btn("run:" + r.request, indicator(r.state) + " Run " + short(r.request), "runlink " + r.state) : "No runs yet"}
 <span>${ic("clock-3", 15)}${running ? "In progress" : duration(r?.ms)}</span>
 <span>${ic("repeat-2", 15)}${r?.total ? Math.round((100 * r.reused) / r.total) + "%" : "—"} reused</span>
 <span>${ic("database", 15)}${r?.steps.reduce((sum, s) => sum + (s.bytes || 0), 0).toLocaleString() ?? 0} B</span>
 ${btn("goto:Runs", "View runs " + ic("arrow-right", 14), "textlink")}</div></section>`
}
function rows(items) {
  return (
    '<div class="stacklist">' +
    items
      .map((c) => {
        const when = c.at || data.git.find((g) => c.commits?.includes(g.sha))?.at || data.git[0]?.at
        const icon =
          c.state === "Review"
            ? "circle-dot"
            : c.state === "Failed"
              ? "circle-alert"
              : c.state === "Accepted"
                ? "circle-check"
                : "circle-dashed"
        return btn(
          "change:" + c.id,
          `<span class="track ${c.state}"><i>${ic(icon, 17)}</i></span><span class="id">${code(c)}</span><span class="ctitle">${esc(c.title)}${nav === "Stack" ? "<small>" + esc(c.summary ?? c.output) + "</small>" : ""}</span><span class="revision">r${c.rev}</span><span class="by">${esc(c.author)}</span>${pill(c.state)}<span class="age">${age(when)}</span>${ic("chevron-right", 15)}`,
          "entry"
        )
      })
      .join("") +
    "</div>"
  )
}
function stack(full = false) {
  const filtered = changes.filter((c) => filter === "All" || c.state === filter).slice()
  if (!full) filtered.reverse()
  return `<section class="stack"><div class="row spread stackhead"><div class="row">${full ? "" : "<h2>Change stack</h2>"}<div class="seg">${["Mythical", "Git"].map((m, i) => btn("mode:" + m, inline(i ? "git-commit-horizontal" : "layers", i ? "Git commits" : "Mythical history"), mode === m ? "on" : "")).join("")}</div></div>
 ${mode === "Mythical" ? `<label class="filt">${ic("list-filter", 16)} <select id="filter" aria-label="Filter by status">${["All", "Review", "Accepted", "Failed", "Running", "Draft"].map((x) => `<option value="${x}" ${filter === x ? "selected" : ""}>${x === "All" ? "All statuses" : x === "Review" ? "In review" : x}</option>`).join("")}</select>${ic("chevron-down", 13)}</label>` : "<small>First parent · Read only</small>"}</div>

 ${mode === "Git" ? '<div class="stacklist">' + data.git.map((g) => btn("git:" + g.sha, ic("git-commit-horizontal") + "<code>" + short(g.sha) + "</code><b>" + esc(g.title) + "</b><small>" + age(g.at) + "</small>" + ic("chevron-right"), "gitrow")).join("") + "</div>" : filtered.length ? rows(filtered) : '<div class="empty">' + (changes.length ? "No matching changes. " + btn("all", "Show all", "textlink") : btn("new", "Create your first change", "textlink")) + "</div>"}</section>`
}
function render() {
  document.title = labelFor(nav) + " · " + data.name + " · Smithers"
  if (nav === "Code") {
    viewSeq++
    if (sourceData?.base === data.base && sourceData.path === path) $("#content").innerHTML = sourceView(sourceData)
    else loadSource().catch(fail)
    return
  }
  viewSeq++
  let content = "",
    actions = btn("new", inline("plus", "New change"), "outline")
  if (nav === "Factory") {
    actions += btn(
      "runall",
      inline(progress < 0 ? "play" : "loader-circle", progress < 0 ? "Run factory" : "Running…"),
      "primary"
    )
    content = graph() + stack()
  } else if (nav === "Stack") {
    content = mythIntro(true) + stack(true)
    actions = btn("new", inline("plus", "New change"), "primary")
  } else if (nav === "Agents") {
    actions = btn("mcp", inline("plug", "Connect agent"), "primary")
    const edits = data.revisions.filter((c) => c.author === "Agent").reverse()
    content =
      '<h3>Agent revisions</h3><div class="stacklist">' +
      (edits
        .map((c) =>
          btn(
            "change:" + c.id,
            ic("bot") + "<b>" + esc(c.title) + "</b><small>r" + c.rev + " · " + age(c.at) + "</small>",
            "gitrow"
          )
        )
        .join("") || '<p class="no-files">No changes from the CLI or MCP yet.</p>') +
      "</div><h3>Agent runs</h3>" +
      runList(runs.filter((r) => r.author === "Agent"))
  } else if (nav === "Inbox") {
    actions = ""
    content = outstanding().length
      ? "<h3>Needs your attention</h3>" + rows(outstanding())
      : '<div class="empty">' + ic("check-check", 26) + " You’re all caught up.</div>"
  } else if (nav === "Runs") {
    actions = btn("runall", inline("play", "Run factory"), "primary")
    content = runList(runs)
  } else if (nav === "Files") {
    actions = btn("export", inline("download", "Export stack"), "outline")
    content =
      proofSummary(runs[0]?.edition === data.edition ? runs[0].proof : null) +
      '<h3>Output paths</h3><div class="stacklist">' +
      changes
        .map((c) =>
          btn(
            "file:" + c.id,
            ic("file-code-2") +
              "<b>" +
              esc(c.output) +
              "</b><code>" +
              code(c) +
              " · r" +
              c.rev +
              "</code>" +
              pill(c.state) +
              ic("chevron-right"),
            "gitrow"
          )
        )
        .join("") +
      "</div>"
  } else if (nav === "Knowledge") {
    actions = ""
    content =
      '<h3>What each rule preserves</h3><div class="notes">' +
      changes
        .map((c) =>
          btn(
            "change:" + c.id,
            "<small>" +
              code(c) +
              " / r" +
              c.rev +
              "</small><h3>" +
              esc(c.title) +
              "</h3><p>" +
              esc(c.summary ?? c.contains ?? c.output) +
              "</p>",
            "note"
          )
        )
        .join("") +
      "</div>"
  }
  $("#content").innerHTML =
    `<div class="row pagehead spread"><div class="row"><h1>${nav === "Stack" ? "Change stack" : labelFor(nav)}</h1>${nav === "Factory" ? btn(runs.length ? "run:" + runs[0].request : "goto:Stack", '<i class="dot"></i>' + status(), "buildstate " + status()) : ""}</div><div class="row actions">${actions}</div></div>${content}`
}
function runList(list) {
  return list.length
    ? '<div class="stacklist">' +
        list
          .map((r) =>
            btn(
              "run:" + r.request,
              indicator(r.state) +
                "<code>" +
                short(r.request) +
                "</code><b>" +
                r.state +
                " · " +
                esc(r.author) +
                "</b><span>" +
                duration(r.ms) +
                "</span><small>" +
                (r.reused ?? 0) +
                " reused</small>" +
                ic("chevron-right"),
              "gitrow " + r.state
            )
          )
          .join("") +
        "</div>"
    : '<div class="empty">No runs yet.</div>'
}

const sourceCommit = (sha) =>
  data.github
    ? ext(
        "/commit/" + sha,
        "<code>" + short(sha) + "</code>" + esc(data.git.find((g) => g.sha === sha)?.title ?? "View source commit"),
        "commit"
      )
    : '<div class="commit"><code>' +
      short(sha) +
      "</code>" +
      esc(data.git.find((g) => g.sha === sha)?.title ?? "Source commit") +
      "</div>"
function proofSummary(proof) {
  if (!proof) return ""
  const count = proof.files.reduce((n, f) => n + f.changes.length, 0)
  return (
    '<section class="proof"><h3>' +
    ic("circle-check") +
    " Git tree reproduced</h3>" +
    "<p>Factory generated " +
    count +
    " declaration " +
    (count === 1 ? "block" : "blocks") +
    " across " +
    proof.files.length +
    (proof.files.length === 1 ? " file" : " files") +
    ". All remaining source came from Git.</p><details><summary>Compare tree IDs</summary><pre>Original  " +
    esc(proof.expected) +
    "\nRebuilt   " +
    esc(proof.actual) +
    "</pre>" +
    proof.files.map((f) => "<p><code>" + esc(f.path) + "</code> · " + f.bytes + " bytes</p>").join("") +
    "</details></section>"
  )
}
function change() {
  const c = current(),
    prior = data.revisions.filter((x) => x.id === c.id && x.rev < c.rev).reverse()
  const criteria = c.witness
    ? ["Match " + c.witness, "Resolve every declared path at " + short(data.base)]
    : c.spec.startsWith("emit\n")
      ? ["Generate a nonempty file", ...(c.contains ? ["Include “" + c.contains + "”"] : [])]
      : ["Preserve all input-to-target links"]
  let body = ""
  if (tab === "Spec") {
    body = `<div class="row spread"><h3>Specification</h3>${btn("edit", inline("pencil", "Amend"), "outline mini")}</div>
 <p>${esc(c.summary ?? c.output)}</p><pre class="spec">${esc(c.spec)}</pre>
 <h3>Acceptance criteria</h3>${criteria.map((x) => '<p class="criterion">' + ic("shield-check", 16) + esc(x) + "</p>").join("")}
 <h3>Inputs</h3>${(c.sources ?? []).map((s) => browseButton(s, ic("file-text") + esc(s), "criterion textlink source-input")).join("")}
 ${(c.needs ?? []).map((id) => btn("change:" + id, ic("layers") + "<b>" + esc(changes.find((x) => x.id === id)?.title) + "</b>" + ic("chevron-right"), "gitrow")).join("")}
 ${!c.needs?.length && !c.sources?.length ? "<p>Literal file body</p>" : ""}
 ${c.commits?.length ? "<h3>Linked Git history</h3>" + c.commits.map(sourceCommit).join("") : ""}
 ${prior.length ? "<h3>Previous revisions</h3>" + prior.map((x) => "<details><summary>r" + x.rev + " · " + esc(x.author) + " · " + esc(x.spec.slice(0, 36)) + "</summary><pre>" + esc(x.spec) + "</pre>" + btn("restore:" + x.rev, "Restore as new revision", "outline mini") + "</details>").join("") : ""}`
  } else if (tab === "Output") {
    body =
      "<h3>" +
      esc(c.output) +
      "</h3>" +
      (c.body
        ? "<p>" +
          c.bytes +
          " bytes · SHA-256 " +
          short(c.digest) +
          " · " +
          (c.reused ? "Reused" : "Generated") +
          "</p><pre>" +
          esc(c.body) +
          "</pre>"
        : "<p>Run the factory to produce this revision.</p>")
    if (c.declaration?.text)
      body +=
        "<h3>Rebuilt declaration</h3><p>" +
        esc(c.declaration.path) +
        " · Git blob " +
        esc(short(c.declaration.oid)) +
        '</p><pre class="added">' +
        esc(c.declaration.text.trimEnd().slice(1)) +
        "</pre>"
    if (prior.length)
      body +=
        '<h3>Recipe diff</h3><div class="codeblock"><pre class="removed">− ' +
        esc(prior[0].spec) +
        '</pre><pre class="added">+ ' +
        esc(c.spec) +
        "</pre></div>"
  } else {
    const checks = [...(c.checks ?? [])]
    if (c.seal && runs[0]?.ci) checks.push("Smithers CI //:verify · " + duration(runs[0].ci.ms))
    const decision = data.reviews.find((x) => x.id === c.id && x.seal === c.seal)
    body =
      "<h3>Evidence for r" +
      c.rev +
      "</h3>" +
      checks.map((t) => '<div class="checkrow row">' + ic("circle-check") + esc(t) + "</div>").join("") +
      (c.error || (runs[0]?.edition === data.edition && !runs[0].comparison?.mismatches.length && runs[0]?.error)
        ? '<p class="problem">' + esc(c.error ?? runs[0].error) + "</p>"
        : "") +
      (!checks.length && !c.error ? "<p>No passing checks recorded for this revision.</p>" : "") +
      (decision
        ? "<p>Accepted by " + esc(decision.author) + " · " + new Date(decision.at).toLocaleString() + "</p>"
        : "") +
      (c.declaration?.text && runs[0]?.edition === data.edition ? proofSummary(runs[0]?.proof) : "") +
      (c.seal ? "<h3>Evidence digest</h3><pre>" + c.seal + "</pre>" : "")
  }
  const approve =
    c.state === "Review"
      ? btn("approve:" + c.seal, inline("check", "Accept revision"), "primary")
      : btn("edit", inline("pencil", "Edit rule"), "outline")
  show(
    head("Change " + code(c) + " · Revision " + c.rev, c.title) +
      `<div class="row tabs">${["Spec", "Output", "Checks"].map((x) => btn("tab:" + x, x, tab === x ? "on" : "")).join("")}${pill(c.state)}</div>` +
      chunk(body) +
      foot(btn("runall", inline("refresh-cw", "Rebuild"), c.state === "Review" ? "outline" : "primary") + approve)
  )
}
function edit(add = false) {
  const c = current(),
    literal = add || c.spec.startsWith("emit\n")
  const options =
    !literal &&
    (c.spec.startsWith("collect ")
      ? ["collect direct", "collect transitive", "collect citations"]
      : ["index by path", "index by target"])
  const fields = add
    ? '<label>Title<input id="title" required maxlength="160" placeholder="Document the affected tests"></label><label>Change ID<input id="id" required pattern="[a-z][a-z0-9\\-]{0,47}" placeholder="test-guide"></label><label>Output path<input required id="output" maxlength="200" placeholder="docs/impact.md"></label>'
    : "<h3>" + esc(c.title) + "</h3>"
  const input = literal
    ? '<label>File body<textarea required id="spec" maxlength="8187" placeholder="Use {{impact}} to include the generated module.">' +
      (add ? "" : esc(c.spec.slice(5))) +
      "</textarea></label>"
    : '<label>Rule<select id="spec">' +
      options.map((x) => "<option " + (c.spec === x ? "selected" : "") + ">" + x + "</option>").join("") +
      "</select></label>"
  show(
    head(add ? "New change" : code(c) + " · Revision " + (c.rev + 1), add ? "Draft a change" : "Amend specification") +
      `<form id="editing" data-new="${add}" data-literal="${literal}" data-rev="${c?.rev}"><div class="chunk">
 ${fields + input}
 ${add ? '<label>Required text · optional<input id="contains" maxlength="256"></label>' + btn("example", "Use example", "textlink") : ""}
 <p>${literal ? "Reference earlier changes by ID, such as {{impact}}. " : ""}Saving adds a revision to this workspace. Run the factory to check its output.</p></div>
 <div class="foot row">${btn(add ? "close" : "back", "Cancel", "outline")}<button class="primary">Save draft ${ic("arrow-right")}</button></div></form>`
  )
  $(add ? "#title" : "#spec").focus()
}
function stage(i) {
  const [title, descr, file] = stages[i]
  const go = ["Stack", "Knowledge", "Runs", "Runs", "Files"][i]
  show(
    head("Production flow · 0" + (i + 1), title) +
      chunk(
        '<div class="plate">' + art(i) + "</div><h3>" + file + "</h3><p>" + descr + "</p>" + runList(runs.slice(0, 3))
      ) +
      foot(btn("goto:" + go, "Open " + labelFor(go) + ic("arrow-right"), "primary"))
  )
}
async function runInfo(request) {
  const r = await api("run", { request })
  const stats = [duration(r.ms), r.total ? r.reused + " / " + r.total : "—", short(r.base)]
  const error = r.error ? '<p class="problem">' + esc(r.error) + "</p>" : ""
  const log = r.changes
    .map((c, i) => {
      const step = r.rows?.[i],
        outcome = step?.error
          ? "Failed"
          : step
            ? step.reused
              ? "Reused"
              : "Built"
            : r.state === "Running"
              ? r.change === c.id
                ? r.stage
                : "Queued"
              : "Skipped"
      return btn(
        "detail:" + request + ":" + i,
        ic(step ? (step.error ? "circle-alert" : "circle-check") : "circle-dashed") +
          "<b>" +
          esc(c.output) +
          " · r" +
          c.rev +
          "</b><small>" +
          outcome +
          "</small>" +
          ic("chevron-right"),
        "gitrow " + outcome
      )
    })
    .join("")
  const status =
    r.state === "Running"
      ? '<p id="running" data-request="' + request + '">' + esc(r.stage ?? "Starting") + "…</p>"
      : r.ci
        ? '<div class="checkrow row">' +
          ic("circle-check") +
          "Smithers CI //:verify <small>" +
          duration(r.ci.ms) +
          "</small></div>"
        : ""
  show(
    head("Run " + short(request) + " · " + esc(r.author), r.state) +
      chunk(
        '<div class="runstats">' +
          stats
            .map(
              (v, j) =>
                "<div><small>" + ["Duration", "Reused", "Commit"][j] + "</small><strong>" + v + "</strong></div>"
            )
            .join("") +
          "</div><p>" +
          new Date(r.at).toLocaleString() +
          "</p>" +
          error +
          "<h3>Execution log</h3>" +
          log +
          status +
          proofSummary(r.proof) +
          (r.comparison
            ? "<h3>Git tree mismatch</h3><pre>Original  " +
              esc(r.comparison.expected) +
              "\nRebuilt   " +
              esc(r.comparison.actual) +
              "</pre>"
            : "")
      ) +
      foot(btn("goto:Runs", "All runs", "outline") + btn("runall", inline("play", "Run current stack"), "primary"))
  )
}
async function detail(request, i) {
  const r = await api("run", { request }),
    c = r.changes[i],
    step = r.rows?.[i]
  show(
    head("Run " + short(request) + " · r" + c.rev, c.title) +
      chunk(
        "<h3>Recipe</h3><pre>" +
          esc(c.spec) +
          "</pre><h3>" +
          esc(c.output) +
          "</h3><pre>" +
          esc(step?.body ?? step?.error ?? "No file produced") +
          "</pre>" +
          (step?.digest ? "<h3>SHA-256</h3><pre>" + step.digest + "</pre>" : "")
      ) +
      foot(btn("run:" + request, "Back to run", "outline") + btn("change:" + c.id, "Current change", "primary"))
  )
}
function mcp() {
  const options = tools.filter((t) => t.name.startsWith("factory__"))
  const c = current(),
    sample =
      tool === "factory__create"
        ? {
            id: "guide",
            title: "Explain the impact map",
            spec: "emit\n# Test impact\n" + (c ? "{{" + c.id + "}}" : ""),
            output: "docs/impact.md"
          }
        : tool === "factory__amend" && c
          ? { id: c.id, rev: String(c.rev), spec: c.spec }
          : tool === "factory__rebuild"
            ? { edition: data.edition, request: crypto.randomUUID() }
            : tool === "factory__changes" && c
              ? { key: c.id }
              : {}
  show(
    head("Smithers · Connect agent", "MCP inspector") +
      chunk(`<details><summary>Stdio configuration · copy for your agent</summary><pre id="config">${esc(JSON.stringify(data.config, null, 2))}</pre>${btn("copy:config", inline("copy", "Copy configuration"), "outline")}</details>
 <p>These calls use the live repository. Agents can propose revisions and start runs. Review stays with you.</p>
 <label>Tool<select id="tool">${options.map((t) => "<option " + (t.name === tool ? "selected" : "") + ">" + t.name + "</option>").join("")}</select></label>
 <label>Arguments<textarea spellcheck="false" id="args">${esc(JSON.stringify(sample, null, 2))}</textarea></label>
 <div class="row spread">${btn("tools", "List tools", "outline")}${btn("call", inline("play", "Run locally"), "primary")}</div>
 <div class="row spread"><h3>Response</h3>${tiny("copy:result", "copy", "Copy response")}</div><pre id="result">Ready for a local request.</pre>`),
    true
  )
}
async function rpc(list) {
  const result = $("#result")
  try {
    const r = await rpcCall(
      list ? "tools/list" : "tools/call",
      list ? {} : { name: tool, arguments: JSON.parse($("#args").value) }
    )
    result.textContent = JSON.stringify(
      list ? r.tools.map(({ name, title }) => ({ name, title })) : (r.structuredContent ?? r),
      null,
      2
    )
    await refresh()
  } catch (e) {
    result.textContent = e.message
  }
}
function search() {
  show(
    head("Quick find", "Search workspace") +
      chunk(
        '<input id="find" placeholder="Find a change, file or view" aria-label="Search workspace"><div id="matches"></div>'
      )
  )
  $("#find").oninput = () => {
    const term = $("#find").value.toLowerCase()
    $("#matches").innerHTML =
      [
        ...changes.map((c) => [c.title, "change:" + c.id, code(c) + " " + c.output, c.spec]),
        ...side.map(([n, , label]) => [label, "goto:" + n, "View", n]),
        ["Go to file", "findfile", "Code", "files paths"]
      ]
        .filter(([a, , b, c]) => (a + b + c).toLowerCase().includes(term))
        .map(([a, b, c]) => btn(b, "<b>" + esc(a) + "</b><small>" + esc(c) + "</small>", "gitrow"))
        .join("") || "<p>No results.</p>"
  }
  $("#find").oninput()
  $("#find").focus()
}
async function action(key) {
  const [a, v] = key.split(":")

  if (progress >= 0 && ["runall", "approve"].includes(a)) return alertUser("A build is in progress.")
  if (a === "goto") {
    navigate(v)
  }
  if (a === "mode") {
    mode = v
    remember()
    render()
  }
  if (a === "all") {
    filter = "All"
    render()
  }
  if (a === "fold")
    show(
      head("Smithers", data.name) +
        chunk(
          side.map(([id, icon, label]) => btn("goto:" + id, inline(icon, label), "gitrow")).join("") +
            btn("config", inline("settings", "Settings"), "gitrow")
        )
    )
  if (a === "browse") navigate("Code", decodeURIComponent(v))
  if (a === "commits") navigate("Stack", "", "Git")
  if (a === "findfile") await fileFinder()
  if (a === "intro") {
    introFolded = !introFolded
    const toggle = $(".fold-intro")
    toggle.closest(".myth-intro").classList.toggle("folded", introFolded)
    toggle.setAttribute("aria-expanded", String(!introFolded))
    toggle.title = (introFolded ? "Expand" : "Collapse") + " introduction"
    try {
      localStorage.setItem("factory.introFolded", String(introFolded))
    } catch {
      // Still remember the layout until this tab reloads.
    }
  }
  if (a === "explain") explain()
  if (a === "example-run") await exampleRun()
  if (a === "branch")
    show(
      head("Source", "Pinned revision") +
        chunk(
          "<p>Factory reads committed files from this checkout. Changing your local branch changes the build inputs.</p><pre id='pin'>" +
            data.base +
            "</pre>"
        ) +
        foot(btn("copy:pin", "Copy SHA", "outline") + btn("commits", "Browse commits", "primary"))
    )
  if (a === "clone")
    show(
      head("Code", data.github ? "Clone this repository" : "Local repository") +
        chunk(
          (data.github
            ? '<h3>HTTPS</h3><pre id="clone-url">' +
              esc(data.github) +
              ".git</pre>" +
              btn("copy:clone-url", "Copy URL", "outline")
            : "") +
            '<h3>Local checkout</h3><pre id="local-path">' +
            esc(data.config.mcpServers.smithers.args.at(-1)) +
            "</pre>" +
            btn("copy:local-path", "Copy path", "outline")
        )
    )
  if (a === "theme") {
    const dark = !isDark()
    setAppearance(dark)
    try {
      localStorage.setItem("factory.theme", dark ? "night" : "day")
    } catch {
      // Appearance changes need no persistent storage.
    }
  }
  if (a === "search") search()
  if (a === "close") dialog.close()
  if (a === "new" || a === "edit") edit(a === "new")
  if (a === "tab" || a === "back") {
    tab = v || "Spec"
    change()
  }
  if (a === "change" || a === "file") {
    selected = v
    tab = a === "file" ? "Output" : "Spec"
    change()
  }

  if (a === "example") {
    $("#title").value = "Document affected tests"
    $("#id").value = "guide"
    $("#output").value = "docs/impact.md"
    $("#spec").value =
      "# Test impact\n\n" + (current() ? "{{" + current().id + "}}" : "List affected test targets here.")
    $("#contains").value = "# Test impact"
  }
  if (a === "restore") {
    const prior = data.revisions.find((c) => c.id === selected && c.rev === Number(v))
    await act("amend", { id: selected, rev: String(current().rev), spec: prior.spec })
    await refresh()
    change()
  }
  if (a === "approve") {
    await act("approve", { id: selected, seal: v })
    await refresh()
    dialog.close()
    alertUser("Revision accepted")
  }
  if (a === "stage") stage(+v)
  if (a === "expand") {
    focusGraph = !focusGraph
    render()
  }
  if (["zoomin", "zoomout", "resetZoom"].includes(a)) {
    zoom =
      a === "resetZoom" ? 1 : Math.max(0.7, Math.min(1.6, Math.round((zoom + (a === "zoomin" ? 0.1 : -0.1)) * 10) / 10))
    render()
    let el = $(".viewport")
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2
  }

  if (a === "detail") await detail(v, key.split(":")[2])
  if (a === "run") await runInfo(v)
  if (a === "runall") {
    if (!changes.length) return edit(true)
    await act("rebuild", { edition: data.edition, request: crypto.randomUUID() })
    dialog.close()
    nav = "Factory"
    mode = "Mythical"
    remember()
    await refresh()
    shell()
    window.scrollTo(0, 0)
  }
  if (a === "mcp") mcp()
  if (a === "call" || a === "tools") await rpc(a === "tools")
  if (a === "copy") {
    const el = $("#" + v)
    try {
      await navigator.clipboard.writeText(el.textContent)
      alertUser("Copied")
    } catch {
      getSelection().selectAllChildren(el)
    }
  }
  if (a === "git") {
    const g = data.git.find((x) => x.sha === v)
    const items = changes.filter((c) => c.commits?.includes(v))
    show(
      head("Git · " + short(v), g.title) +
        chunk(
          (data.github ? ext("/commit/" + v, "View on GitHub", "textlink") : "") +
            "<pre>" +
            v +
            "</pre><p>" +
            new Date(g.at).toLocaleString() +
            "</p><h3>Linked changes</h3>" +
            (items.length ? rows(items) : "<p>No changes reference this commit.</p>")
        )
    )
  }
  if (a === "activity") {
    const items = data.revisions.filter((c) => c.author === "Agent").reverse()
    show(
      head("CLI and MCP", "Agent activity") +
        chunk(
          "<h3>Revisions</h3>" +
            (items
              .map((c) =>
                btn(
                  "change:" + c.id,
                  "<b>" + esc(c.title) + "</b><small>r" + c.rev + " · " + age(c.at) + "</small>",
                  "gitrow"
                )
              )
              .join("") || "<p>No agent revisions yet.</p>") +
            "<h3>Runs</h3>" +
            runList(runs.filter((r) => r.author === "Agent"))
        ) +
        foot(btn("mcp", "Inspect MCP tools", "primary"))
    )
  }
  if (a === "export") {
    const ready = status() === "Passing" && !outstanding().length
    const args = data.config.mcpServers.smithers
    const command = [args.command, args.args[0], "export", "factory-output", "--repo", args.args.at(-1)]
      .map((x) => "'" + x.replaceAll("'", "'\\''") + "'")
      .join(" ")
    show(
      head("Verified files", "Export stack") +
        chunk(
          ready
            ? '<p>Run this on the host to write the accepted files, manifest and evidence into a new folder.</p><pre id="cmd">' +
                esc(command) +
                "</pre>"
            : "<p>Run checks and accept every revision before exporting this stack.</p>"
        ) +
        foot(ready ? btn("copy:cmd", "Copy command", "primary") : btn("goto:Inbox", "Review inbox", "primary"))
    )
  }
  if (a === "about" || a === "config")
    show(
      head("Smithers · Local workspace", "Settings") +
        chunk(
          "<h3>" +
            esc(data.name) +
            "</h3><p>Factory reads committed Git files. Drafts, reviews and run evidence stay in this worktree’s Git directory.</p><pre>" +
            data.base +
            "</pre><h3>Stack edition</h3><pre>" +
            data.edition +
            "</pre><h3>Shortcuts</h3><p>⌘ K to search · Esc to dismiss</p>" +
            appearanceButton()
        ) +
        foot(btn("close", "Done", "primary"))
    )
}
const fail = (e) => {
  alertUser(e.message)
  if (dialog.open) {
    let el = $("#notice")
    if (!el) {
      el = document.createElement("p")
      el.id = "notice"
      el.className = "problem"
      dialog.querySelector(".dh").append(el)
    }
    el.textContent = e.message
    dialog.scrollTop = 0
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-do]")
  if (b) action(b.dataset.do).catch(fail)
  if (e.target === dialog && e.clientX < dialog.getBoundingClientRect().left) dialog.close()
})
document.addEventListener("change", (e) => {
  if (e.target.id === "filter") {
    filter = e.target.value
    render()
  }
  if (e.target.id === "tool") {
    tool = e.target.value
    mcp()
  }
})
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !$("#editing")) {
    e.preventDefault()
    search()
  }
  if (!dialog.open && !e.metaKey && !e.ctrlKey && !e.altKey && !e.target.matches("input,textarea,select")) {
    if (e.key === "/") {
      e.preventDefault()
      search()
    }
    if (e.key === "t") {
      e.preventDefault()
      fileFinder().catch(fail)
    }
  }
  if (e.key === "Enter" && e.target.id === "filename") $("#findrows button")?.click()
  if (e.key === "Enter" && e.target.id === "find") $("#matches button")?.click()
})

document.addEventListener("submit", async (e) => {
  e.preventDefault()
  const form = e.target.dataset
  const add = form.new === "true"
  const spec = (form.literal === "true" ? "emit\n" : "") + $("#spec").value
  const id = add ? $("#id").value : selected
  const fields = add
    ? { id, title: $("#title").value.trim(), output: $("#output").value, spec }
    : { id, rev: form.rev, spec }
  if (add && $("#contains").value) fields.contains = $("#contains").value
  try {
    await act(add ? "create" : "amend", fields)
    await refresh()
    selected = id
    tab = "Spec"
    mode = "Mythical"
    filter = "All"
    remember()
    shell()
    change()
  } catch (e) {
    fail(e)
  }
})
function schedulePoll() {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(poll, progress >= 0 ? 480 : 5000)
}
async function poll() {
  try {
    if (!document.hidden) await refresh()
  } catch (e) {
    fail(e)
  }
  schedulePoll()
}
async function start() {
  locationView()
  tools = (await rpcCall("tools/list")).tools
  await refresh()
  schedulePoll()
}
start().catch(fail)
