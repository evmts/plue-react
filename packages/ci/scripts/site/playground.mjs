import { readFileSync } from "node:fs"
import { paperExamples, paperSample } from "./playground-paper.mjs"
import { build as bundle } from "esbuild"
import { join } from "node:path"
import { asset, illustrations, renderView, layers, sheet } from "./shell.mjs"
import { bringYourOwnAgent, cloudSection, copyPrompt, editExample, packageExample, promptActions } from "./components.mjs"
import { comparisons, earlyPercent, repositoryStyles, schedules } from "./measurements.mjs"
import { inquiry, invitation } from "./inquiry.mjs"
import { renderStatus } from "./status.ts"
import { probes } from "../../../../apps/ci-site/checks.ts"
import { snapshot } from "../../../../apps/ci-site/status.ts"
import { field, submit } from "./controls.mjs"

const source = "https://github.com/smithersai/smithers/blob/main/"
const site = "packages/ci/scripts/site/"

// Bundle the same deterministic stream as the run viewer's browser test.
// No account, server, or live poll is involved in a preview.
async function viewer() {
  const result = await bundle({
    entryPoints: [join(import.meta.dirname, "../../../../apps/sh/test/ci/example.ts")],
    bundle: true, minify: true, write: false, outdir: "dist",
    define: { "import.meta.env.SH_CLOUD_SALES": "undefined" },
    loader: { ".svg": "dataurl", ".woff2": "dataurl", ".txt": "dataurl" }
  })
  const file = extension => result.outputFiles.find(item => item.path.endsWith(extension)).text
  return { js: file(".js"), css: file(".css") }
}

function controls(h) {
  return h.div.class("sample-controls").children(
    field(h, "email", "Work email", "email", 254),
    h.div.class("send").children(submit(h, "Send inquiry →"),
      h.button.class("action").attr("type", "reset").children("Clear"))
  )
}

function foundations(h) {
  const roles = ["paper", "surface", "wash", "line", "rule", "ink", "lead", "muted", "green", "soft", "fill", "focus", "ran", "run", "bad", "warning"]
  const sizes = ["space-1", "space-2", "space-3", "space-4", "space-5", "space-6", "r-1", "r-2", "r-3", "r-full"]
  const token = (name, property) => h.button.attr("type", "button").attr("data-token", "--" + name).children(
    h.i.attr("style", property + ":var(--" + name + ")"), h.code.children("--" + name), h.small.children("")
  )
  return h.div.class("tokens").children(
    h.h2.children("Color"),
    h.div.children(...roles.map(name => token(name, "background"))),
    h.h2.children("Spacing & radius"),
    h.div.children(...sizes.map(name => token(name, name.startsWith("r-") ? "border-radius" : "width"))),
    h.h2.children("Type"),
    h.p.children("Geist · CI that optimizes itself to your codebase."),
    h.code.children("Geist Mono · src/cart.test.ts")
  )
}

