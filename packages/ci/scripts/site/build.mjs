import { Html, HtmlServer, Markdown, MarkdownParser } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"

const root = join(import.meta.dirname, "../..")
const asset = name => readFileSync(join(import.meta.dirname, name), "utf8").trim()
const read = path => readFileSync(join(root, path), "utf8")
const repo = "https://github.com/smithersai/smithers"
const quickstart = read("docs/getting-started/quickstart.md")
const benchmark = quickstart.match(/^> (Benchmark .+)$/m)[1]
const command = quickstart.match(/^npx smithers-ci@.+$/m)[0]
const prompts = [
  ["setup", "Add to GitHub Actions", "Check this version supports smithers-ci check. Preview one step after install on my GitHub pull requests. Reuse .smithers and PACKAGE.ts. Keep current checks required. Show the diff before editing. Do not grant write permissions."],
  ["activate", "Switch after comparison", "Check that Smithers and the original checks agree on this pull request. If they do, show me the activation diff and rollback. Wait for approval before editing."],
  ["affected", "Run affected checks", "Use the existing Smithers workspace to list checks affected by my changes. Show me the plan and ask before running them with configured workers. Explain what ran and why."],
  ["resume", "Resume a benchmark", "Find the last local Smithers benchmark for this repo. Check whether this version supports resuming it. Ask before resuming, and explain if any inputs changed. Explain which checks must run again."],
  ["diagnose", "Investigate a failure", "Explain the first failing Smithers check on this revision and show how to reproduce it locally. Do not edit files."],
  ["rollback", "Undo setup", "Preview a rollback of the Smithers CI change. Preserve unrelated edits and wait for approval."]
]

function copyPrompt(h, id, message) {
  return h.div.class("prompt").children(
    h.p.attr("id", "prompt-" + id).children(message),
    h.button.attr("type", "button").attr("aria-describedby", "prompt-" + id).attr("hidden", "")
      .children("{{copy}}", h.span.attr("aria-live", "polite").children("Copy prompt"))
  )
}

function landing(h) {
  const prompt = (id, message) => copyPrompt(h, id, message)
  const row = (name, ...values) => h.tr.children(h.th.attr("scope", "row").children(name), ...values.map(value => h.td.children(value)))
  return h.main.children(
    h.section.children(
      h.h1.children("Faster CI for coding agents."),
      h.p.class("lead").children("Smithers gives your agents CI backpressure up to ", h.a.attr("href", "#benchmarks").children("74% faster"), " than traditional CI in our benchmarks."),
      h.p.class("run").children("Paste this into your coding agent."),
      prompt("benchmark", benchmark),
      h.p.class("small").children("Free. No account. Use a trusted pnpm workspace on Linux with bubblewrap."),
      h.details.attr("id", "commands").children(
        h.summary.children("Run it yourself"),
        h.p.children("Allow a few minutes. Review your scripts first. The benchmark runs them in a copy of your repo and may download dependencies."),
        h.p.children(h.code.children(command)),
        h.p.class("small").children("Use Git, Node.js 22.19+ and your usual CI tools. ", h.a.attr("href", "/docs/getting-started/quickstart").children("Quickstart"))
      )
    ),
    h.section.attr("id", "benchmarks").children(
      h.h2.children("Measured results"),
      h.p.children("We replayed the same commits with and without Smithers. Both runs returned the same pass or fail result on every commit."),
      h.table.attr("aria-label", "Total CI time over four commits per repository").children(
        h.thead.children(h.tr.children(...["Repository", "Baseline", "Smithers", "Time saved"].map(title => h.th.attr("scope", "col").children(title)))),
        h.tbody.children(row("commander.js", "434 s", "250 s", "42%"), row("needlefish", "128.8 min", "99.8 min", "23%"))
      ),
      h.p.class("small").children("Four commits each. Commander.js ran at 1.74× the speed on a four-core Linux sandbox. Short jobs can get slower. Click ran at 0.84× its usual speed. ", h.a.attr("href", "/docs/about/benchmarks").children("Benchmark details")),
      h.details.attr("id", "how").children(h.summary.children("Requirements and limits"),
        h.p.children("Smithers replays committed changes only. Review skipped jobs and platform differences before switching. The default replay needs Linux with bubblewrap. On macOS, use a Linux VM or runner.")),
      h.details.attr("id", "modes").children(h.summary.children("Predictive test selection"),
        h.p.children("Experimental Fast replay can skip checks that would fail. Compare it with normal CI using ", h.code.children("--mode both"), " and a configured model. Keep full verification before release."))
    ),
    h.section.attr("id", "worktrees").children(
      h.div.children(h.h2.children("Run more agents with less disk space."),
        h.p.children("Give each agent its own local worktree. Share the base files and keep edits separate on supported systems."),
        h.details.children(h.summary.children("Try local worktrees"),
          prompt("worktree", "Check whether this repo and installed Smithers version support local worktrees. Confirm APFS or Linux reflink support. Ask before creating one for my next task. If unsupported, stop."))),
      "{{worktrees}}"
    ),
    h.section.attr("id", "prompts").children(h.h2.children("Keep working with your agent"),
      ...prompts.map(([id, title, message]) => h.details.children(h.summary.children(title), prompt(id, message))),
      h.p.class("small").children(h.a.attr("href", "/docs/getting-started/quickstart#report-a-live-check-on-github").children("GitHub setup and PR reports")))
  )
}

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")
async function render(title, description, path, content) {
  const page = Html.component({ name: "SmithersCI", model: Schema.Struct({}), message: Schema.Never }).make({
    init: () => ({}),
    update: $ => $.model,
    view: h => h.div.children(
      h.header.children(
        h.a.class("logo").attr("href", "/").attr("aria-label", "Smithers CI home").children("{{mark}}", h.b.children("CI")),
        h.nav.attr("aria-label", "Resources").children(h.a.attr("href", "/docs").children("Docs ↗"), h.a.attr("href", repo + "/tree/main/packages/ci").children("GitHub ↗"))
      ),
      content(h),
      h.footer.children(h.a.attr("href", "https://smithers.sh").children("Smithers"), h.span.children("Local CI is open source."))
    )
  })
  const { html } = await Effect.runPromise(HtmlServer.renderToHtml(page, {}, { static: true }))
  if (!html.includes("<main")) throw new Error("Failed to render " + path)
  const body = html.replace(/{{(mark|worktrees|copy)}}/g, (_, name) => asset(name + ".svg"))
  return `<!doctype html>
<!-- Generated by packages/ci/scripts/site/build.mjs -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="description" content="${escape(description)}">
<meta property="og:title" content="Smithers CI · ${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="https://ci.smithers.sh${path}">
<title>Smithers CI · ${escape(title)}</title>
<style>
${asset("style.css")}
</style>
</head>
<body id="top">
${body}
${body.includes('class="prompt"') ? "<script>\n" + asset("copy.js") + "\n</script>" : ""}
</body>
</html>
`
}

