import { Html, HtmlServer, Markdown, MarkdownParser } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { comparisons, earlyPercent, heroTrace } from "./measurements.mjs"

const root = join(import.meta.dirname, "../..")
const asset = name => readFileSync(join(import.meta.dirname, name), "utf8").trim()
const read = path => readFileSync(join(root, path), "utf8")
const repo = "https://github.com/smithersai/smithers"
const quickstart = read("docs/getting-started/quickstart.md")
const benchmark = quickstart.match(/^> (Benchmark .+)$/m)[1]
const bunSetup = `Set up incremental checks in this trusted Bun workspace. Execute only the command below at the repository root, then summarize its output. It verifies the plan, adds the pinned Smithers preview, updates bun.lock and ignores the local cache. Leave scripts and CI unchanged. No flow, browsing or extra commands. Suggest any other improvements separately.
mkdir -p .smithers-cache/tmp && pkg=@smthrs/bun-workspace@https://codeload.github.com/smithersai/smithers/tar.gz/cf8dd2825a38f48b5be8e7e45a0b8b8e986f5c50 && TMPDIR="$PWD/.smithers-cache/tmp" BUN_INSTALL_CACHE_DIR="$PWD/.smithers-cache/bun" bunx --package="$pkg" smithers-bun init --write --pin="$pkg"`
const prompts = [
  ["worktree", "Try local worktrees", "Check whether this repo and installed Smithers version support local worktrees. Confirm APFS or Linux reflink support. Ask before creating one for my next task. If unsupported, stop."],
  ["setup", "Add to GitHub Actions", "Check this version supports smithers-ci check. Preview one step after install on my GitHub pull requests. Reuse .smithers and PACKAGE.ts. Keep current checks required. Show the diff before editing. Do not grant write permissions."],
  ["activate", "Switch after comparison", "Check that Smithers and the original checks agree on this pull request. If they do, show me the activation diff and rollback. Wait for approval before editing."],
  ["affected", "Run affected checks", "Use the existing Smithers workspace to list checks affected by my changes. Show me the plan and ask before running them with configured workers. Explain what ran and why."],
  ["resume", "Resume a benchmark", "Find the last local Smithers benchmark for this repo. Check whether this version supports resuming it. Ask before resuming, and explain if any inputs changed. Explain which checks must run again."],
  ["predict", "Evaluate predictive checks", "Check which prediction modes my installed Smithers CI supports. Explain what would run, what could be skipped and what data would leave this machine. Keep all required checks enabled. Ask before running a replay or contacting a model."],
  ["diagnose", "Investigate a failure", "Explain the first failing Smithers check on this revision and show how to reproduce it locally. Do not edit files."],
  ["rollback", "Undo setup", "Preview a rollback of the Smithers CI change. Preserve unrelated edits and wait for approval."]
]

function copyPrompt(h, id, message, label = "Copy prompt", preview = false) {
  const text = h.p.attr("id", "prompt-" + id).children(message)
  const button = h.button.attr("type", "button").attr("aria-describedby", "prompt-" + id).attr("hidden", "")
    .children("{{copy}}", h.span.attr("aria-live", "polite").children(label))
  if (!preview) return h.div.class("prompt").children(text, button)
  const labelText = id === "bun" ? "Preview setup" : "Preview prompt"
  return h.div.class("prompt").children(
    button,
    h.details.children(h.summary.attr("aria-label", labelText).children(labelText), text)
  )
}

const headline = "CI that lives wherever your agents live."
const lead = "Run the same checks locally, in your sandboxes, or on GitHub Actions."

function feature(h, id, label, title, copy, href, action) {
  return h.section.class("mechanism").attr("id", id).children(
    h.div.children(
      h.span.class("kicker").children(label),
      h.h2.children(title),
      h.p.class("lead").children(...(Array.isArray(copy) ? copy : [copy])),
      h.a.attr("href", href).children(action + " →")
    ),
    h.a.class("diagram").attr("href", href).children("{{" + id + "}}")
  )
}

