---
lifecycle: evergreen
owner: Will
verified: 2026-12-18
---

# The Smithers ecosystem

Smithers is a general-purpose platform for durable agent workflows, content-addressed build caching, and coding-factory automation. It works across languages, build systems, and repositories.

This repository (`smithersai/smithers`) is the core monorepo and contains the published [`smithers-ci` CLI](../../packages/ci/README.md). Companion repositories under `smithersai/*` provide the language layer, the Factory simulator, CI dispatch, VCS/sandbox coordination, and native terminal and browser runtime primitives.

## Product entry points

Use the [deployment tests](../../apps/site/scripts/deployment.test.mjs) and each app’s Alchemy stack to identify the route owner. The [shell stack](../../apps/sh/alchemy.run.ts) serves the public front door. The [docs project](../../apps/site/README.md) builds Astro and Starlight pages under [docs](https://smithers.sh/docs/).

| Product | Where to start | Implementation and checks |
| --- | --- | --- |
| Smithers Agents and CLI | [Local quickstart](https://smithers.sh/docs/local-quickstart/) · [SDK catalog](../libraries.md) | TypeScript, VibeLang and Effect. The [workspace CI graph](../../.github/workflows/ci.yml) runs on pull requests and main. |
| Smithers CI | [CLI](../../packages/ci/README.md) · [public site](../../apps/ci-site/README.md) | TypeScript targets and Linux input recording. Effect UI renders the guides and replay charts from `packages/ci`. Check the site with the splash and report browser suites. |
| Smithers Cloud | [Web app](../../apps/mvp/README.md) · [invite and setup](../../packages/ci/docs/cloud.md) | React, TanStack DB, Electric and Postgres on Cloudflare. Playwright covers the app. The CI site handles invitations. |
| Smithers Factory | [Public guide](../../apps/factory-site/README.md) · [repository dashboard](../../apps/mvp/docs/features/factory.md) | The static Effect UI Worker owns only [the root](https://factory.smithers.sh/). The app serves repository feeds. Check the saved comparison with `site.test.mjs`. |
| Hosted shell | [Sandbox](../../apps/sh/README.md) · [Cloud sessions](../../apps/sh/README.md#cloud-access) | Vite and Effect UI connect to retained zmux sessions and SFS. `FrontDoor.test.ts` checks the public links. |
| Terminal agent | [smithers-tui](../../apps/tui/README.md) | React and OpenTUI on Bun or Node. The [terminal tests](../../apps/tui/README.md#tests) cover the local client. |
| Bazel guide | [Smithers for Bazel engineers](../../apps/bazel-site/README.md) | Static HTML on a Worker. `links.test.mjs` checks links and the CLI example against the CI README. |
| Script debugger | [Local proof of concept](../../apps/debugger/README.md) | Node, SQLite, MCP and optional Effect UI. Run the [debugger tests](../../apps/debugger/README.md#test) locally. |
| Smithers Flows | [Visual editor](https://flows.smithers.sh/) · [guide](../../apps/mvp/docs/features/patterns-studio.md) · [product direction](../flow-builder/README.md) | `apps/patterns-site` loads the browser engine on demand. Its link and browser suites cover the catalog and editor. |

The [applications index](../../apps/README.md) also lists internal tools, service Workers and the VibeLang reference app. A deployed example, a local prototype and a supported hosted service have different access requirements.

## How the repositories compose

```text
Language layer
  smithersai/vibelang (.vibe on TypeScript + Effect)
          |
          v
Core workflow engine & coding factory (this repository)
  smithersai/smithers (https://smithers.sh)
  - smthrs CLI + @smthrs/* Effect SDK (durable flows, step cache, approvals, retries)
  - Smithers Cloud coding factory (apps/mvp, apps/sh), MCP, wiki/audit/home projections
          |
          +------------------------------+------------------------------+
          v                              v                              v
Incremental CI & automation      VCS & sandbox hub          Agent runtime primitives & UI
  packages/ci (smithers-ci CLI)    smithersai/hub             smithersai/zmux (Zig PTY daemon)
  ci.smithers.sh                   (Layer 1 CitC VCS Hub)     smithersai/claude-p (headless Claude PTY)
  smithersai/action                                           smithersai/dangerouslyusebrowser (Dub)
  (GitHub Actions dispatch)                                   smithersai/ghostty-effect (WASM terminal)
  smithersai/smithers-ci                                      smithersai/webui, smithersai/smithers-fusions
  (Factory simulator)
```

## Repository map

### Core workflow engine and coding factory

| Repository | Site / Docs | Role |
| --- | --- | --- |
| [`smithersai/smithers`](https://github.com/smithersai/smithers) (this repo) | [smithers.sh](https://smithers.sh), [docs](https://smithers.sh/docs/) | Durable TypeScript and VibeLang workflows with a build system's cache: `smthrs` CLI, `@smthrs/*` Effect packages, approvals, retries, Smithers Cloud coding factory, MCP, and wiki/audit/home projections. |

### Language layer

| Repository | Site / Docs | Role |
| --- | --- | --- |
| [`smithersai/vibelang`](https://github.com/smithersai/vibelang) | [vibelang.sh](https://vibelang.sh) | Domain-specific language layer (`.vibe`) on TypeScript and Effect; compiles on a forked TypeScript 7 Go compiler and powers VibeLang durable flows and Smithers workspace packages. |

### Incremental CI and automation

| Repository | Site / Docs | Role |
| --- | --- | --- |
| [`packages/ci/`](../../packages/ci/README.md) | [ci.smithers.sh](https://ci.smithers.sh) | The published `smithers-ci` npm CLI supports kernel-recorded incremental CI (`smthrs-observe`, Linux 5.19+), predictive failure ordering, replay benchmarking, and cached GitHub Actions workflows. |
| [`smithersai/smithers-ci`](https://github.com/smithersai/smithers-ci) | [GitHub](https://github.com/smithersai/smithers-ci) | Factory demo with simulated replay targets and Lighthouse audits. |
| [`smithersai/action`](https://github.com/smithersai/action) | [GitHub](https://github.com/smithersai/action) | Official GitHub Action that dispatches repository workflows to Smithers Cloud and monitors their durable runs. |
| [`smithersai/hub`](https://github.com/smithersai/hub) | [GitHub](https://github.com/smithersai/hub) | Platform-agnostic Layer 1 CitC VCS Hub and sandbox coordination layer in Effect v4 + VibeLang (content-addressed blobs, stacked changesets, overlays, Hub-to-Hub sync, and Lean 4 verified invariants). |

### Agent runtime primitives and interfaces

| Repository | Site / Docs | Role |
| --- | --- | --- |
| [`smithersai/zmux`](https://github.com/smithersai/zmux) | [smithers.sh/smithersai/zmux](https://smithers.sh/smithersai/zmux) | Headless Zig PTY session multiplexer daemon (`zmuxd`) over UNIX-domain JSON-RPC 2.0. Supplies retained terminal sessions inside Smithers sandboxes (`apps/sh`) and local agent sessions. |
| [`smithersai/claude-p`](https://github.com/smithersai/claude-p) | [smithersai.github.io/claude-p](https://smithersai.github.io/claude-p/) | Drives interactive Claude Code inside an in-process `zmux` PTY session for reliable headless execution with `claude -p`-shaped `text`, `json`, and `stream-json` output. |
| [`smithersai/dangerouslyusebrowser`](https://github.com/smithersai/dangerouslyusebrowser) (Dub) | [dangerouslyusebrowser.smithers.sh](https://dangerouslyusebrowser.smithers.sh) | Chromium fork exposing native browser internals through C++20 N-API bindings, single-use sandbox auth, QuickJS plugins, and an `incur` MCP server. |
| `smithersai/ghostty-effect` | Public repository unavailable at review | Effect v4 and VibeLang terminal emulator over Ghostty's `libghostty-vt` WebAssembly engine (Effect rewrite of `ghostty-web`). |
| [`smithersai/webui`](https://github.com/smithersai/webui) | [GitHub](https://github.com/smithersai/webui) | Skill and CLI for rendering React and MDX in a browser window. |
| [`smithersai/smithers-fusions`](https://github.com/smithersai/smithers-fusions) | [GitHub](https://github.com/smithersai/smithers-fusions) | Supporting runtime and research tooling. |

### Companion projects and CI

The following names refer to [public Smithers repositories](https://github.com/orgs/smithersai/repositories). Public workflow listings checked on 2026-12-18 show configured jobs, without establishing their latest result.

- **Runtime.** `flows` publishes the Effect flow SDK source, `smithers-zig` implements the runtime in Zig and `sfs` supplies the sandbox filesystem. `effect-local-first` connects TanStack DB and Electric. `effect-code-storage` supplies the Code Storage client.
- **Factories.** [Apron](https://github.com/smithersai/apron-client-factory) generates native Swift and Rust clients and checks them with **Native clients**. `chat-app-factory` generates a local chat app from Markdown decisions. `smithers-factory` runs file-backed workflows and `vibelang-factory` builds a compiler. Both list **Verify**.
- **Automation.** VibeLang lists pull request, compiler, editor and docs jobs. Smithers CI lists package builds, recorder, confinement, preview and trusted audit jobs. Action, Hub, SFS, zmux, claude-p, Dub, webui and smithers-fusions each list CI, fuzzing and verification workflows. Check the repository’s Actions tab before citing a result.

## Public production factories

Smithers is completely general-purpose and is not tied to any single language, runtime, or domain. Alongside the `smithersai/*` repositories themselves, flagship public coding factories running on Smithers Cloud include the Tevm Ethereum stack:

- [`evmts/guillotine`](https://github.com/evmts/guillotine)
- [`evmts/zevm`](https://github.com/evmts/zevm)
- [`evmts/voltaire`](https://github.com/evmts/voltaire)
- [`evmts/tevm`](https://github.com/evmts/tevm)
- [`evmts/stax`](https://github.com/evmts/stax)

## Inside this monorepo

- [Lean models and implementation tests](lean-projects.md) connects each executable to a proof and a comparison test.
- [Core, clients, and hosts](core-clients-hosts.md): how the headless core, local-first clients, and hosts compose across platforms.
- [Library catalog](../libraries.md): which `@smthrs/*` Effect package to reach for before hand-rolling runtime or UI code.
- [Applications index](../../apps/README.md): every application under `apps/` (`apps/mvp`, `apps/sh`, `apps/site`, `apps/tui`, `apps/debugger`, and supporting sites).
- [Contributing guide](../../CONTRIBUTING.md): package layout, target graph rules, testing, and release gates.

## Editing product READMEs

Keep the existing H1 and heading anchors. Copy the six-line centered wordmark from the [generated README](../../README.md), then add one centered, bold sentence and a centered row of links to the product, guide or local commands. In **Overview**, name the job, explain how it works and show what the reader gains. Give one action with prerequisites and a visible result. Preserve working examples, version pins, access limits and prototype labels.

### Drift test specification

1. Run `node apps/site/scripts/generate-project-copy.mjs --check`. Read the root wordmark from its centered `pre` block. Never rewrite generated outputs during a check.
2. Check exactly `packages/ci` and `apps/{ci-site,factory-site,mvp,sh,tui,bazel-site,debugger}` at `README.md`. Require one H1, the identical wordmark, one centered `strong` tagline, a centered row of at least two distinct links, a nonempty H2 Overview and a nonempty H2 Quickstart (Start for the debugger), in order. Only `packages/ci` may replace Quickstart with a guided local preview before Overview. Keep `<a id="quickstart"></a>` after the links, explain where to run the preview and show a fenced shell command with a pinned Smithers CI version and a positive commit count.
3. Parse Markdown outside code fences and HTML links. Resolve relative paths from each file, check fragments against GitHub heading IDs and explicit anchors, and compare prior headings and fenced examples with the merge base. Require an explicit fixture update for intentional removals. Check public routes separately for redirects and expected page titles. A fallback returning 200 can hide a broken link.
4. Run `node --test apps/bazel-site/links.test.mjs` for CLI pin parity. Review claims against the linked implementation and recorded runs. A predicted pass never satisfies a required check.
