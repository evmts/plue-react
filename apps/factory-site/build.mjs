// Server-rendered with @effect/ui from docs/libraries.md, like the CI site.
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
const lead = "Build an app from editable prompts. Change one requirement and Smithers reuses the work that still fits. Coding agents write only the missing pieces, then the tests run."
const prompt = `Read ${starter}/SKILL.md and ${starter}/assets/starter.vibe. Help me turn one feature in this repository into a Smithers coding factory. Ask what should work and how to prove it. Show me the proposed file owners, dependencies and acceptance test. Then build a local example, verify it from an empty workspace, change one requirement and show which steps ran again. Keep private data and hidden tests out of prompts. Use no paid models, publishing or external writes without my approval.`
const commands = `git clone ${apron}.git
cd apron-client-factory
bun run prepare:factory
node factory/choose.mjs --inbox mentions --out .vibe/mine.json
node factory/generate.mjs --product .vibe/mine.json --plan
node factory/generate.mjs --product .vibe/mine.json --build --preview`

// From recorded Apron authoring runs.
const source = apron + "/blob/c5ea0859e6a79747bf8cd3bc4fbcc0657829b8d1/factory/authoring.json"
const steps = ["Spec", "Contracts", "Reducer", "Inbox", "Composer", "Workflow", "Integration"]
const cases = [
  ["mentions", "Mentions first", [3, 6], "Putting mentions first changed two files in Apron Relay, a chat app. Smithers reused the other five, and the desktop checks passed."],
  ["language", "Swift → Rust", [1, 2, 3, 4, 5, 6], "Only the architecture spec carried over. The first Rust build compiled, then failed 6 of 30 protocol cases."],
  ["fix", "Fix updates", [2, 6], "Clarifying batched room updates and Undo rebuilt the reducer and integration. All 30 protocol cases passed."]
]

const payoffs = [
  ["Correct the shared brief", "We clarified how to apply a batch and when to replace the list of resolved messages. Smithers regenerated two files in each language. Both versions passed all 30 protocol cases."],
  ["Keep two versions side by side", "Save a different brief for people who want mentions first. Both inboxes can share the same composer, message handling and tests."],
  ["Replay without a model", "Start in an empty folder and restore the exact files you reviewed. Each record links the output to the prompt, model and inputs that produced it."]
]

function button(h, id, label) {
  return h.button.attr("type", "button").attr("data-copy-target", id).attr("hidden", "")
    .children("{{copy}}", h.span.attr("aria-live", "polite").children(label))
}

function comparison(h) {
  return h.section.class("comparison").attr("id", "example").attr("aria-label", "Recorded runs of the Apron Relay factory").children(
    h.div.class("circuit").children(
      h.div.class("wires").attr("aria-hidden", "true").children("{{circuit}}"),
      h.div.class("edits").attr("role", "radiogroup").attr("aria-label", "Compare changes to the Apron client").children(
        h.p.children("Change the brief"),
        ...cases.map(([id, name], i) => {
          const radio = h.input.attr("type", "radio").attr("name", "change").attr("value", id)
          return h.label.children(i ? radio : radio.attr("checked", ""), h.span.children(name))
        })
      ),
      h.div.class("decisions").attr("aria-live", "polite").children(
        h.p.children("Apron Relay · Recorded run"),
        ...cases.map(([id, , changed], i) =>
          h.div.class("plan " + id).children(
            h.div.class("reuse").children(h.code.children("Reused"), h.span.children((steps.length - changed.length) + " of 7")),
            h.div.children(h.code.children("Regenerated"), h.span.children(changed.length + " of 7")),
            h.div.class(i === 1 ? "failed" : "reuse").children(h.code.children(i ? "Protocol" : "Desktop"), h.span.children(i === 1 ? "6 failed" : "Passed"))
          )
        )
      )
    ),
    h.div.class("breakdown").children(
      ...cases.map(([id, , changed, explanation]) =>
        h.div.class("trace " + id).children(
          h.div.class("stages").children(...steps.map((name, i) =>
            h.div.class(changed.includes(i) ? "new" : "kept").children(
              h.span.attr("aria-hidden", "true").children(changed.includes(i) ? "↻" : "✓"),
              h.span.class("visually-hidden").children(changed.includes(i) ? "Regenerated " : "Reused "), name
            )
          )),
          h.p.children(explanation)
        )
      ),
      h.a.attr("href", source).children("Inspect the run records ↗")
    )
  )
}

