#!/usr/bin/env node
/**
 * Renders the public Smithers copy from src/data/project.json.
 *
 * The JSON is the one human-edited source for the project description,
 * support policy, tagline, overview animation, and introductory commands. This generator owns
 * the root README, the matching regions of the docs overview, and the root
 * manifest description. PACKAGE.ts makes both writing and drift checking part
 * of the target graph.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const site = resolve(here, "..")
const root = resolve(site, "../..")
const check = process.argv.includes("--check")
const project = JSON.parse(readFileSync(join(site, "src/data/project.json"), "utf8"))

const requiredString = (value, path) => {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`project.json ${path} must be a non-empty string`)
  return value
}

const description = requiredString(project.description, "description")
const supportSummary = requiredString(project.support?.summary, "support.summary")
/** The support policy in one line; the support matrix holds the evidence. `docs` is the docs origin for links. */
const supportSection = (docs) => `## Supported platforms

${supportSummary} See the [support matrix](${docs}/docs/reference/support-matrix/).`
const tagline = requiredString(project.tagline, "tagline")
const animation = {
  dark: requiredString(project.animation?.dark, "animation.dark"),
  light: requiredString(project.animation?.light, "animation.light"),
  alt: requiredString(project.animation?.alt, "animation.alt")
}
const cliInstall = requiredString(project.install?.cli, "install.cli")
const cliVersion = /^npm install -g @smthrs\/cli@(\d+\.\d+\.\d+(?:-rc\.\d+)?)$/.exec(cliInstall)?.[1]
if (!cliVersion) throw new Error("project.json install.cli must pin the published CLI version")
if (!Array.isArray(project.install?.getStarted) || project.install.getStarted.length === 0) {
  throw new Error("project.json install.getStarted must be a non-empty array")
}
const getStarted = project.install.getStarted.map((command, index) =>
  requiredString(command, `install.getStarted[${index}]`)
)

const logo = String.raw`<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>`

