# apps

The applications in this repository, as pnpm workspace members (`apps/*` in
`pnpm-workspace.yaml`). Libraries live under `packages/`; see
[the library catalog](../docs/libraries.md).

| Path | Name | What it is |
| --- | --- | --- |
| [`apps/mvp/`](mvp/AGENTS.md) | `@smthrs/mvp` | The Smithers coding-factory web app, hosted on Cloudflare. |
| [`apps/sh/`](sh/README.md) | `@smthrs/sh` | Minimal terminal-first Smithers sandbox client and Cloudflare CitC Hub (`smithers.sh`), backed by `zmux` and SFS. |
| [`apps/site/`](site/README.md) | `@smithers/site` | The `smithers.sh` landing page and Starlight docs ([UI docs guide](site/docs/UI-DOCS.md)). `apps/site/docs-redirect/` is the Worker that redirects the retired `<slug>.smithers.sh` library docs sites. |
| [`apps/tui/`](tui/README.md) | `smithers-tui` | The terminal coding agent (`smthrs tui`). |
| [`apps/debugger/`](debugger/README.md) | `@smthrs/debugger` | Local proof-of-concept Smithers script debugger over MCP with an optional `@effect/ui` debugger. |
| [`apps/maintainer-site/`](maintainer-site/README.md) | `@smthrs/maintainer-site` | The maintainers' local site: the decision queue, work board, docs knowledge base, and e2e GIFs. |
| [`apps/bug-worker/`](bug-worker/README.md) | `@smthrs/bug-worker` | The `bug.smithers.sh` intake that `smthrs bug` and `/demo` post to. |
| `apps/bazel-site/` | — | The static `bazel.smithers.sh` explainer for Bazel engineers. |
| `apps/patterns-site/` | — | [Smithers Flows](https://flows.smithers.sh/) and its Patterns library. See the [product brief](../docs/flow-builder/README.md). |
| [`apps/vibelang/`](vibelang/AGENTS.md) | `@smthrs/vibelang-site` | The VibeLang coding factory app (`vibelang.smithers.sh`) with Lean 4 reference specs. |

## Ecosystem context

These applications sit inside the core `smithersai/smithers` monorepo and build on the `@smthrs/*` libraries in [`docs/libraries.md`](../docs/libraries.md). See [The Smithers ecosystem](../docs/architecture/ecosystem.md) for how this monorepo composes with companion repositories (`vibelang`, `smithers-ci`, `action`, `hub`, `zmux`, `claude-p`, `dangerouslyusebrowser`, `ghostty-effect`, `webui`, and `smithers-fusions`).

The [archived Electrobun prototype](https://github.com/smithersai/smithers/tree/b27d6b95153a375ee7000625cc4253de0b2c7018/apps/vibelang-desktop) includes its acceptance tests, build instructions, and the corresponding web app in the same revision.

The old app (`apps/app`), its edge Worker (`apps/server`) and the Go backend
were removed on 2026-10-21. Read them with
`jj file show -r 78407fce59dd <path>`.