const route = name => "/" + name.replace(/(?:\/README)?\.md$/, "")
function article(file, md) {
  const text = md.replace(/^---[^]*?\n---\n/, "")
  const title = md.match(/^title: "(.+)"/m)?.[1] ?? "Smithers CI"
  const description = md.match(/^description: "(.+)"/m)?.[1] ?? title
  if (file === "docs/README.md" && !text.includes("> " + benchmark)) throw new Error("Sync the agent prompt in docs/README.md with the quickstart.")
  const document = MarkdownParser.parseMarkdown(text)
  const ids = [...text.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-"))
  return render(title, description, route(file), h => h.main.class("docs").children(
    h.h1.children(title),
    Markdown.view(h, document, { views: {
      Blockquote: (h, quote, children) => quote.blocks[0]?.content?.[0]?.value === benchmark
        ? copyPrompt(h, "benchmark", benchmark)
        : Markdown.defaultViews.Blockquote(h, quote, children),
      Heading: (h, { level }, children) => h["h" + level].attr("id", ids.shift()).children(children),
      Link: (h, { url }, children) => {
        if (/^(?:https?:|mailto:|#|\/)/.test(url)) return h.a.attr("href", url).children(children)
        const [target, hash] = url.split("#")
        const path = posix.join(posix.dirname(file), target)
        const to = path.startsWith("docs/") && !path.startsWith("docs/internal/") ? route(path) :
          repo + "/blob/main/" + posix.join("packages/ci", path)
        return h.a.attr("href", to + (hash ? "#" + hash : "")).children(children)
      }
    } })
  ))
}

export async function build() {
  const pages = new Map()
  pages.set("index.html", await render("Faster CI for coding agents", "Compare CI times on your last three commits. Run Smithers locally for free, with no account.", "/", landing))
  for (const file of globSync("docs/**/*.md", { cwd: root, exclude: ["docs/internal/**"] })) {
    pages.set(route(file).slice(1) + ".html", await article(file, read(file)))
  }
  return pages
}

if (import.meta.main) {
  const pages = await build()
  const out = join(root, "../../apps/ci-site/dist")
  for (const [path, html] of pages) {
    const dest = join(out, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, html)
  }
  writeFileSync(join(root, "docs/splash/index.html"), pages.get("index.html"))
  writeFileSync(join(out, "_redirects"), "/benchmarks /docs/about/benchmarks 302\n/blog/launch /docs 302\n")
}