const guide = [
  ["01", "Write a testable brief", "For an inbox, ask for mentions first and oldest first within each group. A message for @alexander should never count as a mention of @alex.", starter + "/SKILL.md", "Read the factory skill"],
  ["02", "Give every file an owner", "Declare the files each step reads and the file it writes. Build shared contracts first so the inbox, composer and other steps run in parallel. An inbox edit can leave the composer untouched.", apron + "/blob/main/factory/ApronFactory.vibe", "Explore the Apron flow"],
  ["03", "Test before generating", "Assign a separate agent to write tests from the brief, and keep hidden acceptance cases out of implementation prompts. Compile each feature as it arrives, then run the full suite on the assembled app.", apron + "/blob/main/.agents/skills/apron-testing/SKILL.md", "See the acceptance checks"],
  ["04", "Replay from an empty folder", "Save the prompt, model, input hashes and output for each step. Try one edit, see which steps reuse verified records, and recheck the finished app every time.", apron + "/blob/main/NOTICE.md#how-to-inspect-the-run", "Trace a real replay"]
]

const action = `AgentFiles.make({
  name: "relay/inbox",
  reads: ["src/types.vibe", "docs/inbox.md", "test/inbox.vibe"],
  writes: ["src/inbox.vibe"],
  prompt: "Show unread mentions first. Keep each group in time order.",
  seat: AgentFiles.route(seats, "implementation"),
  system: ["Use only mounted inputs. Write only the declared output."],
})`