function catalog(prompt) {
  return [
    { id: "checks", title: "Affected checks", group: "CI components", icon: "nodes",
      help: "Choose a file to see which tests run and which results can be reused.",
      view: editExample, script: "circuit", usage: "editExample(h)" },
    { id: "run", title: "Run viewer", group: "CI components", icon: "play",
      help: "Select a check to inspect its dependencies. Press Escape to follow the example run.",
      variants: { Running: "at=7", Passed: "at=11", Failed: "failure&at=9", Replay: "" },
      file: "apps/sh/src/ui/CiPage.ts", usage: "mountCi(root, Stream.make(run))" },
    { id: "schedule", title: "Job timeline", group: "CI components", icon: "timeline",
      help: "Switch to Fail fast and focus a job to trace its finish time across both schedules.",
      view: schedules, surface: "charts", script: "inspect", file: "measurements.mjs", usage: "schedules(h)" },
    { id: "benchmark", title: "Benchmarks", group: "CI components", icon: "chart",
      help: "Compare simulated waits by repository and worker count using the published replay.",
      view: comparisons, surface: "charts", file: "measurements.mjs", usage: "comparisons(h)" },
    { id: "replay", title: "Replay report", group: "CI components", icon: "form",
      help: "Inspect the offline report for an example repository. Compare timings, mismatches and skipped work.",
      file: "packages/ci/src/report/Html.vibe", usage: "html(report)" },
    { id: "status", title: "Service status", group: "CI components", icon: "pulse",
      help: "Sample availability data. Switch between complete, failed and missing checks.",
      variants: { Passing: "passing", Degraded: "degraded", Unknown: "unknown" },
      file: "status.ts", usage: "await renderStatus(snapshot)" },
    ...paperExamples,
    { id: "prompt", title: "Prompt actions", group: "Interface", icon: "copy",
      help: "Preview or copy the current onboarding prompt. The guide uses a compact panel.",
      variants: { Homepage: "home", Guide: "guide" }, script: "copy",
      view: (h, mode) => mode === "home" ? promptActions(h, prompt)
        : h.div.class("docs").children(copyPrompt(h, "sample", prompt)),
      usage: "promptActions(h, promptText)", guideUsage: 'copyPrompt(h, "sample", promptText)' },
    { id: "code", title: "Code examples", group: "Interface", icon: "code",
      help: "Choose a target to pause the rotation and read its PACKAGE.ts definition.",
      view: packageExample, script: "examples", usage: "packageExample(h)" },
    { id: "agents", title: "Agent chips", group: "Interface", icon: "tag",
      help: "Check icon contrast and wrapping across the supported agents.",
      view: bringYourOwnAgent, usage: "bringYourOwnAgent(h)" },
    { id: "cloud", title: "Cloud invitation", group: "Interface", icon: "table",
      help: "Check the invitation and documentation links for hosted CI.",
      view: cloudSection, usage: "cloudSection(h)" },
    { id: "controls", title: "Buttons & fields", group: "Interface", icon: "field",
      help: "Try native email validation, reset the field or inspect the busy and error states.",
      variants: { Default: "", Busy: "busy", Invalid: "invalid" },
      view: controls, file: "controls.mjs", usage: 'field(h, "email", "Work email", "email", 254)\nsubmit(h, "Send inquiry →")' },
    { id: "forms", title: "Forms", group: "Interface", icon: "form",
      help: "Try the form with sample values. Submissions stay in this preview.",
      variants: { Contact: "contact", Invitation: "invite" }, surface: "forms", file: "inquiry.mjs",
      view: (h, mode) => mode === "invite" ? invitation(h) : inquiry(h), usage: "inquiry(h)", inviteUsage: "invitation(h)" },
    { id: "tokens", title: "Design tokens", group: "Foundations", icon: "palette",
      help: "Select a token to copy its CSS variable. Values follow the preview theme.",
      variants: { Product: "home", Guide: "guide" }, view: foundations, file: "packages/ci/src/report/Theme.ts",
      usage: "color: var(--ink);\nbackground: var(--surface);\nborder-radius: var(--r-2);" }
  ]
}

async function sample(item, value) {
  if (item.surface === "paper") return paperSample(item, value)
  if (item.id === "run") return { body: '<div id="root"></div>', surface: "run" }
  if (item.id === "replay") {
    await import("vibelang/register")
    const { html } = await import("../../src/report/Html.vibe")
    const report = JSON.parse(asset("../../test/fixtures/replay-report.example.json"))
    return { document: html(report) }
  }
  if (item.id === "status") {
    const at = Date.UTC(2026, 11, 17)
    const checks = probes.map((name, i) => ({
      name, ok: Number(value === "passing" || name !== "cloud API"), ms: 32 + 17 * i
    }))
    return { document: await renderStatus(snapshot(value === "unknown" ? null : { at, checks }, at)) }
  }
  const html = await renderView("CISample", h => {
    const content = item.view(h, value)
    if (item.id === "forms") return content
    return h.main.class("specimen").children(item.id === "controls" ? h.form.children(content) : content)
  })
  return { body: illustrations(html, earlyPercent), surface: item.surface ?? (value === "guide" ? "guide" : "home") }
}

const paths = {
  nodes: "M3 4h6v6H3zM15 14h6v6h-6zM9 7h7v7M6 10v7h9",
  play: "M5 3l15 9-15 9z", timeline: "M3 5h8M7 10h14M3 15h12M12 20h9",
  chart: "M4 20v-6M12 20V4M20 20V9", pulse: "M2 12h5l3-9 4 18 3-9h5",
  copy: "M8 8h13v13H8zM4 16H3V3h13v1", code: "m7 7-5 5 5 5m10-10 5 5-5 5m-4-13-3 16",
  tag: "M3 3h9l10 10-9 9L3 12zM8 8h.1", table: "M3 4h18v16H3zM3 10h18M10 10v10",
  field: "M2 6h20v12H2zM7 10v4", form: "M5 3h14v18H5zM9 8h6M9 12h6M9 16h3",
  palette: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  reset: "M4 10a8 8 0 1 1 2 8M4 4v6h6", expand: "M3 9V3h6m6 0h6v6m0 6v6h-6M9 21H3v-6",
  fit: "M2 4h20v13H2zM8 21h8m-4-4v4", tablet: "M5 2h14v20H5zM11 18h2", phone: "M7 2h10v20H7zM11 18h2",
  link: "M9 15l6-6m-5-2 3-3a5 5 0 0 1 7 7l-3 3m-3 3-3 3a5 5 0 0 1-7-7l3-3"
}

