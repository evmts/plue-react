import { Markdown, MarkdownParser } from "@effect/ui/html"
import { asset, renderView, typography } from "./shell.mjs"
import { globSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { inquiry } from "./inquiry.mjs"
import { comparisons, earlyPercent, heroTrace } from "./measurements.mjs"

const root = join(import.meta.dirname, "../..")
const read = path => readFileSync(join(root, path), "utf8")
const repo = "https://github.com/smithersai/smithers"
const quickstart = read("docs/getting-started/quickstart.md")
const benchmark = quickstart.match(/^> (Benchmark .+)$/m)[1]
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

function copyPrompt(h, id, message, preview = false) {
  const label = id === "benchmark" ? "Copy benchmark prompt" : "Copy prompt"
  const text = h.p.attr("id", "prompt-" + id).children(message)
  const button = h.button.attr("type", "button").attr("data-copy-target", "prompt-" + id).attr("hidden", "")
    .children("{{copy}}", h.span.attr("aria-live", "polite").children(label))
  if (!preview) return h.div.class("prompt").children(text, button)
  return h.div.class("prompt").children(
    button,
    h.details.children(h.summary.attr("title", "Preview prompt").children("{{preview}}", "Preview prompt"), text)
  )
}

const lead = "Have your agent compare CI on your last three commits before you change your workflow."

function feature(h, id, title, copy, href, action, example) {
  const preview = id === "classifier" || id === "early"
  const label = id + "-heading" + (preview ? " " + id + "-preview" : "")
  return h.section.class("mechanism").attr("id", id).attr("aria-labelledby", label).children(
    h.div.children(
      h.div.class("feature-title").children(
        h.h2.attr("id", id + "-heading").children(title),
        ...(preview ? [h.span.attr("id", id + "-preview").children("Opt-in preview")] : [])
      ),
      h.p.class("lead").children(...(Array.isArray(copy) ? copy : [copy])),
      h.a.attr("href", href).children(action)
    ),
    example ?? h.a.class("diagram").attr("href", href).children("{{" + id + "}}")
  )
}

// A small dependency graph. The checkout suite uses the cart. Every suite
// reads the compiler config. Radio controls keep the example usable without JS.
function editExample(h) {
  const tests = ["cart", "checkout", "profile"]
  const reuse = test => [test, "Reused", "Inputs match a previous pass"]
  const examples = [
    ["cart.ts", [
      ["cart", "Run first", "Tests cart.ts"],
      ["checkout", "Run", "Imports cart.ts"],
      reuse("profile")
    ], "With optional predictive ordering, cart runs first because it failed on similar edits."],
    ["profile.ts", [
      ["profile", "Run", "Tests profile.ts"],
      reuse("cart"),
      reuse("checkout")
    ], "Only the profile suite depends on profile.ts."],
    ["tsconfig.json", tests.map(test => [test, "Run", "Uses tsconfig.json"]),
      "All three suites depend on this configuration, so all three run."]
  ]
  return h.div.class("circuit").attr("role", "group").attr("aria-label", "Example of affected checks").children(
    h.div.class("wires").attr("aria-hidden", "true").children("{{circuit}}"),
    h.div.class("edits").attr("role", "radiogroup").attr("aria-labelledby", "edit-heading").children(
      h.p.attr("id", "edit-heading").children("Choose a file to change"),
      ...examples.map(([file], i) => {
        const choice = h.input.attr("type", "radio").attr("name", "edit").attr("value", file)
        return h.label.children(i === 0 ? choice.attr("checked", "") : choice, h.span.children(file))
      })
    ),
    h.div.class("decisions").attr("role", "region").attr("aria-labelledby", "plan-heading")
      .attr("aria-live", "polite").attr("aria-atomic", "true").children(
        h.p.attr("id", "plan-heading").children("What runs and why"),
        ...examples.map(([file, rows, reason]) => h.div.class("plan").attr("data-edit", file).children(
          ...rows.map(([test, status, why]) => h.div.class(status === "Reused" ? "reuse" : "run").children(
            h.code.children(test + ".test.ts"), h.span.children(status), h.small.children(why)
          )),
          h.p.class("reason").children(reason)
        ))
      )
  )
}

function t3code(h) {
  return h.section.class("case-study").attr("id", "t3code").attr("aria-labelledby", "t3code-heading").children(
    h.div.children(
      h.h2.attr("id", "t3code-heading").children("T3 Code web unit tests"),
      h.p.class("metric").children("149 s ", h.span.children("→ 16 s")),
      h.p.children("Median across 30 merges · full suite vs. affected tests")
    ),
    h.div.children(
      h.strong.children("0 mismatches · 2 slower runs"),
      h.p.children("The preview ran 2,401 of 11,280 test files across all merges. The comparison used parent results for the rest. Times exclude queueing, installation and warmup."),
      h.a.attr("href", "https://github.com/smithersai/t3code/pull/4").children("See the method and all 30 results ↗")
    )
  )
}

const targets = repo + "/blob/main/packages/smithers/build/targets/docs/"
const recipes = targets + "reference/cheat-sheet.md#"
const typescript = recipes + "typescript-testing-linting-and-documentation"
const integrations = [
  ["TypeScript", "S.TsBuild", "Type-check without emitting files.", typescript],
  ["Vite and Vitest", "S.Vitest", "Rerun tests affected by an edit.", repo + "/tree/main/nix/whatsabi#check-an-edit"],
  ["ESLint", "S.EsLint", "Track lint rules alongside source files.", typescript],
  ["Biome", "S.BiomeCheck", "Check lint and formatting together.", typescript],
  ["dprint", "S.Dprint", "Keep tests cached when only formatting changes.", typescript],
  ["pnpm", "S.Pnpm.Install", "Install dependencies from the lockfile.", targets + "guides/nix.md#export-native-packages-and-checks"],
  ["Bun workspaces", "smithers-bun init", "Preview build and lint tasks from your manifests.", repo + "/tree/main/packages/smithers/build/build-cli/bun"],
  ["GitHub Actions", "S.Github.CiGen", "Generate workflows alongside your own YAML.", recipes + "git-github-repositories-publishing-and-memory"],
  ["Docker", "S.Docker.Serve", "Wait for a service to be ready before testing.", targets + "reference/targets.md#smithersdocker"]
]

function integrationList(h) {
  return h.section.class("integrations").attr("aria-labelledby", "integrations-title").children(
    h.h2.attr("id", "integrations-title").children("Integrations"),
    h.ul.children(...integrations.map(([name, api, detail, url]) =>
      h.li.children(h.a.attr("href", url).children(
        h.strong.children(name),
        h.span.children(detail),
        h.code.children(api)
      ))
    ))
  )
}

function packageExample(h) {
  const keyword = word => h.span.children(word)
  return h.figure.class("package-example").children(
    h.figcaption.children("PACKAGE.ts"),
    h.pre.children(h.code.children(
      keyword("import"), ' { Smithers as S } from "@smthrs/targets"\n\n',
      keyword("const"), " install = S.Pnpm.Install()\n",
      keyword("const"), " test = S.Vitest({ deps: [install] })\n\n",
      keyword("export const"), " Package = S.Package({\n",
      "  targets: { install, test }\n",
      "})"
    ))
  )
}

function landing(h) {
  return h.main.class("hero").attr("id", "main").children(
    h.div.class("intro").children(
      h.div.class("pipeline").children("{{pipeline}}"),
      h.div.class("pitch").children(
        h.h1.children("Smithers CI"),
        h.p.class("tagline").children(h.em.children("Run less CI"), " after each ", h.span.children("TypeScript edit.")),
        h.p.class("lead").children(lead),
        h.div.class("dock").attr("id", "benchmark").children(
          copyPrompt(h, "benchmark", benchmark, true),
          h.a.class("preview-link").attr("href", "/docs").children("Read docs")
        )
      )
    ),
    h.section.class("demo").attr("id", "demo").children(
      h.h2.children("How it works"),
      editExample(h)
    ),
    t3code(h),
    h.div.class("features").children(
      feature(h, "affected", "Reuse passing checks",
        "Smithers traces which checks depend on your edit. It reuses a pass only when the inputs match.",
        "/docs/getting-started/affected", "Run affected checks"),
      feature(h, "classifier", "Find likely failures sooner",
        "Smithers learns from your past pull requests to order ready checks by risk. A prediction cannot pass a check.",
        "/docs/predictive-ci", "How it works"),
      feature(h, "early", "Start drafting while CI runs",
        "A likely pass lets your agent start a draft while CI is still running. Wait for every required check to pass before merging.",
        "/docs/predictive-ci#read-the-early-signal", "Use the early signal"),
      integrationList(h),
      feature(h, "ci-as-code", "Configure your CI as code",
        "Use the same checks locally and in CI. This example runs Vitest after pnpm installs your dependencies.",
        repo + "/blob/main/packages/smithers/build/docs/reference/targets/vitest.md", "Configure Vitest", packageExample(h)),
      feature(h, "nix", "Bring your own Nix flake",
        ["If you use Nix, pin tools with your dev shell or export checks to ", h.code.children("nix flake check"), "."],
        targets + "guides/nix.md", "Set up Nix")
    ),
    h.section.class("results").attr("id", "results").children(
      h.div.children(
        h.h2.children("Inside the benchmarks"),
        h.p.class("lead").children("Compare warm TypeScript checks, a simulated failure and the early signals that held up."),
        h.a.class("more").attr("href", "/docs/about/benchmarks").children("Explore the data")
      ),
      heroTrace(h)
    ),
    inquiry(h)
  )
}

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")
const generated = "<!-- Generated by packages/ci/scripts/site/build.mjs -->"

async function render(title, description, path, content) {
  const html = await renderView("SmithersCI", h => h.div.children(
      path === "/" ? h.a.class("skip").attr("href", "#main").children("Skip to content") : "",
      h.header.children(
        h.a.class("logo").attr("href", "/").attr("aria-label", "Smithers CI home").children(
          ...(path === "/" ? ["{{emblem}}", "Smithers CI"] : ["{{mark}}", h.b.children("CI")])
        ),
        h.nav.attr("aria-label", "Resources").children(
          path === "/" ? h.a.attr("href", "#demo").children("How it works") : "",
          h.a.attr("href", "/blog/launch").children("Launch"),
          h.a.attr("href", "/docs/about/benchmarks").children("Benchmarks"),
          h.a.attr("href", "/docs").children("Docs"),
          path === "/" ? h.a.attr("href", "#contact").children("Work with us") : "",
          h.a.attr("href", repo + "/tree/main/packages/ci").children("GitHub ↗")
        )
      ),
      content(h),
      path === "/" ? h.footer.children(
        h.a.attr("href", "https://smithers.sh").children("Smithers"),
        h.a.class("mobile").attr("href", "/blog/launch").children("Launch"),
        h.a.class("mobile").attr("href", "/docs/about/benchmarks").children("Benchmarks"),
        h.a.attr("href", "#top").children("Back to top ↑")
      ) : h.footer.children(h.a.attr("href", "https://smithers.sh").children("Smithers"), h.span.children("Local CI is open source."))
    ))
  const body = html.replace(/{{(mark|emblem|pipeline|copy|preview|classifier|affected|early|nix|circuit)}}/g, (_, name) =>
    asset(name + ".svg").replaceAll("{{elapsed}}", String(earlyPercent)))
  return `<!doctype html>
${generated}
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="${path === "/" ? "dark" : "light dark"}">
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
${body.includes('class="prompt"') ? "<script>\n" + asset("copy.js") + (path === "/" ? "\n" + asset("inspect.js") + "\n" + asset("inquiry.js") : "") + "\n</script>" : ""}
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
        Blockquote: (h, quote, children) => {
          const message = quote.blocks[0]?.content?.map(node => node.value ?? node.url).join("")
          if (message === benchmark) return copyPrompt(h, "benchmark", benchmark)
          if (message === setup) return copyPrompt(h, "pnpm", setup)
          return Markdown.defaultViews.Blockquote(h, quote, children)
        },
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
  pages.set("index.html", await render("Run less CI after each TypeScript edit", lead, "/", landing))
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
      "# Smithers CI", "", "> Smithers CI supports TypeScript projects only. Compare CI times on past commits. Reuse unchanged checks. Predictive ordering is an opt-in preview.",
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
