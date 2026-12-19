import { paperTokens } from "../../packages/smithers/ui/src/design/tokens.ts"
import { mark, plates } from "./plates.mjs"
import { execFileSync } from "node:child_process"
import { parsePage, siteBody } from "../site/scripts/sync-app-docs.mjs"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asset, renderView, typography } from "../../packages/ci/scripts/site/shell.mjs"

const repo = "https://github.com/smithersai/smithers"
const docs = "#docs"
const starter = repo + "/blob/main/.agents/skills/smithers-factory"
const apron = "https://github.com/smithersai/apron-client-factory"
const dashboard = "https://factory.smithers.sh/smithersai/vibelang/-/factory"
const lead =
  "Smithers Factory builds your app from prompts you keep in Git. Edit one and Smithers reuses every file whose inputs stayed the same. You can rebuild a saved version without calling a model."
const prompt = `Read ${starter}/SKILL.md and ${starter}/assets/starter.vibe.

Help me build one feature in this repo with Smithers Factory. Ask me what should happen and how to test it. Show me the prompt for each step, the files it reads and the file it writes.

Build a local example, replay it in an empty folder and change one requirement. Show me which files changed, which came from the cache and whether the tests passed. Keep private data and hidden tests out of prompts. Ask before using paid models, publishing or writing outside this repo.`
const commands = `git clone ${apron}.git
cd apron-client-factory
bun run prepare:factory
node factory/choose.mjs --inbox mentions --out .vibe/mine.json
node factory/generate.mjs --product .vibe/mine.json --plan
node factory/generate.mjs --product .vibe/mine.json --build --preview`

// From recorded Apron authoring runs.
const source = apron + "/blob/c5ea0859e6a79747bf8cd3bc4fbcc0657829b8d1/factory/authoring.json"
function button(h, id, label, primary = false) {
  const control = primary
    ? h.button.class("sui-button sui-button-solid").attr("data-slot", "button")
    : h.button
  return control
    .attr("type", "button")
    .attr("data-copy-target", id)
    .attr("hidden", "")
    .children("{{copy}}", h.span.attr("aria-live", "polite").children(label))
}

const action = `AgentFiles.make({
  name: "relay/inbox",
  reads: ["src/types.vibe", "docs/inbox.md", "test/inbox.vibe"],
  writes: ["src/inbox.vibe"],
  prompt: "Show unread mentions first. Keep each group in time order.",
  seat: AgentFiles.route(seats, "implementation"),
  system: ["Use only mounted inputs. Write only the declared output."],
})`

// Each choice describes a completed run. File order matches Apron's manifest.
// The seven declarations and their direct inputs in the same revision as authoring.json.
const workflow = source.replace("authoring.json", "ApronFactory.vibe")
const dependencies = [[], [0], [0, 1], [0, 1], [0, 1], [0, 1], [0, 1, 2, 3, 4, 5]]
const files = ["architecture", "contracts", "reducer", "inbox", "composer", "workflow", "integration"]
const cases = [
  {
    id: "mentions",
    label: "Inbox order",
    changed: [3, 6],
    title: "“Put messages that mention me first.”",
    result:
      "Only the inbox reads this rule. Smithers rewrote the inbox and the file that connects it to the app. It restored the other five files byte for byte.",
    status: "Desktop checks passed"
  },
  {
    id: "language",
    label: "Swift → Rust",
    changed: [1, 2, 3, 4, 5, 6],
    title: "“Write the same client in Rust.”",
    result:
      "Only the architecture document carried over. The new code compiled, but both clients mishandled room updates.",
    status: "6 of 30 protocol tests failed"
  },
  {
    id: "fix",
    label: "Undo fix",
    changed: [2, 6],
    title: "“Replace the list of resolved messages.”",
    result:
      "We clarified Undo and batched updates in the reducer prompt. The same edit fixed both clients. Each regenerated two files.",
    status: "30 of 30 protocol tests passed"
  },
  {
    id: "replay",
    label: "Replay",
    changed: [],
    title: "Rebuild the Swift client from an empty folder.",
    result:
      "Every input matches a saved run. Smithers verifies and restores the exact files, then Apron compiles the app and reruns the tests.",
    status: "0 model calls"
  }
]