function landing(h) {
  return h.main.class("hero").attr("id", "main").children(
    h.div.class("intro").children(
      h.div.class("pitch").children(
        h.h1.children(h.em.children("Fail fast"), " ", h.span.children("Reuse work")),
        h.p.class("lead").children(h.strong.children(headline), " ", lead),
        h.div.class("dock").attr("id", "benchmark").children(
          copyPrompt(h, "benchmark", benchmark, "Copy benchmark prompt", true),
          h.a.class("preview-link").attr("href", "/docs/getting-started/quickstart").children("Run it yourself →")
        )
      ),
      h.div.class("circuit").attr("aria-hidden", "true").children("{{circuit}}")
    ),
    h.div.class("features").children(
      feature(h, "classifier", "Predictive CI · Preview", "The local classifier",
        "The classifier learns from your own pull requests to predict which checks will fail.",
        "/docs/predictive-ci", "How it works"),
      feature(h, "affected", "Incremental CI", "Run only affected checks",
        "Smithers follows dependencies from your changes and reuses results when inputs stay the same.",
        "/docs/getting-started/quickstart#report-a-live-check-on-github", "Run affected checks"),
      feature(h, "early", "Predictive CI · Preview", "Move on before CI finishes",
        "You can have agents wait for the riskiest checks to pass. Smithers reuses results to verify every required check faster.",
        "/docs/predictive-ci#read-the-early-signal", "Use the early signal"),
      feature(h, "nix", "Optional integration", "Bring your own Nix flake",
        ["Pin tools with your dev shell or export supported checks to ", h.code.children("nix flake check"), "."],
        repo + "/blob/main/packages/smithers/build/targets/docs/guides/nix.md", "Set up Nix")
    ),
    h.section.class("results").attr("id", "results").children(
      h.div.children(
        h.h2.children("Inside the benchmarks"),
        h.p.class("lead").children("Compare a cache replay, a simulated failure and the early signals that held up."),
        h.a.class("more").attr("href", "/docs/about/benchmarks").children("Explore the data →")
      ),
      heroTrace(h)
    ),
    h.section.class("start").attr("id", "bun-setup").children(
      h.div.children(h.h2.children("Using Bun?"), h.p.children("Try incremental checks in your workspace with Bun 1.4.1 or later.")),
      copyPrompt(h, "bun", bunSetup, "Copy Bun setup prompt", true)
    )
  )
}