const readme = `<!-- Generated from apps/site/src/data/project.json by apps/site/scripts/generate-project-copy.mjs. -->

${logo}

<p align="center"><strong>${tagline}</strong></p>

<p align="center">
  <a href="https://smithers.sh/docs/">Docs</a> ·
  <a href="https://smithers.sh/docs/local-quickstart/">Local Quickstart</a> ·
  <a href="https://ci.smithers.sh">Fast CI</a> ·
  <a href="https://bazel.smithers.sh">Bazel Guide</a> ·
  <a href="https://smithers.sh/migration/1.0/">0.x to 1.0 Migration</a> ·
  <a href="https://smithers.sh">smithers.sh</a>
</p>

## Overview

${description}

Smithers runs coding-agent backpressure as a typed **flow** on [Effect 4](https://effect.website) built around two choices:

1. **Plan before running.** \`Action.make\` declares pure schemas without implementation code. \`Flow.make\` runs once in memory over inert placeholders (\`Plan.Node.bindPlanned\`) and builds a step graph you can print before opening a database or spending a token.
2. **Identify steps by what they read, not where they sit.** Opt-in steps declare an \`idempotencyKey\`, a hard \`fileBoundary\`, an \`implementationVersion\` attested in \`toLayer\`, and \`Action.layerCacheEnvironment\`. Downstream keys hash settled upstream output bytes, so appending a step or rerunning an upstream step with identical bytes keeps eligible work instead of restarting from step 1.

## Change a flow and keep the work

Zero build step on Node.js 22.19+ (using the published release candidate and its Effect peer):

\`\`\`bash
mkdir fix && cd fix
npm init -y && npm pkg set type=module
npm install @smthrs/platform-node@${cliVersion} @smthrs/flows@${cliVersion} effect@4.1.1
\`\`\`

Copy \`fix.ts\` and the real \`workspace/math.test.mjs\` test file from [Change a flow and keep the work](./packages/smithers/flows/docs/guides/change-a-flow-and-keep-the-work.md):

\`\`\`bash
node fix.ts --plan
\`\`\`

\`\`\`text
will run  fix/MakePlan
will run  fix/RunTests
2 steps planned. Nothing has run.
\`\`\`

Run \`node fix.ts\` (\`2 of 2 steps ran\` with a real \`node --test\` pass). Append \`then((result) => WriteReport.call({ result }))\` to \`Fix\` and run \`node fix.ts\` again:

\`\`\`text
ran       fix/WriteReport
result    report: math.test.mjs passed (spec): plan for #42
1 of 3 steps ran
\`\`\`

Break \`workspace/math.test.mjs\` (\`assert.equal(1 + 1, 3)\`) and rerun: \`MakePlan\` stays reused while \`RunTests\` misses its SHA-256 \`fileBoundary\` digest, runs \`node --test\`, and fails red before \`WriteReport\` executes.

In the five-case experiment in [How Smithers Flows work](./packages/smithers/flows/docs/concepts/how-it-works.md) (\`fix/Plan -> fix/Test -> fix/Report\`):

| What changed | \`Plan\` | \`Test\` | \`Report\` | Steps that ran |
| --- | --- | --- | --- | --- |
| Restart after a crash (2-step flow) | reused | ran | | 1 of 2 |
| Add a third step (\`Report\`) | reused | reused | ran | 1 of 3 |
| Edit middle step (\`Test\`), same output bytes | reused | ran | reused | 1 of 3 |
| First step (\`Plan\`) reruns, same output bytes | ran | reused | reused | 1 of 3 |
| Change the input (in that fixture) | ran | ran | ran | 3 of 3 |

## Smithers CI: CI that optimizes itself to your codebase (\`smithers-ci\`)

[Smithers CI](https://ci.smithers.sh) is fast, correct CI that optimizes itself to your codebase, tracing exact file inputs to reuse unchanged checks and learning from past PRs to run likely failures first on your existing CI. Try the local preview in a trusted TypeScript checkout on Linux with working bubblewrap, Git, the Node.js release in [the quickstart](https://ci.smithers.sh/docs/getting-started/quickstart) and your project’s tools.

\`\`\`bash
bunx smithers-ci@${cliVersion} --commits 10
\`\`\`

Keep the version pin so every run uses the same CLI. Use \`npx smithers-ci@${cliVersion} --commits 10\` with npm.

A full run needs at least 11 first-parent commits. Smithers uses one for warmup and measures the next ten. Check [which jobs ran](./packages/ci/docs/getting-started/quickstart.md) and whether their results agree before comparing times. Replay exits \`1\` on a mismatch. A short check can take longer to record than to run again. The [benchmarks](./packages/ci/docs/about/benchmarks.md) cover specific workloads, including warm offline checks on WhatsABI and a simulation with four workers. Keep your existing checks required while comparing workflows.

## Open Smithers (\`smithers.sh\`)

Open [smithers.sh](https://smithers.sh) in your browser (public GitHub repositories under 100 files and 4 MiB).
Explore files, review diffs and runs, fork in one click, or attach your own agent (Claude Code, Codex, Antigravity, Cursor) over BYOA MCP.
Follow the [app quickstart](https://smithers.sh/docs/quickstart/).

For local execution and authoring, use the CLI and libraries described below.

${supportSection("https://smithers.sh")}

## Install

The libraries install from npm; start with the
[Flows quickstart](./packages/smithers/flows/docs/quickstart.md) or [Change a flow and keep the work](./packages/smithers/flows/docs/guides/change-a-flow-and-keep-the-work.md). Install the \`@smthrs/cli\` package from npm to get the \`smthrs\` command
([Installation](https://smithers.sh/docs/installation/#install-the-cli)):

\`\`\`bash
${cliInstall}
\`\`\`

## Get started

Run these commands from your project directory. Before launching, edit the
scaffolded flow and configure the credential its \`model:\` field requires.
The [CLI quickstart](https://smithers.sh/docs/cli-quickstart/) covers each step.

\`\`\`bash
${getStarted.join("\n")}
\`\`\`

> [!TIP]
> Coming from Smithers 0.x? Run \`npx @smthrs/cli@next migrate\` to generate a non-destructive migration report (\`.smithers-migrate/report.md\`) before editing source. See [Upgrade from 0.x to 1.0](https://smithers.sh/migration/1.0/).

## The Smithers ecosystem

Smithers (\`smithersai/smithers\`, [smithers.sh](https://smithers.sh)) is the general-purpose core of the \`smithersai/*\` ecosystem: durable TypeScript and VibeLang workflows with a build system's cache (\`smthrs\` CLI, \`@smthrs/*\` Effect SDK, approvals, retries, Smithers Cloud coding factory, MCP, and wiki/audit/home projections).

| Layer | Repository | Role |
| --- | --- | --- |
| **Core platform** | [\`smithersai/smithers\`](https://github.com/smithersai/smithers) ([smithers.sh](https://smithers.sh)) | Durable workflow engine, \`smthrs\` CLI, \`@smthrs/*\` Effect SDK, and Smithers Cloud coding factory (this repository). |
| **Language layer** | [\`smithersai/vibelang\`](https://github.com/smithersai/vibelang) ([vibelang.sh](https://vibelang.sh)) | Domain-specific language layer (\`.vibe\`) on TypeScript and Effect; powers VibeLang durable flows and workspace packages. |
| **Incremental CI** | [\`smithers-ci\`](./packages/ci/README.md) ([ci.smithers.sh](https://ci.smithers.sh)) | The published \`smithers-ci\` CLI supports kernel-recorded incremental checks (\`smthrs-observe\`), predictive failure ordering, replay benchmarking, and cached GitHub Actions workflows. [\`smithersai/smithers-ci\`](https://github.com/smithersai/smithers-ci) hosts the Factory simulator and its Lighthouse audits. |
| **CI dispatch** | [\`smithersai/action\`](https://github.com/smithersai/action) | Official GitHub Action delegating repository CI workflows to Smithers Cloud. |
| **VCS & sandbox hub** | [\`smithersai/hub\`](https://github.com/smithersai/hub) | Layer 1 CitC VCS Hub and sandbox coordination layer (content-addressed blobs, stacked changesets, overlays, Hub-to-Hub sync, Lean 4 verified invariants). |
| **PTY multiplexer** | [\`smithersai/zmux\`](https://github.com/smithersai/zmux) ([smithers.sh/smithersai/zmux](https://smithers.sh/smithersai/zmux)) | Headless Zig PTY session multiplexer daemon (\`zmuxd\`) over UNIX-domain JSON-RPC 2.0. |
| **Headless Claude PTY** | [\`smithersai/claude-p\`](https://github.com/smithersai/claude-p) ([docs](https://smithersai.github.io/claude-p/)) | Drives interactive Claude Code inside an in-process \`zmux\` PTY session for reliable headless execution. |
| **Native browser MCP** | [\`smithersai/dangerouslyusebrowser\`](https://github.com/smithersai/dangerouslyusebrowser) ([Dub](https://dangerouslyusebrowser.smithers.sh)) | Chromium fork exposing native browser internals through C++20 N-API bindings and an \`incur\` MCP server. |
| **WASM terminal** | [\`smithersai/ghostty-effect\`](https://github.com/smithersai/ghostty-effect) | Effect v4 and VibeLang terminal emulator over \`libghostty-vt\` WebAssembly (Effect rewrite of \`ghostty-web\`). |
| **Supporting tooling** | [\`smithersai/webui\`](https://github.com/smithersai/webui), [\`smithersai/smithers-fusions\`](https://github.com/smithersai/smithers-fusions) | Supporting runtime and research tooling. |

Smithers is language-agnostic and general-purpose. Alongside the \`smithersai/*\` repositories themselves, public coding factories running on Smithers Cloud include the Tevm Ethereum stack ([\`evmts/guillotine\`](https://github.com/evmts/guillotine), [\`evmts/zevm\`](https://github.com/evmts/zevm), [\`evmts/voltaire\`](https://github.com/evmts/voltaire), [\`evmts/tevm\`](https://github.com/evmts/tevm), and [\`evmts/stax\`](https://github.com/evmts/stax)). See [The Smithers ecosystem](./docs/architecture/ecosystem.md) for architecture details.

## Documentation

[Advanced Setup](./.smithers/flows/advanced-setup/README.md) is an optional workflow for people who want to install the Smithers skill and session hooks in selected Claude Code or Codex profiles. Most users can skip it.

Read the [Smithers documentation](https://smithers.sh/docs/) for tutorials, guides, and the full reference. For the top-level build API, keep the [Smithers API cheat sheet](./packages/smithers/build/targets/docs/reference/cheat-sheet.md) handy: one file of TypeScript examples covering the whole \`Smithers.*\` surface. Inside this monorepo, browse the [library catalog](./docs/libraries.md), the [applications index](./apps/README.md), and the [ecosystem overview](./docs/architecture/ecosystem.md).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, testing, and pull request guidance.

## License

Smithers is MIT licensed. See [LICENSE](./LICENSE) for details.

## Join our community

Join the [Smithers community on Telegram](https://t.me/+ANThR9bHDLAwMjUx).
`

