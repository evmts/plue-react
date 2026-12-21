import { readFileSync } from "node:fs"
import { join } from "node:path"
import { option } from "./controls.mjs"

function toolIcon(h, file) {
  const types = { svg: "svg+xml", png: "png", ico: "x-icon", jpg: "jpeg" }
  const data = readFileSync(join(import.meta.dirname, "tools", file)).toString("base64")
  return h.img.attr("alt", "").attr("src", "data:image/" + types[file.split(".").pop()] + ";base64," + data)
}

export function copyPrompt(h, id, message, preview = false) {
  // The agent icons and hover preview on the homepage are inspired by Flue, https://flueframework.com/
  const icon = preview
    ? h.span.class("agents").attr("aria-hidden", "true").children(
      ...["claude-code", "openai", "pi", "opencode"].map(name => toolIcon(h, name + ".svg"))
    )
    : "{{copy}}"
  const label = preview ? "Copy Prompt"
    : id === "benchmark" ? "Copy benchmark prompt"
    : id === "t3code" ? "Copy T3 dry-run prompt"
    : "Copy prompt"
  const text = h.p.attr("id", "prompt-" + id).children(message)
  const button = h.button.class(preview ? "action primary" : "panel-action").attr("type", "button").attr("data-copy-target", "prompt-" + id).attr("hidden", "")
    .children(icon, h.span.attr("aria-live", "polite").children(label))
  if (!preview) return h.div.class("prompt").children(text, button)
  return h.div.class("prompt").children(
    button,
    h.details.children(h.summary.class("action").attr("aria-label", "Preview prompt").children("Preview prompt"), text)
  )
}

// A small dependency graph. The checkout suite uses the cart. Every suite
// reads the compiler config. Radio controls keep the example usable without JS.
export function editExample(h) {
  const tests = ["cart", "checkout", "profile"]
  const reuse = test => [test, "Reused", "Inputs match a previous pass"]
  const examples = [
    ["cart.ts", [
      ["cart", "Run first", "Tests cart.ts"],
      ["checkout", "Run", "Imports cart.ts"],
      reuse("profile")
    ]],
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
      ...examples.map(([file], i) => option(h, "edit", file, file, i === 0))
    ),
    h.div.class("decisions").attr("role", "region").attr("aria-labelledby", "plan-heading")
      .attr("aria-live", "polite").attr("aria-atomic", "true").children(
        h.p.attr("id", "plan-heading").children("What runs and why"),
        ...examples.map(([file, rows, reason]) => h.div.class("plan").attr("data-edit", file).children(
          ...rows.map(([test, status, why]) => h.div.class(status === "Reused" ? "reuse" : "run").children(
            h.code.children(test + ".test.ts"), h.span.children(status), h.small.children(why)
          )),
          ...(reason ? [h.p.class("reason").children(reason)] : [])
        ))
      )
  )
}

const toolGuide = "/docs/reference/typescript-tools"
export const slugify = label => label.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")

export function bringYourOwnAgent(h) {
  const agents = [
    ["Claude Code", "claude-code.svg"],
    ["Codex", "codex.svg"],
    ["Cursor", "cursor.svg"],
    ["OpenCode", "opencode.svg"],
    ["Pi", "pi.svg"],
    ["Gemini CLI", "gemini.svg"],
    ["GitHub Copilot", "copilot.svg"],
    ["Windsurf", "windsurf.svg"]
  ]
  return h.section.class("mechanism byoa").attr("id", "agents").attr("aria-labelledby", "agents-heading").children(
    h.div.children(
      h.h2.attr("id", "agents-heading").children("Bring your own agent"),
      h.p.class("lead").children("Available as an MCP server or agent skill—plugs into any coding agent to run CI."),
      h.div.class("agent-logos").attr("aria-label", "Supported coding agents").children(
        ...agents.map(([name, file]) => h.span.class("agent-chip").attr("title", name).children(
          toolIcon(h, file),
          h.span.children(name)
        ))
      ),
      h.a.attr("href", "/docs/getting-started/agents").children("Connect your agent →")
    ),
    h.a.class("diagram").attr("href", "/docs/getting-started/agents").children("{{agents}}")
  )
}