function view(h) {
  return h.div.children(
    h.a.class("skip home-only").attr("href", "#main").children("Skip to content"),
    h.a.class("skip docs-only").attr("href", docs).children("Skip to content"),
    h.header.children(
      h.a.class("logo").attr("href", "/").attr("aria-label", "Smithers Factory home").children("{{mark}}", h.b.children("Factory")),
      h.nav.attr("aria-label", "Resources").children(
        h.a.attr("href", "#guide").children("Guide"),
        h.a.attr("href", "#try").children("Try Apron"),
        h.a.attr("href", dashboard).children("VibeLang ↗"),
        h.a.attr("href", repo).children("GitHub ↗")
      )
    ),
    h.main.class("hero").attr("id", "main").children(
      h.div.class("intro").children(
        h.div.class("pitch").children(
          h.h1.children(h.em.children("Change the brief."), " ", h.span.children("Keep what works.")),
          h.p.class("lead").children(lead),
          h.div.class("dock").children(
            h.div.class("prompt").children(
              button(h, "prompt", "Copy starter prompt"),
              h.details.children(h.summary.children("Preview prompt"), h.p.attr("id", "prompt").attr("role", "region").attr("aria-label", "Starter prompt").attr("tabindex", "0").children(prompt))
            ),
            h.a.class("preview-link").attr("href", docs).children("Read the docs")
          )
        ),
        comparison(h)
      ),
      h.section.class("results thesis").attr("id", "why").children(
        h.div.children(
          h.span.class("kicker").children("Why it matters"),
          h.h2.children("One fix for two languages"),
          h.p.class("lead").children("The first Swift and Rust versions of Apron Relay both compiled. Both failed the same six tests. The brief left out how to handle a batch of room updates. Rust also got Undo wrong."),
          h.a.class("more").attr("href", docs).children("Read how Factory works")
        ),
        h.div.class("outcomes").children(...payoffs.map(([title, text]) =>
          h.div.class("outcome").children(h.h3.children(title), h.p.children(text))
        ))
      ),
      h.div.class("features").attr("id", "guide").children(...guide.map(([n, title, text, url, cta]) =>
        h.section.class("mechanism").children(h.div.children(
          h.span.class("kicker").children("Step " + n), h.h2.children(title), h.p.class("lead").children(text),
          h.a.attr("href", url).children(cta + " ↗")
        ))
      )),
      h.section.class("results try").children(
        h.div.children(
          h.span.class("kicker").children("Inside the flow"),
          h.h2.children("Define one agent’s job"),
          h.p.class("lead").children("Adapt this step in the VibeLang starter. The inbox agent reads the shared types, brief, and tests, and writes one file. A composer agent can run alongside it without waiting."),
          h.p.class("requirements").children("Connect steps with AgentFiles.pipeline, then wrap them in Flow.make. Pass your chosen models as seats."),
          h.a.class("more").attr("href", starter + "/assets/starter.vibe").children("Read the complete starter ↗")
        ),
        h.div.class("terminal-block").children(
          h.div.class("bar prompt").children(h.b.children("VibeLang · Example"), button(h, "action", "Copy code")),
          h.pre.children(h.code.attr("id", "action").children(action))
        )
      ),
      h.section.class("results try").attr("id", "try").children(
        h.div.children(
          h.span.class("kicker").children("Run it locally"),
          h.h2.children("Build your own Relay"),
          h.p.class("lead").children("Putting mentions first originally took two new files. Both are now recorded, so you can replay all seven steps without a model. Build the Swift core with the shared macOS interface and capture eight screenshots."),
          h.p.class("requirements").children("Requires Apple Silicon, macOS 14+, Node 24, Bun and Xcode Command Line Tools."),
          h.a.class("more").attr("href", apron).children("Explore the Apron factory ↗")
        ),
        h.div.class("terminal-block").children(
          h.div.class("bar prompt").children(h.b.children("Terminal"), button(h, "commands", "Copy commands")),
          h.pre.children(h.code.attr("id", "commands").children(commands))
        )
      ),
      h.article.attr("id", "docs").attr("tabindex", "-1").children(
        h.a.attr("href", "#main").children("← Factory home"),
        h.h1.children("Smithers Factory"),
        "{{guide}}",
        h.a.attr("href", "#main").children("← Back to the example")
      )
    ),
    h.footer.children(
      h.a.attr("href", "https://smithers.sh").children("Smithers"),
      h.a.class("home-only").attr("href", docs).children("Docs"),
      h.a.attr("href", "https://ci.smithers.sh").children("Smithers CI ↗"),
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
  const input = siteBody(markdown).replaceAll('](/docs/', '](https://smithers.sh/docs/')
  return execFileSync("bun", ["-e", "process.stdout.write(Bun.markdown.html(await Bun.stdin.text()))"], {
    input, encoding: "utf8"
  })
}

export async function build() {
  const html = await renderView("SmithersFactory", view)
  const body = html.replace("{{guide}}", guideHtml).replace(/{{(mark|copy|circuit)}}/g, (_, name) => asset(name + ".svg"))
  const css = readFileSync(join(import.meta.dirname, "factory.css"), "utf8")
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Smithers Factory · Change the brief. Keep what works.</title>
<meta name="description" content="${lead}">
<meta property="og:title" content="Smithers Factory · Change the brief. Keep what works.">
<meta property="og:description" content="${lead}">
<meta property="og:url" content="https://factory.smithers.sh/">
<link rel="canonical" href="https://factory.smithers.sh/">
<link rel="icon" href="data:,">
<style>${asset("style.css")}\n${typography()}\n${asset("home.css")}\n${css}</style>
</head>
<body class="home factory" id="top">${body}<script>${asset("copy.js")}</script></body>
</html>\n`
}

if (import.meta.main) {
  const dir = join(import.meta.dirname, "dist")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "index.html"), await build())
  writeFileSync(join(dir, "_headers"), "/\n  Cache-Control: public, max-age=300\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Content-Type-Options: nosniff\n")
}