const markers = (name) => ({
  start: `{/* generated:${name} start. Edit apps/site/src/data/project.json; do not edit. */}`,
  end: `{/* generated:${name} end */}`
})

const replaceRegion = (text, name, body, path) => {
  const { start, end } = markers(name)
  const a = text.indexOf(start)
  const b = text.indexOf(end)
  if (a === -1 || b === -1 || b < a) throw new Error(`${relative(root, path)} has no valid generated:${name} region`)
  return text.slice(0, a) + `${start}\n\n${body}\n\n${end}` + text.slice(b + end.length)
}

// M-35 removes the standalone docs overview; refresh must not recreate it.
const retiredPaths = ["index", "developers"].map((name) => join(site, `src/content/docs/docs/${name}.mdx`))
const installPath = join(site, "docs/installation.mdx")
let install = readFileSync(installPath, "utf8")
install = replaceRegion(install, "project-description", description, installPath)

const manifestPath = join(root, "package.json")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
manifest.description = description

const outputs = new Map([
  [join(root, "README.md"), readme],
  [installPath, install],
  [manifestPath, JSON.stringify(manifest, null, 2) + "\n"]
])

let drift = 0
for (const path of retiredPaths) {
  if (!existsSync(path)) continue
  drift += 1
  if (check) console.error(`drift: ${relative(root, path)} is retired`)
  else rmSync(path)
}
for (const [path, content] of outputs) {
  const current = existsSync(path) ? readFileSync(path, "utf8") : undefined
  if (current === content) continue
  drift += 1
  if (check) console.error(`drift: ${relative(root, path)} ${current === undefined ? "is missing" : "differs"}`)
  else {
    writeFileSync(path, content)
    console.log(`wrote ${relative(root, path)}`)
  }
}
if (check && drift > 0) process.exitCode = 1
if (drift === 0) console.log(check ? "up to date" : "nothing to write")
