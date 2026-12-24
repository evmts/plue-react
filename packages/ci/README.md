# Smithers CI

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>CI that optimizes itself to your codebase.</strong></p>

<p align="center">
  <a href="https://ci.smithers.sh">Smithers CI</a> ·
  <a href="docs/getting-started/quickstart.md">Quickstart</a> ·
  <a href="#manual-setup">Manual setup</a> ·
  <a href="docs/cloud.md">Cloud</a>
</p>

<a id="quickstart"></a>

Try the **local preview** in a trusted TypeScript repository on Linux with working bubblewrap and Git. Use Node.js 26.15.1 for this walkthrough. Start timing before checkout. Inspect the build graph before replay.

```sh
bunx smithers-ci@1.0.0-rc.28 inventory --json
```

With npm, run `npx smithers-ci@1.0.0-rc.28 inventory --json`. Keep the version pin. If npm’s `latest` package has no executable, use the exact package shown here. Check [which jobs ran](docs/getting-started/quickstart.md) and confirm the results agree before comparing times.

Leave room for the replay and its temporary copies. Smithers reserves 5 GB or 2% of the disk, whichever is larger.

## Overview

Smithers CI records which files each check reads so your existing CI can reuse passing results when those inputs match. It learns from past pull requests to run likely failures first, whichever coding agent you use.

Start with a TypeScript project. Run the [inventory](#1-inventory-your-ci) first to see which jobs Smithers can replay.

- **Reuse passing checks:** Skip unchanged checks and reuse passing results only when exact inputs match.
- **Find likely failures sooner:** Run high-risk checks first using past PRs. Predictions never skip required checks.
- **Start drafting while CI runs:** Start the next task while CI finishes. Merge only after every required check passes.
- **Bring your own agent:** Plugs into Claude Code, Codex, Cursor, OpenCode, Pi, Gemini CLI, Copilot, or Windsurf via MCP server or agent skill (`$smithers-ci`).
- **Configure CI as code:** Type-safe CI pipelines in TypeScript (`PACKAGE.ts`) that run identically locally and in CI—no YAML.

---

## Onboard with your coding agent

Paste this into any coding agent:

```text
Read https://ci.smithers.sh/prompt.md and follow it to onboard me onto Smithers CI in this repository.
```

---

## Manual setup

Prerequisites: Linux with working `bubblewrap` (or a Linux VM on macOS/Windows), Git, and Node.js 26.15.1. Run only on repositories and commit history you trust (for untrusted code, see [untrusted repositories](docs/about/untrusted.md)).

### 1. Inventory your CI

```sh
npx --yes smithers-ci@1.0.0-rc.28 inventory
```

If the repository requires pnpm, run `pnpm dlx smithers-ci@1.0.0-rc.28 inventory`.

### 2. Verify the build graph before timing history

Follow the [graph verification guide](docs/getting-started/quickstart.md#verify-the-build-graph) and time the first paired result. For the extended comparison, ensure at least 11 first-parent commits are fetched (1 warmup + 10 measured):

```sh
git rev-list --first-parent --count --max-count=11 HEAD
npx --yes smithers-ci@1.0.0-rc.28 --commits 10
```

Smithers runs each commit twice in disposable copies—baseline vs. cached—and reports coverage, cache hits, timing, and mismatches (exits `1` if results disagree).

### 3. Generate your CI workflow

```sh
npx --yes smithers-ci@1.0.0-rc.28 setup --check
```

Exit code 1 means setup would change files. Setup uses existing Smithers targets or root scripts. Compare them with inventory before proceeding. For importing supported workflow jobs, preview `apply --check`. Run `npx --yes smithers-ci@1.0.0-rc.28 setup` to write the workflow. Review the diff and keep existing required checks enabled until outcomes match. Before enabling caching, declare dynamic environment reads with `SMITHERS_CI_ENV_INPUTS` or `inheritEnv` ([details](docs/concepts/github-actions.md#declare-environment-inputs)).

### 4. Connect your coding agent

- **MCP server:** `https://smithers.sh/<owner>/<repo>/mcp` (or `smthrs mcp login --origin https://smithers.sh --repo <owner>/<repo>` for stdio clients)
- **Agent skill:** `.agents/skills/smithers-ci/SKILL.md` (`$smithers-ci`)

See [Connect your coding agent](docs/getting-started/agents.md).

---

## Free vs. Smithers Cloud (Alpha)

Local and self-hosted CI are free. Smithers Cloud is an invite-only private alpha. Join the private waitlist with your email and a public GitHub repository URL. Joining the waitlist does not grant access.

[Smithers Cloud docs](docs/cloud.md) · [Request an invite](https://ci.smithers.sh/invite) · [Work with us](https://ci.smithers.sh/contact)

---

## Documentation

| Guide                                                       | What it covers                                                         |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Docs hub](docs/README.md)                                  | Overview of every Smithers CI feature and guide.                       |
| [Cheat sheet](docs/cheat-sheet.md)                          | One-page commands, flags, env vars, `PACKAGE.ts`, and MCP setup.       |
| [Quickstart](docs/getting-started/quickstart.md)            | 10-commit replay, prerequisites, exit codes, and `smithers-ci apply`.  |
| [Connect your coding agent](docs/getting-started/agents.md) | MCP server, `$smithers-ci` skill, and hosted onboarding prompt.        |
| [Run affected checks](docs/getting-started/affected.md)     | Incremental check runs after local edits.                              |
| [CI as code](docs/ci-as-code.md)                            | `WORKSPACE.ts` and `PACKAGE.ts` typed targets.                         |
| [Smithers Cloud](docs/cloud.md)                             | Plans, remote cache, co-builds, hosted runners, and split cache trust. |
| [Predictive CI](docs/predictive-ci.md)                      | Risk-ordered checks and the early pass signal.                         |
| [Caching & remote cache](docs/concepts/cache.md)            | Action cache, CAS, and self-hosted remote cache setup.                 |
| [GitHub Actions](docs/concepts/github-actions.md)           | Workflow generation, runner variables, and environment inputs.         |
| [How it works](docs/concepts/how-it-works.md)               | Inventory, sandboxing, read recording, and replay isolation.           |
| [Command reference](docs/reference/cli.md)                  | CLI commands, flags, environment variables, and exit codes.            |
| [Benchmarks](docs/about/benchmarks.md)                      | Measured repository replays and recording overhead.                    |
| [Untrusted repositories](docs/about/untrusted.md)           | Replaying untrusted code inside a Cloudflare Sandbox.                  |