export function ecosystem(h) {
  const tools = [
    ["TypeScript", "typescript-icon.svg"], ["Vitest", "vitest.svg"], ["Vite", "vite-icon.svg"],
    ["VibeLang", "vibelang.svg"], ["Rspack", "rspack.png"], ["tsup"], ["TypeDoc", "typedoc.ico"],
    ["ESLint", "eslint.svg"], ["Biome", "biomejs-icon.svg"], ["Knip", "knip.svg"],
    ["depcheck", "depcheck.jpg"], ["dprint"], ["publint", "publint.png"], ["Are the types wrong?", "attw.png"],
    ["Node.js", "nodejs-icon.svg"], ["Bun", "bun.svg"], ["pnpm", "pnpm.svg"], ["npm", "npm-icon.svg"], ["Yarn", "yarn.svg"],
    ["sort-package-json"], ["mise", "mise.png"],
    ["GitHub Actions", "github-actions.svg"], ["Docker", "docker-icon.svg"],
    ["Changesets", "changesets.svg"], ["JSR", "jsr.svg"]
  ]
  const planned = [
    ["Rust", "rust.svg"],
    ["Go", "go.svg"],
    ["Python", "python.svg"],
    ["Zig", "zig.svg"],
    ["Bazel", "bazel.svg"],
    ["Swift", "swift.svg"]
  ]
  return h.section.class("ecosystem").attr("aria-labelledby", "tool-heading").children(
    h.h2.attr("id", "tool-heading").children("Optimized across the TypeScript ecosystem"),
    h.div.class("ecosystem-grid").children(
      ...tools.map(([name, file]) => h.a.attr("href", toolGuide + "#" + slugify(name))
        .attr("aria-label", name).attr("title", name)
        .children(file ? toolIcon(h, file) : h.strong.children(name)))
    ),
    h.div.class("ecosystem-planned").children(
      h.p.children("Further optimization planned for:"),
      h.div.class("planned-logos").attr("aria-label", "Planned ecosystems").children(
        ...planned.map(([name, file]) => h.span.class("planned-logo").attr("title", name).attr("aria-label", name).children(
          toolIcon(h, file)
        ))
      )
    )
  )
}

export function packageExample(h) {
  const examples = [
    ["Test", "test", `S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  units: "file"
}).provide(pnpmInstall)`],
    ["Types", "types", `S.Typecheck({
  srcs: [S.glob("src/**/*.ts")],
  tsconfig: S.file("tsconfig.json"),
  buildMode: false, incremental: false
}).provide(pnpmInstall)`],
    ["Lint", "lint", `S.EsLint({
  sources: [S.glob("src/**/*.ts")],
  configs: [S.file("eslint.config.js")],
  maxWarnings: 0, fix: false
}).provide(pnpmInstall)`],
    ["Build", "build", `S.TsBuild({
  srcs: [S.glob("src/**/*.ts")],
  entries: [S.file("src/index.ts")],
  tsconfig: S.file("tsconfig.json"),
  tool: { name: "tsc" },
  format: "esm", outDir: "dist"
}).provide(pnpmInstall)`]
  ]
  const keyword = word => h.span.children(word)
  return h.figure.class("package-example").children(
    h.figcaption.children("PACKAGE.ts"),
    h.button.attr("type", "button").attr("hidden", "").attr("aria-label", "Pause examples").children(),
    ...examples.flatMap(([label, name, target], i) => {
      return [
        option(h, "package", name, label, i === 0),
        h.pre.children(h.code.children(
          keyword("import"), ' { Smithers as S } from "@smthrs/targets"\n\n',
          keyword("const"), " pnpmInstall = S.Pnpm.Install()\n",
          keyword("const"), " " + name + " = " + target + "\n\n",
          keyword("export const"), " Package = S.Package({\n",
          "  targets: { pnpmInstall, " + name + " }\n",
          "})"
        ))
      ]
    })
  )
}

export function cloudSection(h) {
  return h.section.class("cloud-section").attr("id", "cloud").attr("aria-labelledby", "cloud-heading").children(
    h.div.class("cloud-header").children(
      h.p.class("cloud-eyebrow").children("Invite-only private alpha"),
      h.h2.attr("id", "cloud-heading").children("Smithers Cloud"),
      h.p.class("lead").children("Share passing checks from main with your agents and pull requests. When the inputs match, they can reuse the result."),
      h.div.class("try-actions").children(
        h.a.class("cloud-docs-link").attr("href", "/invite").children("Request an invite →"),
        h.a.class("preview-link action").attr("href", "/docs/cloud").children("Read Cloud docs")
      ),
      h.p.class("cloud-note").children("We review each private waitlist request. Local and self-hosted CI are free without signup.")
    ),
    h.div.class("diagram cloud-diagram").children("{{cloud-reuse}}")
  )
}

export function promptActions(h, promptText) {
  return h.div.class("local-actions").children(
    copyPrompt(h, "benchmark", promptText, true),
    h.a.class("preview-link action").attr("href", "/docs/getting-started/quickstart").children("Quickstart"),
    h.a.class("preview-link action").attr("href", "#cloud").children("Smithers Cloud")
  )
}