function stepGraph(h) {
  const step = i => {
    const action = i ? files[i] : "spec"
    return h.details.class("step layer" + i).attr("name", "factory-step").children(
      h.summary.children(
        h.b.children(files[i]),
        h.span.class("generated").children("Generated"),
        h.span.class("cached").children("Cached")
      ),
      h.div.class("step-info").children(
        h.code.children("ApronFactory/" + action),
        h.p.children("Reads " + (dependencies[i].map(index => files[index]).join(", ") || "the product brief")),
        h.p.children("Writes ", i
          ? h.span.children("src/" + files[i], h.span.class("swift").children(".swift"), h.span.class("rust").children(".rs"))
          : "spec/architecture.md")
      )
    )
  }
  return h.div.class("step-graph").children(
    h.div.class("eyeline").children(h.span.children("Saved workflow"), h.a.attr("href", workflow).children("Source ↗")),
    step(0), step(1),
    h.div.class("parallel").children(
      h.span.children("In parallel"),
      ...[2, 3, 4, 5].map(step)
    ),
    step(6),
    h.p.children("Select a step to inspect its inputs and output.")
  )
}

function comparison(h) {
  return h.section
    .class("comparison")
    .attr("aria-label", "Apron Relay recorded runs")
    .children(
      h.div
        .class("visual")
        .children(
          stepGraph(h)
        ),
      h.div
        .class("controls")
        .attr("id", "example")
        .children(
          h.div
            .class("eyeline")
            .children(
              h.span.children("Apron Relay · Saved runs"),
              h.a.attr("href", source).children("Run records ↗")
            ),
          h.div
            .class("choices")
            .attr("role", "radiogroup")
            .attr("aria-label", "Compare recorded changes to the Apron client")
            .children(
              ...cases.map(({ id, label }, i) => {
                const radio = h.input.attr("type", "radio").attr("name", "change").attr("value", id)
                return h.label.children(i ? radio : radio.attr("checked", ""), h.span.children(label))
              })
            ),
          // Direct links also select a run when scripting is unavailable.
          h.div.class("choices permalinks").children(
            ...cases.map(({ id, label }) =>
              h.a
                .attr("id", "run-" + id)
                .attr("href", "#run-" + id)
                .children(h.span.children(label))
            )
          ),
          h.div
            .class("reports")
            .attr("aria-live", "polite")
            .attr("aria-atomic", "true")
            .children(
              ...cases.map(({ id, changed, title, result, status }) =>
                h.div
                  .class("report " + id)
                  .children(
                    h.h2.children(title),
                    h.p.children(result),
                    h.div
                      .class("score")
                      .children(
                        h.b.class("sui-badge sui-badge-success")
                          .attr("data-slot", "badge")
                          .children(7 - changed.length + " cached"),
                        h.span.children(status)
                      ),
                    h.span
                      .class("sr")
                      .children(
                        ...files.map((file, i) =>
                          h.span.children(
                            file +
                              (i ? (id === "language" || id === "fix" ? ".rs" : ".swift") : ".md") +
                              (changed.includes(i) ? " generated. " : " cached. ")
                          )
                        )
                      )
                  )
              )
            )
        ),
      h.details.class("drawing").children(
        h.summary.children("View the seven output files"),
        "{{plates}}",
        h.div.class("legend").children(h.span.children("Generated"), h.span.children("Cached"))
      )
    )
}

// Derive the highlighting and the accessible description from the same set.
function plateStyles() {
  return cases
    .map(({ id, changed }) => {
      const current = `:is(.comparison:not(:has(.permalinks :target)):has(input[value="${id}"]:checked), .comparison:has(.permalinks #run-${id}:target)) `
      const active = changed.map((i) => ".layer" + i).join(", ")
      return (
        current +
        "." +
        id +
        "{display:block}" +
        (active
          ? current + ":is(" + active + "){--stock:var(--signal);--generated:inline;--cached:none;color:var(--accent);font-weight:640}"
          : "") +
        (id === "language" || id === "fix"
          ? current + ".swift{display:none}" + current + ".rust{display:inline}"
          : "")
      )
    })
    .join("\n")
}

function snippet(h, name, id, text) {
  return h.div
    .class("snippet")
    .children(
      h.div
        .class("bar prompt")
        .children(h.b.children(name), button(h, id, id === "action" ? "Copy code" : "Copy commands")),
      h.pre.children(h.code.attr("id", id).attr("translate", "no").children(text))
    )
}