const typography = () => "/* " + asset("fonts/OFL.txt") + " */\n" +
  ["Geist", "GeistMono"].map(family => {
    const file = join(import.meta.dirname, "fonts", family + ".woff2")
    return "@font-face{font-family:" + family + ";font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64," +
      readFileSync(file).toString("base64") + ") format('woff2')}"
  }).join("\n")

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")
async function render(title, description, path, content) {
  const page = Html.component({ name: "SmithersCI", model: Schema.Struct({}), message: Schema.Never }).make({
    init: () => ({}),
    update: $ => $.model,
    view: h => h.div.children(
      path === "/" ? h.a.class("skip").attr("href", "#main").children("Skip to content") : "",
      h.header.children(
        h.a.class("logo").attr("href", "/").attr("aria-label", "Smithers CI home").children("{{mark}}", h.b.children("CI")),
        h.nav.attr("aria-label", "Resources").children(
          h.a.attr("href", "/blog/launch").children("Launch"),
          h.a.attr("href", "/docs/about/benchmarks").children("Benchmarks"),
          h.a.attr("href", "/docs").children("Docs"),
          h.a.attr("href", repo + "/tree/main/packages/ci").children("GitHub ↗")
        )
      ),
      content(h),
      path === "/" ? h.footer.children(
        h.a.attr("href", "https://smithers.sh").children("Smithers"),
        h.a.class("mobile").attr("href", "/blog/launch").children("Launch"),
        h.a.attr("href", "#top").children("Back to top ↑")
      ) : h.footer.children(h.a.attr("href", "https://smithers.sh").children("Smithers"), h.span.children("Local CI is open source."))
    )
  })
  const { html } = await Effect.runPromise(HtmlServer.renderToHtml(page, {}, { static: true }))
  if (!html.includes("<main")) throw new Error("Failed to render " + path)
  const body = html.replace(/{{(mark|copy|classifier|affected|early|nix|circuit)}}/g, (_, name) =>
    asset(name + ".svg").replaceAll("{{elapsed}}", String(earlyPercent)))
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
<link rel="canonical" href="https://ci.smithers.sh${path}">
<title>Smithers CI · ${escape(title)}</title>
<style>
${asset("style.css")}
${path === "/" ? typography() + "\n" + asset("home.css") : asset("guide.css")}
</style>
</head>
<body id="top"${path === "/" ? ' class="home"' : ' class="guide"'}>
${body}
${body.includes('class="prompt"') ? "<script>\n" + asset("copy.js") + (path === "/" ? "\n" + asset("inspect.js") : "") + "\n</script>" : ""}
</body>
</html>
`
}

const route = name => "/" + name.replace(/(?:\/README)?\.md$/, "")
function article(file, md) {
  const text = md.replace(/^---[^]*?\n---\n|^# .+\n/, "")
  const title = md.match(/^title: "(.+)"/m)?.[1] ?? md.match(/^# (.+)/)?.[1] ?? "Smithers CI"
  const description = md.match(/^description: "(.+)"/m)?.[1] ?? title
  if (file === "docs/README.md" && !text.includes("> " + benchmark)) throw new Error("Sync the agent prompt in docs/README.md with the quickstart.")
  const document = MarkdownParser.parseMarkdown(text)
  const plain = nodes => nodes.map(node => node.value ?? plain(node.content ?? [])).join("")
  const used = new Set()
  const headings = document.blocks.filter(block => block._tag === "Heading").map(({ content, level }) => {
    const label = plain(content)
    const slug = label.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")
    let id = slug
    for (let i = 1; used.has(id); i++) id = slug + "-" + i
    used.add(id)
    return { label, level, id }
  })
  const sections = headings.filter(heading => heading.level === 2)
  if (file === "docs/about/benchmarks.md") {
    sections.unshift({ label: "Fail fast", id: "fail-fast" }, { label: "Reuse work", id: "reuse-work" })
  }
  if (file === "docs/getting-started/quickstart.md") sections.push({ label: "More agent prompts", id: "prompts" })
  const links = h => sections.map(({ label, id }) => h.a.attr("href", "#" + id).children(label))
  return render(title, description, route(file), h => h.main.class("reader").children(
    h.div.class("docs").children(
      h.h1.children(title),
      h.details.class("jump").children(h.summary.children("On this page"), ...links(h)),
      ...(file === "docs/about/benchmarks.md" ? [comparisons(h)] : []),
      Markdown.view(h, document, { views: {
        Blockquote: (h, quote, children) => quote.blocks[0]?.content?.map(node => node.value ?? node.url).join("") === benchmark
          ? copyPrompt(h, "benchmark", benchmark)
          : Markdown.defaultViews.Blockquote(h, quote, children),
        Heading: (h, { level }, children) => h["h" + level].attr("id", headings.shift().id).children(children),
        Link: (h, { url }, children) => {
          if (/^(?:https?:|mailto:|#|\/)/.test(url)) return h.a.attr("href", url).children(children)
          const [target, hash] = url.split("#")
          const path = posix.join(posix.dirname(file), target)
          const to = path.startsWith("docs/") && !path.startsWith("docs/internal/") ? route(path) :
            repo + "/blob/main/" + posix.join("packages/ci", path)
          return h.a.attr("href", to + (hash ? "#" + hash : "")).children(children)
        }
      } }),
      ...(file === "docs/getting-started/quickstart.md" ? [
        h.h2.attr("id", "prompts").children("More agent prompts"),
        ...prompts.map(([id, title, message]) => h.details.children(h.summary.children(title), copyPrompt(h, id, message)))
      ] : [])
    ),
    h.nav.class("outline").attr("aria-label", "On this page").children(
      h.strong.children("On this page"), ...links(h),
      h.a.class("back").attr("href", "#top").children("Back to top ↑")
    )
  ))
}

export async function build() {
  const pages = new Map()
  pages.set("index.html", await render(headline, lead, "/", landing))
  for (const file of globSync("docs/**/*.md", { cwd: root, exclude: ["docs/internal/**"] })) {
    pages.set(route(file).slice(1) + ".html", await article(file, read(file)))
  }
  const launch = read("../../docs/blog/smithers-ci-launch.md")
  pages.set("blog/launch.html", await article("blog/launch.md", launch))
  return pages
}

// Generate the agent index and sitemap from the same public pages as the UI.
export function indexes(pages) {
  const origin = "https://ci.smithers.sh"
  const links = []
  const urls = []
  for (const [name, html] of [...pages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const url = origin + (name === "index.html" ? "/" : "/" + name.slice(0, -5))
    urls.push(url)
    if (name === "index.html") continue
    const title = html.match(/<title>Smithers CI · (.+?)<\/title>/)[1]
    const description = html.match(/<meta name="description" content="(.+?)">/)[1]
    links.push(("- [" + title + "](" + url + "): " + description)
      .replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&"))
  }
  return {
    "llms.txt": [
      "# Smithers CI", "", "> Compare CI times on past commits. Reuse unchanged checks. Predictive ordering is an opt-in preview.",
      "", "## Documentation", "", ...links, ""
    ].join("\n"),
    "sitemap.xml": [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map(url => "  <url><loc>" + url + "</loc></url>"), "</urlset>", ""
    ].join("\n"),
    "robots.txt": "User-agent: *\nAllow: /\nSitemap: " + origin + "/sitemap.xml\n"
  }
}

if (import.meta.main) {
  const pages = await build()
  const out = join(root, "../../apps/ci-site/dist")
  for (const [path, html] of pages) {
    const dest = join(out, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, html)
  }
  for (const [file, text] of Object.entries(indexes(pages))) writeFileSync(join(out, file), text)
  writeFileSync(join(root, "docs/splash/index.html"), pages.get("index.html"))
  writeFileSync(join(out, "_redirects"), "/benchmarks /docs/about/benchmarks 302\n")
}
