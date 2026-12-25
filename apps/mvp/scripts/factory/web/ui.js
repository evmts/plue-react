import { art } from "./art.js"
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
  nav = "Factory",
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
  history.replaceState(null, "", "/")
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
  ["Factory", "workflow"],
  ["Stack", "layers-3"],
  ["Runs", "activity"],
  ["Files", "folder-closed"],
  ["Knowledge", "book-open"]
]
function navRow(name, n, extra = "") {
  return btn("goto:" + name, ic(n, 17) + name + extra, "navrow " + (nav === name ? "chosen" : ""))
}
function shell() {
  const count = outstanding().length
  const logo = $("#logo").innerHTML
  app.innerHTML = `
 <aside id="sidebar">
 <div class="brand">${btn("goto:Factory", logo, "logotype", "Smithers home")}${tiny("fold", "panel-left", "Toggle sidebar")}</div>
 <div class="sidebody">
 ${btn("search", inline("search", "Search") + "<kbd>⌘ K</kbd>", "navrow")}
 ${navRow("Inbox", "inbox", count ? "<em>" + count + "</em>" : "")}
 <div class="over section">Repository</div>
 ${side.map((x) => navRow(...x)).join("")}
 <div class="over section">Agents</div>
 ${btn("activity", '<span class="avatar violet">' + ic("terminal", 14) + "</span>Agent activity", "navrow agent")}
 ${btn("mcp", inline("plug", "MCP tools"), "navrow")}
 </div>
 <div class="sidefooter">
 ${btn("config", inline("settings-2", "Settings"), "navrow")}
 <div class="identity row"><span class="wc">R</span><div><b>Reviewer</b><small>Local workspace</small></div>${tiny("theme", document.body.classList.contains("night") ? "sun" : "moon", "Toggle theme")}</div>
 </div></aside>
 <button class="scrim" data-do="fold" aria-label="Hide navigation"></button>
 <main><header class="top row"><div class="row crumbs">${tiny("fold", "panel-left", "Open navigation")}${ic("box", 18)}${data.name.includes("/") ? '<span class="org">' + esc(data.name.split("/")[0]) + '</span><span class="slash">/</span>' : ""}<b>${esc(data.name.split("/").at(-1))}</b><span class="branch">${ic("git-branch", 14)} ${short(data.base)}</span></div>
 <div class="row topRight">${btn("about", '<i class="dot"></i> Local', "preview")}${btn("mcp", ic("plug", 15) + "<span>Connect agent</span>", "outline connect", "Connect agent")}</div></header>
 <div id="content"></div></main>`
  render()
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
          `<span class="track ${c.state}"><i>${ic(icon, 17)}</i></span><span class="id">${code(c)}</span><span class="ctitle">${esc(c.title)}</span><span class="revision">r${c.rev}</span><span class="by">${esc(c.author)}</span>${pill(c.state)}<span class="age">${age(when)}</span>${ic("chevron-right", 15)}`,
          "entry"
        )
      })
      .join("") +
    "</div>"
  )
}
function stack(full = false) {
  const filtered = changes
    .filter((c) => filter === "All" || c.state === filter)
    .slice()
    .reverse()
  return `<section class="stack"><div class="row spread stackhead"><div class="row">${full ? "" : "<h2>Change stack</h2>"}<div class="seg">${["Mythical", "Git"].map((m, i) => btn("mode:" + m, inline(i ? "git-commit-horizontal" : "layers", m), mode === m ? "on" : "")).join("")}</div></div>
 ${mode === "Mythical" ? `<label class="filt">${ic("list-filter", 16)} <select id="filter" aria-label="Filter by status">${["All", "Review", "Accepted", "Failed", "Running", "Draft"].map((x) => `<option value="${x}" ${filter === x ? "selected" : ""}>${x === "All" ? "All statuses" : x === "Review" ? "In review" : x}</option>`).join("")}</select>${ic("chevron-down", 13)}</label>` : "<small>First parent · Read only</small>"}</div>

 ${mode === "Git" ? '<div class="stacklist">' + data.git.map((g) => btn("git:" + g.sha, ic("git-commit-horizontal") + "<code>" + short(g.sha) + "</code><b>" + esc(g.title) + "</b><small>" + age(g.at) + "</small>" + ic("chevron-right"), "gitrow")).join("") + "</div>" : filtered.length ? rows(filtered) : '<div class="empty">' + (changes.length ? "No matching changes. " + btn("all", "Show all", "textlink") : btn("new", "Create your first change", "textlink")) + "</div>"}</section>`
}
function render() {
  document.title = nav + " · Smithers"
  let content = "",
    actions = btn("new", inline("plus", "New change"), "outline")
  if (nav === "Factory") {
    actions += btn(
      "runall",
      inline(progress < 0 ? "play" : "loader-circle", progress < 0 ? "Run factory" : "Running…"),
      "primary"
    )
    content = graph() + stack()
  } else if (nav === "Stack") content = stack(true)
  else if (nav === "Inbox") {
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
    `<div class="row pagehead spread"><div class="row"><h1>${nav}</h1>${nav === "Factory" ? btn(runs.length ? "run:" + runs[0].request : "goto:Stack", '<i class="dot"></i>' + status(), "buildstate " + status()) : ""}</div><div class="row actions">${actions}</div></div>${content}`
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
  '<div class="commit"><code>' +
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
 <h3>Inputs</h3>${(c.sources ?? []).map((s) => '<p class="criterion">' + ic("file-text") + esc(s) + "</p>").join("")}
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
      foot(btn("goto:" + go, "Open " + go + ic("arrow-right"), "primary"))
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
        ...side.map(([n]) => [n, "goto:" + n, "View", ""])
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
    dialog.close()
    nav = v
    filter = "All"
    document.body.classList.remove("menu")
    shell()
    window.scrollTo(0, 0)
  }
  if (a === "mode") {
    mode = v
    render()
  }
  if (a === "all") {
    filter = "All"
    render()
  }
  if (a === "fold") document.body.classList.toggle(innerWidth <= 870 ? "menu" : "folded")
  if (a === "theme") {
    document.body.classList.toggle("night")
    shell()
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
            btn("theme", inline("sun", "Toggle appearance"), "outline")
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
  if (e.key === "Escape") document.body.classList.remove("menu")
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
  tools = (await rpcCall("tools/list")).tools
  await refresh()
  schedulePoll()
}
start().catch(fail)