function view(h) {
  return h.div.class("page").children(
    h.a.class("skip home-only").attr("href", "#main").children("Skip to content"),
    h.a.class("skip docs-only").attr("href", docs).children("Skip to content"),
    h.header.children(
      h.a
        .class("brand")
        .attr("href", "#main")
        .attr("aria-label", "Smithers Factory home")
        .children("{{mark}}", h.span.attr("translate", "no").children("Smithers Factory")),
      h.nav
        .attr("aria-label", "Resources")
        .children(
          h.a.class("home-only").attr("href", docs).children("Documentation"),
          h.a.class("docs-only").attr("href", "#main").children("Home"),
          h.a.attr("href", "#try").children("Run locally"),
          h.a.attr("href", repo).children("GitHub ↗")
        )
    ),
    h.main
      .attr("id", "main")
      .attr("tabindex", "-1")
      .children(
        h.div
          .class("front")
          .children(
            h.div
              .class("opening")
              .children(
                h.h1.children("Edit the ", h.em.children("prompt"), " that wrote the code."),
                h.p.class("lead").children("Smithers Factory builds apps from prompts in Git. Choose a saved Apron change to see which files Smithers generated and which it reused. No model calls run here."),
                h.div
                  .class("links prompt")
                  .children(
                    button(h, "prompt", "Copy skill prompt", true),
                    h.a
                      .class("preview-link")
                      .attr("href", docs)
                      .children("Read the guide", h.span.children("→")),
                    h.a.attr("href", "#start").children("View skill ↓")
                  )
              ),
            comparison(h)
          ),
        h.section
          .class("story")
          .attr("id", "why")
          .children(
            h.div
              .class("margin")
              .children(h.span.children("Swift and Rust"), h.a.attr("href", apron).children("Apron Relay ↗")),
            h.div
              .class("narrative")
              .children(
                h.h2.children("How one edit fixed two clients"),
                h.p.children(
                  "We built the core of a chat app in Swift, then asked for the same app in Rust. Both compiled. Each failed 6 of 30 protocol tests."
                ),
                h.p.children(
                  "A single room update can carry several changes. We’d left that out of the instructions. Rust also got Undo wrong. It kept old messages marked as resolved even after they’d been taken off the list."
                ),
                h.blockquote.children(
                  "Apply every change in a room update. When the host sends a list of resolved messages, replace the previous list."
                ),
                h.p.children(
                  "We added those two rules to the shared prompt. Smithers regenerated the reducer and integration in each language. Both versions passed all 30 protocol cases. We never touched the generated code."
                ),
                h.a.attr("href", "#docs-fix").children("See the test results and token counts →")
              )
          ),
        h.section
          .class("split")
          .attr("id", "guide")
          .children(
            h.div.children(
              h.h2.children("Why the composer stayed the same"),
              h.p.children(
                "Each prompt names the files it reads and the file it writes. The composer never reads the inbox rules. Even a long rewrite of those rules leaves the composer’s inputs unchanged."
              ),
              h.a.attr("href", starter + "/assets/starter.vibe").children("See the full VibeLang example ↗")
            ),
            snippet(h, "Inbox step · VibeLang", "action", action)
          ),
        h.section
          .class("split")
          .attr("id", "try")
          .children(
            h.div.children(
              h.h2.children("Replay Apron Relay"),
              h.p.children(
                "Both inbox orders are now on file. You can restore the Swift source, build the Mac app and capture eight previews without a model call."
              ),
              h.p
                .class("fine")
                .children(
                  "Apple Silicon, macOS 14 or later, Node 24, Bun and Xcode Command Line Tools. Setup downloads dependencies."
                ),
              h.a.attr("href", apron).children("Open the example repository ↗")
            ),
            snippet(h, "Terminal", "commands", commands)
          ),
        h.section
          .class("split")
          .attr("id", "start")
          .children(
            h.div.children(
              h.h2.children("Try one feature in your own repo"),
              h.p.children(
                "Pick a behavior you expect to change again. Give this prompt to your coding agent to plan the first test and a replay."
              ),
              h.a.attr("href", starter + "/SKILL.md").children("Read the Factory skill ↗")
            ),
            h.div
              .class("snippet prompt")
              .children(
                button(h, "prompt", "Copy starter prompt"),
                h.details.children(
                  h.summary.children("Starter prompt"),
                  h.p
                    .attr("id", "prompt")
                    .attr("role", "region")
                    .attr("aria-label", "Starter prompt")
                    .attr("tabindex", "0")
                    .children(prompt)
                ),
                h.a.class("after-prompt").attr("href", docs).children("Read the guide →")
              )
          ),
        h.div
          .class("manual")
          .children(
            "{{index}}",
            h.article
              .attr("id", "docs")
              .attr("tabindex", "-1")
              .children(
                h.a.attr("href", "#main").children("← Factory home"),
                h.h1.children("Smithers Factory"),
                "{{mobileIndex}}",
                "{{guide}}",
                h.a.attr("href", "#main").children("← Back to the example")
              )
          )
      ),
    h.footer.children(
      h.a.attr("href", "https://smithers.sh").children("Smithers ↗"),
      h.a.attr("href", dashboard).children("VibeLang factory ↗"),
      h.a.class("home-only").attr("href", "#top").children("Back to top ↑"),
      h.a.class("docs-only").attr("href", docs).children("Back to top ↑")
    )
  )
}