function shell(h, items) {
  const icon = name => h.svg.attr("viewBox", "0 0 24 24").attr("aria-hidden", "true").children(h.path.attr("d", paths[name]))
  const button = (id, name, glyph, label = "") => h.button.attr("type", "button").attr("id", id)
    .attr("title", name).attr("aria-label", name).children(icon(glyph), label)
  const groups = [...new Set(items.map(item => item.group))]
  return h.div.class("layout").children(
    h.header.children(
      h.a.class("brand").attr("href", "https://ci.smithers.sh/").attr("aria-label", "Smithers CI").children("{{mark}}", h.b("CI")),
      h.span("Component playground"), button("share", "Copy link", "link", "Copy link")
    ),
    h.aside.children(
      h.label.class("search").children(icon("search"), h.input.attr("type", "search").attr("placeholder", "Find a component")
        .attr("aria-label", "Find a component"), h.kbd("/")),
      h.nav.attr("aria-label", "Components").children(...groups.map(group => h.section.children(
        h.h2(group), ...items.filter(item => item.group === group).map(item =>
          h.a.attr("href", "#" + item.id).children(icon(item.icon), item.title))
      ))),
      h.p.attr("id", "empty").attr("hidden", "").children("No matches. Try “run” or clear the search.")
    ),
    h.main.children(
      h.div.class("intro").children(h.h1.attr("tabindex", "-1").children("Component playground"), h.p.attr("id", "help").children("")),
      h.div.class("bench").children(
        h.div.class("toolbar").children(
          h.div.class("devices").attr("role", "group").attr("aria-label", "Preview width").children(
            button("fit", "Fit available width", "fit"), button("tablet", "Tablet, 768 pixels", "tablet"), button("phone", "Phone, 390 pixels", "phone")),
          h.output.attr("id", "width").attr("aria-live", "off").children(""),
          h.select.attr("id", "variant").attr("aria-label", "Example state").children(),
          h.select.attr("id", "theme").attr("aria-label", "Preview theme").children(
            ...["System", "Light", "Dark"].map(name => h.option.attr("value", name.toLowerCase()).children(name))),
          button("reset", "Reset example", "reset"), button("expand", "Expand preview", "expand")
        ),
        h.div.class("canvas").children(h.iframe.attr("title", "Component preview").children(""))
      ),
      h.div.attr("id", "props").attr("hidden", "").children(
        h.label.children("Field label", h.input.attr("id", "field-label").attr("maxlength", "80")),
        h.label.children("Button label", h.input.attr("id", "button-label").attr("maxlength", "80"))
      ),
      h.div.class("usage").children(
        h.div.children(h.h2("Usage"), h.a.attr("id", "source").attr("target", "_blank").attr("rel", "noopener").children("Source ↗"),
          button("copy", "Copy code", "copy", "Copy code")),
        h.pre.children(h.code.attr("id", "snippet").children(""))
      ),
      h.div.attr("role", "status").attr("id", "notice").children("")
    )
  )
}

export async function playground(prompt, generated) {
  const items = catalog(prompt)
  const examples = {}
  for (const item of items) {
    const file = item.file ?? "components.mjs"
    const href = source + (file.includes("/") ? file : site + file)
    const states = []
    for (const [label, value] of Object.entries(item.variants ?? { Default: "" })) {
      states.push({ label, value, usage: item[value + "Usage"] ?? item.usage, ...await sample(item, value) })
    }
    examples[item.id] = { title: item.title, help: item.help, href, states, js: item.script ? asset(item.script + ".js") : "" }
  }
  const sheets = Object.fromEntries([...new Set(Object.values(layers).flat())].map(name => [name, sheet(name)]))
  sheets["instrument.css"] += "\n" + repositoryStyles
  const { fonts, tokens, ...styles } = sheets
  styles.paper = readFileSync(new URL(import.meta.resolve("@smthrs/ui/design.css")), "utf8")
  const data = JSON.stringify({ examples, layers: { ...layers, paper: ["fonts", "paper"] }, styles, viewer: await viewer(), samples: asset("samples.css") })
    .replaceAll("<", "\\u003c")
  const html = await renderView("CIPlayground", h => shell(h, items))
  return `<!doctype html>
${generated}
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Smithers CI · Component playground</title>
<link rel="canonical" href="https://ci.smithers.sh/playground">
<style id="fonts">${fonts}</style><style id="tokens">${tokens}</style><style>${asset("playground.css")}</style></head>
<body class="lab">${illustrations(html)}
<noscript>Enable scripting to interact with these examples.</noscript>
<script type="application/json" id="catalog">${data}</script>
<script>${asset("playground.js")}</script></body></html>`
}
