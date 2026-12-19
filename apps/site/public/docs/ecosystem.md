# The Smithers ecosystem

> How smithersai/* repositories compose around Smithers 1.0: VibeLang, Smithers CI, Action, Hub, zmux, claude-p, Dub, and ghostty-effect.

Smithers (`smithersai/smithers`) is a general-purpose platform for durable agent workflows, content-addressed build caching, and coding-factory automation. Companion repositories under `smithersai/*` supply the language layer, incremental CI tooling, VCS/sandbox coordination, and native terminal and browser runtime primitives.

[Smithers CI](https://smithers.sh/docs/quickstart/) runs for free on your own Linux machine or self-hosted runner without signup. Smithers Cloud is invite-only. [Join the private waitlist](https://ci.smithers.sh/invite) to request access.

[Browse the open source directory](https://smithers.sh/open-source) for libraries, source code, GitHub stars and weekly npm downloads.

## How the layers compose

```text
Language layer
  smithersai/vibelang (.vibe on TypeScript + Effect)
          |
          v
Core workflow engine & coding factory
  smithersai/smithers (smithers.sh)
  - smthrs CLI + @smthrs/* Effect SDK (durable flows, step cache, approvals, retries)
  - Smithers Cloud coding factory, MCP, wiki/audit/home projections
          |
          +------------------------------+------------------------------+
          v                              v                              v
Incremental CI & automation      VCS & sandbox hub          Agent runtime primitives & UI
  smithersai/smithers-ci           smithersai/hub             smithersai/zmux (Zig PTY daemon)
  smithersai/action                (Layer 1 CitC VCS Hub)     smithersai/claude-p (headless PTY)
                                                              smithersai/dangerouslyusebrowser (Dub)
                                                              smithersai/ghostty-effect (WASM terminal)
                                                              smithersai/webui, smithersai/smithers-fusions
```

## Core platform

- **[Smithers](https://github.com/smithersai/smithers)** ([smithers.sh](https://smithers.sh)): Durable TypeScript and VibeLang workflows with a build system's cache. Ships the `smthrs` CLI, `@smthrs/*` Effect runtime packages, approvals, retries, Smithers Cloud coding factory, MCP endpoints, and wiki/audit/home projections.

## Language layer

- **[VibeLang](https://github.com/smithersai/vibelang)** ([vibelang.sh](https://vibelang.sh)): Domain-specific language layer (`.vibe`) built on TypeScript and Effect. Compiles on a forked TypeScript 7 Go compiler and powers VibeLang durable flows and Smithers workspace packages.

## Incremental CI and automation

| Project | Links | Role |
| --- | --- | --- |
| **Smithers CI** | [ci.smithers.sh](https://ci.smithers.sh), [GitHub](https://github.com/smithersai/smithers-ci) | Kernel-recorded incremental CI (`smthrs-observe`, Linux 5.19+), replay benchmarking, generated cached GitHub Actions workflows, and Lighthouse backpressure. |
| **Smithers Action** | [GitHub](https://github.com/smithersai/action) | For invited teams, this GitHub Action dispatches workflows to Smithers Cloud and monitors their runs. |
| **Hub** | [GitHub](https://github.com/smithersai/hub) | Platform-agnostic Layer 1 CitC VCS Hub and sandbox coordination layer (content-addressed blobs, stacked changesets, overlays, Hub-to-Hub sync, Lean 4 verified invariants). |

## Agent runtime primitives and interfaces

| Project | Links | Role |
| --- | --- | --- |
| **zmux** | [GitHub](https://github.com/smithersai/zmux) (`smithers.sh/smithersai/zmux`) | Headless Zig PTY session multiplexer daemon (`zmuxd`) over UNIX-domain JSON-RPC 2.0 for retained sandbox and agent terminal sessions. |
| **claude-p** | [Docs](https://smithersai.github.io/claude-p/), [GitHub](https://github.com/smithersai/claude-p) | Drives interactive Claude Code inside an in-process `zmux` PTY session for reliable headless execution. |
| **Dub (`dangerouslyusebrowser`)** | [dangerouslyusebrowser.smithers.sh](https://dangerouslyusebrowser.smithers.sh), [GitHub](https://github.com/smithersai/dangerouslyusebrowser) | Chromium fork exposing native browser internals through C++20 N-API bindings, QuickJS plugins, and an `incur` MCP server. |
| **ghostty-effect** | [GitHub](https://github.com/smithersai/ghostty-effect) | Effect v4 and VibeLang terminal emulator over `libghostty-vt` WebAssembly (Effect rewrite of `ghostty-web`). |
| **Supporting tooling** | [webui](https://github.com/smithersai/webui), [smithers-fusions](https://github.com/smithersai/smithers-fusions) | Supporting runtime and research tooling. |

## Public production factories

Smithers is general-purpose and runs across languages and build systems. Alongside the `smithersai/*` repositories themselves, flagship public coding factories running on Smithers Cloud include the Tevm Ethereum stack ([evmts/guillotine](https://github.com/evmts/guillotine), [evmts/zevm](https://github.com/evmts/zevm), [evmts/voltaire](https://github.com/evmts/voltaire), [evmts/tevm](https://github.com/evmts/tevm), and [evmts/stax](https://github.com/evmts/stax)).

## Next steps

- Understand the two-phase planning and caching model: [How durable flows work](https://smithers.sh/docs/durable-flows/).
- Run a local coding agent end to end: [Run agents on your Mac](https://smithers.sh/docs/local-quickstart/).
- Explore the `@smthrs/*` runtime packages: [Library API](/docs/reference/api/).