// The Factory Worker owns only /. Render the same guide as the docs site so
// deep links and offline copies work without another route or client script.
function guideHtml() {
  const file = join(import.meta.dirname, "../site/docs/app/pages/factory.md")
  const { markdown } = parsePage(readFileSync(file, "utf8"), file)
  const input = siteBody(markdown).replaceAll("](/docs/", "](https://smithers.sh/docs/")
  const guide = execFileSync(
    "bun",
    ["-e", "process.stdout.write(Bun.markdown.html(await Bun.stdin.text()))"],
    {
      input,
      encoding: "utf8"
    }
  )
  const ids = ["mentions", "replay", "plan", "fix", "cache", "feature"]
  const sections = []
  const content = guide.replace(/<h2>([^<]+)<\/h2>/g, (_, title) => {
    const id = "docs-" + ids[sections.length]
    sections.push('<a href="#' + id + '">' + title + "</a>")
    return '<h2 tabindex="-1" id="' + id + '">' + title + "</h2>"
  })
  if (ids.length !== sections.length) throw new Error("Update the Factory guide anchors")
  const index = '<nav aria-label="In this guide"><b>In this guide</b>' + sections.join("") + "</nav>"
  const mobile =
    '<details class="contents"><summary>In this guide</summary>' + sections.join("") + "</details>"
  return { content, index, mobile }
}

function readingFont() {
  const dir = join(import.meta.dirname, "fonts")
  const license = readFileSync(join(dir, "OFL.txt"), "utf8")
  return (
    "/* " +
    license +
    " */\n" +
    ["normal", "italic"]
      .map((style) => {
        const data = readFileSync(join(dir, "newsreader-latin-standard-" + style + ".woff2")).toString(
          "base64"
        )
        return (
          "@font-face{font-family:Newsreader;font-weight:200 800;font-style:" +
          style +
          ";font-display:swap;src:url(data:font/woff2;base64," +
          data +
          ") format('woff2')}"
        )
      })
      .join("\n")
  )
}

export async function build() {
  const html = await renderView("SmithersFactory", view)
  const { content, index, mobile } = guideHtml()
  const body = html
    .replace("{{guide}}", () => content)
    .replace("{{index}}", () => index)
    .replace("{{mobileIndex}}", () => mobile)
    .replace("{{mark}}", mark)
    .replace("{{plates}}", () => plates(files))
    .replaceAll("{{copy}}", asset("copy.svg"))
  const paper = readFileSync(join(import.meta.dirname, "../../packages/smithers/ui/design/paper.css"), "utf8")
  const css = readFileSync(join(import.meta.dirname, "factory.css"), "utf8")
  return `<!doctype html>
<html lang="en" class="sm-paper"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="${paperTokens.light.paper}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${paperTokens.dark.paper}" media="(prefers-color-scheme: dark)">
<title>Smithers Factory · Build software from editable prompts</title>
<meta name="description" content="${lead}">
<meta property="og:title" content="Smithers Factory · Build software from editable prompts">
<meta property="og:description" content="${lead}">
<meta property="og:url" content="https://factory.smithers.sh/">
<link rel="canonical" href="https://factory.smithers.sh/">
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(mark.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ').replace("var(--signal)", "#ff6637"))}">
<style>${typography()}\n${readingFont()}\n${paper}\n${css}\n${plateStyles()}</style>
</head>
<body id="top">${body}<script>${asset("copy.js")}
window.addEventListener("smithers:copy_fallback", () => {
  if (document.activeElement?.closest(".opening")) {
    const text = document.getElementById("prompt")
    text.closest("details").open = true
    text.focus()
    window.getSelection().selectAllChildren(text)
  }
})
const options = document.querySelectorAll(".choices input")
// Native radios add arrow-key navigation without jumping on each change.
document.querySelector(".permalinks").remove()
for (const radio of options) radio.id = "run-" + radio.value
function restoreRun() {
  for (const radio of options) if (location.hash === "#" + radio.id) radio.checked = true
}
restoreRun()
window.addEventListener("hashchange", restoreRun)
for (const radio of options) radio.addEventListener("change", () => {
  history.replaceState(null, "", "#" + radio.id)
})
</script></body>
</html>\n`
}

if (import.meta.main) {
  const dir = join(import.meta.dirname, "dist")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "index.html"), await build())
  writeFileSync(
    join(dir, "_headers"),
    "/\n  Cache-Control: public, max-age=300\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Content-Type-Options: nosniff\n"
  )
}
