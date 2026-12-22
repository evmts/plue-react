import { previewRelease } from "./preview.ts"
import { playground } from "./playground.mjs"
import { bringYourOwnAgent, cloudSection, copyPrompt, ecosystem, editExample, packageExample, promptActions, slugify } from "./components.mjs"
import { submit } from "./controls.mjs"
import { Markdown, MarkdownParser } from "@effect/ui/html"
import { asset, renderView, siteStyles, illustrations } from "./shell.mjs"
import { copyFileSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { inquiry, invitation } from "./inquiry.mjs"
import { benchmarkSummary, comparisons, earlyPercent, examples, repositoryStyles } from "./measurements.mjs"

const previewCommand = previewRelease().command

const root = join(import.meta.dirname, "../..")
const read = path => readFileSync(join(root, path), "utf8")
const repo = "https://github.com/smithersai/smithers"
const quickstart = read("docs/getting-started/quickstart.md")
const benchmark = quickstart.match(/^> (Benchmark .+)$/m)[1]
const onboardingPrompt = readFileSync(join(import.meta.dirname, "onboarding-prompt.md"), "utf8").trim()
const setup = read("docs/getting-started/affected.md").match(/^> (Use \$smithers-ci .+)$/m)[1]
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

const lead = "Compare fresh and reused checks on ten commits in a trusted TypeScript repository."
if (!quickstart.includes(previewCommand)) throw new Error("Expected the public ten-commit command in the quickstart")

function feature(h, id, title, copy, href, action, example) {
  return h.section.class("mechanism").attr("id", id).attr("aria-labelledby", id + "-heading").children(
    h.div.children(
      h.h2.attr("id", id + "-heading").children(title),
      h.p.class("lead").children(...(Array.isArray(copy) ? copy : [copy])),
      h.a.attr("href", href).children(action)
    ),
    example ?? h.a.class("diagram").attr("href", href).children("{{" + id + "}}")
  )
}

function tryNowSection(h, promptText) {
  return h.section.class("mechanism try-now").attr("id", "try-now").attr("aria-labelledby", "try-now-heading").children(
    h.div.children(
      h.h2.attr("id", "try-now-heading").children("Try right now"),
      h.p.class("lead").children("Paste one prompt into your coding agent. Compare fresh and reused checks over 10 commits in a disposable copy of your repository."),
      h.div.class("try-actions").children(
        copyPrompt(h, "try-now", promptText, true),
        h.a.class("preview-link action").attr("href", "/docs").children("Read docs")
      )
    ),
    h.div.class("diagram try-diagram").children("{{agent-run}}")
  )
}

function landing(h, promptText) {
  return h.main.class("hero").attr("id", "main").children(
    h.div.class("intro").children(
      h.div.class("pitch").children(
        h.h1.children(h.em.children("Fail fast"), " ", h.span.children("Reuse work")),
        h.p.class("lead").children(lead),
        h.div.class("manual-start").children(
          h.a.attr("href", "/docs/getting-started/quickstart#run-it").children("Linux with bubblewrap · Git · Node.js 22.19+ · 11 first-parent commits"),
          h.code.children(previewCommand)
        ),
        h.div.class("dock").attr("id", "benchmark").children(
          promptActions(h, promptText)
        )
      )
    ),
    h.div.class("demo").attr("id", "demo").children(editExample(h)),
    benchmarkSummary(h),
    h.div.class("features").children(
      feature(h, "affected", "Reuse passing checks",
        "Skip unchanged checks. Reuse passing results only when inputs match.",
        "/docs/getting-started/affected", "Run affected checks"),
      feature(h, "classifier", "Find likely failures sooner",
        "Run high-risk checks first using past PRs. Predictions never skip required checks.",
        "/docs/predictive-ci", "Read the prediction guide"),
      feature(h, "early", "Start drafting while CI runs",
        "Start the next task while CI finishes. Merge only after every required check passes.",
        "/docs/predictive-ci#read-the-early-signal", "Use the early signal"),
      bringYourOwnAgent(h),
      ecosystem(h),
      feature(h, "ci-as-code", "Configure your CI as code",
        "Type-safe CI pipelines in TypeScript. Run the exact same checks locally and in CI—no YAML.",
        "/docs/ci-as-code", "Read CI as code docs", packageExample(h))
    ),
    tryNowSection(h, promptText),
    cloudSection(h)
  )
}

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")
const generated = "<!-- Generated by packages/ci/scripts/site/build.mjs -->"

async function render(title, description, path, content) {
  const form = path === "/contact" || path === "/invite"
  const branded = path === "/" || form
  const benchmarks = path === "/docs/about/benchmarks"
  const html = await renderView("SmithersCI", h => h.div.children(
      branded ? h.a.class("skip").attr("href", "#main").children("Skip to content") : "",
      h.header.children(
        h.a.class("logo").attr("href", "/").attr("aria-label", "Smithers CI home").children("{{mark}}", h.b.children("CI")),
        h.nav.attr("aria-label", "Resources").children(
          path === "/" ? h.a.attr("href", "/contact").children("Contact") : h.a.attr("href", "/docs").children("Docs"),
          h.a.attr("href", repo + "/tree/main/packages/ci").children("GitHub ↗")
        )
      ),
      content(h),
      branded ? h.footer.class("home-footer").children(
        h.a.attr("href", "/blog/launch").children("Launch"),
        h.a.attr("href", "#top").children("Back to top ↑")
      ) : h.footer.children(
        h.a.attr("href", "https://smithers.sh").children("Smithers"),
        h.a.attr("href", "/contact").children("Have us review a workflow"),
        h.a.attr("href", "/playground").children("Component playground"),
        h.a.attr("href", "/status").children("CI status"),
        h.a.attr("href", "#report-issue").children("Report an issue")
      )
    ))
  const body = illustrations(html, earlyPercent)
  const scripts = []
  if (path === "/") scripts.push(
    'if (location.hash === "#contact") location.replace("/contact")',
    `document.addEventListener("click",e=>{const a=e.target.closest('a[href="#cloud"],a[href="#top"]');if(!a)return;const t=document.querySelector(a.getAttribute("href"));if(!t)return;e.preventDefault();const y=a.getAttribute("href")==="#top"?0:Math.max(0,t.getBoundingClientRect().top+scrollY-24);if(matchMedia("(prefers-reduced-motion:reduce)").matches){scrollTo(0,y);return}const s=scrollY,d=y-s,t0=performance.now(),dur=220;const f=now=>{const p=Math.min(1,(now-t0)/dur),k=1-Math.pow(1-p,3);scrollTo(0,s+d*k);if(p<1)requestAnimationFrame(f)};requestAnimationFrame(f)})`,
    asset("examples.js"),
    asset("circuit.js")
  )
  if (body.includes('class="prompt"')) scripts.push(asset("copy.js"))
  if (!branded) scripts.push(asset("report.js"))
  if (benchmarks) scripts.push(asset("inspect.js"))
  if (form) scripts.push(asset("inquiry.js"))
  return `<!doctype html>
${generated}
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">${form ? '\n<meta name="robots" content="noindex">' : ""}
<meta name="description" content="${escape(description)}">
<meta property="og:title" content="Smithers CI · ${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="https://ci.smithers.sh${path}">
${path === "/" || path === "/blog/launch" ? `<meta property="og:image" content="https://ci.smithers.sh/blog/media/schedule.png">
<meta property="og:image:alt" content="Vite job order simulation. The same Windows job failed at 2:06 with Smithers and 4:19 in the usual order.">
<meta name="twitter:card" content="summary_large_image">` : ""}
<link rel="canonical" href="https://ci.smithers.sh${path}">
<title>Smithers CI · ${escape(title)}</title>
<style>
${siteStyles(form ? "forms" : branded ? "home" : benchmarks ? "charts" : "guide")}
${benchmarks ? repositoryStyles : ""}
</style>
</head>
<body id="top"${branded ? ' class="home"' : ' class="guide"'}>
${body}
${scripts.length ? "<script>\n" + scripts.join("\n") + "\n</script>" : ""}
</body>
</html>
`
}

const route = name => "/" + name.replace(/(?:\/README)?\.md$/, "")
function reportIssue(h, page) {
  return h.details.attr("id", "report-issue").children(
    h.summary.children("Report an issue"),
    h.form.attr("hidden", "").attr("data-page", page).children(
      h.label.children("What did you expect and what happened?",
        h.textarea.class("field").attr("rows", "3").attr("required", "").attr("maxlength", "500")
          .attr("autocomplete", "off").attr("aria-describedby", "report-scope")),
      h.small.attr("id", "report-scope").children(
        "Send up to 500 characters and this page’s public path to Smithers. Omit code, logs, names and secrets. ",
        h.a.attr("href", "https://smithers.sh/privacy/").children("Privacy")),
      submit(h, "Send report")
    ),
    h.p.attr("role", "status").attr("tabindex", "-1").children(""),
    h.p.children("Need a reply? ", h.a.attr("href", "mailto:support@smithers.sh").children("Email support"), " · ",
      h.a.attr("href", repo + "/security/advisories/new").children("Report a security issue privately"))
  )
}

function article(file, md) {
  const text = md.replace(/^---[^]*?\n---\n|^# .+\n/, "")
  const title = md.match(/^title: "(.+)"/m)?.[1] ?? md.match(/^# (.+)/)?.[1] ?? "Smithers CI"
  const description = md.match(/^description: "(.+)"/m)?.[1] ?? title
  const document = MarkdownParser.parseMarkdown(text)
  const plain = nodes => nodes.map(node => node.value ?? plain(node.content ?? [])).join("")
  const used = new Set()
  const headings = document.blocks.filter(block => block._tag === "Heading").map(({ content, level }) => {
    const label = plain(content)
    const slug = slugify(label)
    let id = slug
    for (let i = 1; used.has(id); i++) id = slug + "-" + i
    used.add(id)
    return { label, level, id }
  })
  const sections = headings.filter(heading => heading.level === 2)
  if (file === "docs/about/benchmarks.md") {
    sections.unshift({ label: "Fail fast", id: "fail-fast" }, { label: "More examples", id: "reuse-work" })
  }
  if (file === "docs/getting-started/quickstart.md") sections.push({ label: "More agent prompts", id: "prompts" })
  const links = h => sections.map(({ label, id }) => h.a.attr("href", "#" + id).children(label))
  return render(title, description, route(file), h => h.main.class("reader").children(
    h.div.class("docs").children(
      h.h1.children(title),
      reportIssue(h, route(file)),
      h.details.class("jump").children(h.summary.children("On this page"), ...links(h)),
      ...(file === "docs/about/benchmarks.md" ? [comparisons(h), examples(h)] : []),
      Markdown.view(h, document, { views: {
        Blockquote: (h, quote, children) => {
          // Markdown can read a pinned package such as name@1.0.0 as an email address.
          const message = quote.blocks[0]?.content?.map(node => node.value ?? node.url?.replace(/^mailto:/, "")).join("")
          if (message === benchmark) return copyPrompt(h, "benchmark", benchmark)
          if (message === setup) return copyPrompt(h, "pnpm", setup)
          if (file === "docs/getting-started/affected.md" && message?.startsWith("Preview T3 Code ")) {
            return copyPrompt(h, "t3code", message)
          }
          return Markdown.defaultViews.Blockquote(h, quote, children)
        },
        Heading: (h, { level }, children) => h["h" + level].attr("id", headings.shift().id).children(children),
        Link: (h, { url }, children) => {
          if (url.startsWith("https://ci.smithers.sh/")) url = url.slice("https://ci.smithers.sh".length)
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

const unlisted = new Set(["contact.html", "invite.html", "playground.html"])

function docLinks(pages) {
  const origin = "https://ci.smithers.sh"
  const links = []
  for (const [name, html] of [...pages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (unlisted.has(name) || name === "index.html") continue
    const url = origin + "/" + name.slice(0, -5)
    const title = html.match(/<title>Smithers CI · (.+?)<\/title>/)[1]
    const description = html.match(/<meta name="description" content="(.+?)">/)[1]
    links.push(("- [" + title + "](" + url + "): " + description)
      .replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&"))
  }
  return links
}

function fullOnboardingPrompt(pages) {
  return [
    onboardingPrompt,
    "",
    "## Complete Documentation",
    "",
    ...docLinks(pages),
    ""
  ].join("\n")
}

export async function build() {
  const pages = new Map()
  pages.set("invite.html", await render("Request a Smithers Cloud invite", "Join the private waitlist for Smithers Cloud or try the local benchmark without signup.", "/invite", invitation))
  pages.set("contact.html", await render("Work with us", "Ask about consulting or forward-deployed engineering.", "/contact", inquiry))
  for (const file of globSync("docs/**/*.md", { cwd: root, exclude: ["docs/internal/**"] })) {
    pages.set(route(file).slice(1) + ".html", await article(file, read(file)))
  }
  for (const page of ["ci", "pricing"]) {
    pages.set(page + ".html", await article(page + ".md", read("scripts/site/" + page + ".md")))
  }
  const launch = read("../../docs/blog/smithers-ci-launch.md")
  pages.set("blog/launch.html", await article("blog/launch.md", launch))
  const promptText = fullOnboardingPrompt(pages)
  pages.set("index.html", await render("Fail fast. Reuse work.", lead, "/", h => landing(h, promptText)))
  pages.set("playground.html", await playground(promptText, generated))
  return pages
}

// Generate the agent index and sitemap from the same public pages as the UI.
export function indexes(pages) {
  const origin = "https://ci.smithers.sh"
  const links = docLinks(pages)
  const urls = []
  for (const [name] of [...pages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (unlisted.has(name)) continue
    urls.push(origin + (name === "index.html" ? "/" : "/" + name.slice(0, -5)))
  }
  return {
    "prompt.md": fullOnboardingPrompt(pages),
    "llms.txt": [
      "# Smithers CI", "", "> Compare fresh and reused checks on supported TypeScript projects. Configure Predictive CI separately to run likely failures first.",
      "", "## Onboarding prompt", "",
      "Read https://ci.smithers.sh/prompt.md for the complete agent onboarding and benchmark prompt.",
      "", "## Report an issue", "",
      "Show the exact redacted draft and destination first. Only with explicit permission, POST the summary as JSON to https://bugs.smithers.sh/api/bugs.",
      "Omit code, paths, logs, identifiers and secrets. Confirm only HTTP 201 with a receipt id. Do not retry automatically.",
      "[Payload and approval](https://ci.smithers.sh/docs/getting-started/quickstart#report-a-smithers-ci-bug)",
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

export function writeSite(out, pages) {
  for (const [path, html] of pages) {
    const dest = join(out, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, html)
  }
  for (const [file, text] of Object.entries(indexes(pages))) writeFileSync(join(out, file), text)
  const mediaSrc = join(import.meta.dirname, "blog-media")
  const mediaDest = join(out, "blog/media")
  mkdirSync(mediaDest, { recursive: true })
  // Reused output directories can still serve the retired price card by its old URL.
  rmSync(join(mediaDest, "cloud-cap.png"), { force: true })
  for (const file of readdirSync(mediaSrc)) copyFileSync(join(mediaSrc, file), join(mediaDest, file))
  writeFileSync(join(out, "_redirects"), "/benchmarks /docs/about/benchmarks 302\n")
  // A page removed from the sitemap can still be served by a reused asset directory.
  // Only remove HTML owned by this generator. Leave manually supplied assets alone.
  const current = new Set([...pages.keys()].map(path => join(out, path)))
  for (const entry of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".html")) continue
    const path = join(entry.parentPath, entry.name)
    if (!current.has(path) && readFileSync(path, "utf8").startsWith(`<!doctype html>\n${generated}\n`)) {
      unlinkSync(path)
    }
  }
}

if (import.meta.main) {
  const pages = await build()
  writeSite(join(root, "../../apps/ci-site/dist"), pages)
  writeFileSync(join(root, "docs/splash/index.html"), pages.get("index.html"))
}
