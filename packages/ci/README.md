# Smithers CI

**CI that optimizes itself to your codebase.**
Traces exact file inputs to reuse unchanged checks and learns from past PRs to run likely failures first—on your existing CI, with any coding agent.

Smithers CI specializes in TypeScript projects and works with any CI—starting with TypeScript and expanding deeper optimizations to more ecosystems (Rust, Go, Python, Zig, Bazel, Swift).

- **Reuse passing checks:** Skip unchanged checks and reuse passing results only when exact inputs match.
- **Find likely failures sooner:** Run high-risk checks first using past PRs. Predictions never skip required checks.
- **Start drafting while CI runs:** Start the next task while CI finishes. Merge only after every required check passes.
- **Bring your own agent:** Plugs into Claude Code, Codex, Cursor, OpenCode, Pi, Gemini CLI, Copilot, or Windsurf via MCP server or agent skill (`$smithers-ci`).
- **Configure CI as code:** Type-safe CI pipelines in TypeScript (`PACKAGE.ts`) that run identically locally and in CI—no YAML.

[Website and docs](https://ci.smithers.sh)

For a local benchmark, use a trusted TypeScript repository on Linux with working bubblewrap and Node.js 26.4+. Fetch at least 11 first-parent commits for one warmup and ten measured commits.

```sh
bunx smithers-ci@1.0.0-rc.28 --commits 10
```

With npm, run `npx smithers-ci@1.0.0-rc.28 --commits 10`. Keep the version pin. If `latest` resolves to `0.0.0`, that bootstrap package has no executable.

---

## Onboard with your coding agent

Paste this into any coding agent:

```text
Read https://ci.smithers.sh/prompt.md and follow it to onboard me onto Smithers CI in this repository.
```

---

## Manual setup

Prerequisites: Linux with working `bubblewrap` (or a Linux VM on macOS/Windows), Git, and Node.js 26.4+. Run only on repositories and commit history you trust (for untrusted code, see [untrusted repositories](docs/about/untrusted.md)).

### 1. Inventory your CI

```sh
npx --yes smithers-ci@1.0.0-rc.28 inventory
```

Use `pnpm dlx` if your repo enforces pnpm.

### 2. Benchmark 10 commits

Ensure at least 11 first-parent commits are fetched (1 warmup + 10 measured):

```sh
git rev-list --first-parent --count --max-count=11 HEAD
npx --yes smithers-ci@1.0.0-rc.28 --commits 10
```

Smithers runs each commit twice in disposable copies—baseline vs. cached—and reports coverage, cache hits, timing, and mismatches (exits `1` if results disagree).

### 3. Generate your CI workflow

```sh
smithers-ci setup --check    # preview files without writing
smithers-ci setup            # write .github/workflows/smithers-ci.yml
smithers-ci setup --hosted   # or generate Smithers Cloud workflow files
```

Review the diff and keep existing required checks enabled until outcomes match. Before enabling caching, declare dynamic environment reads with `SMITHERS_CI_ENV_INPUTS` or `inheritEnv` ([details](docs/concepts/github-actions.md#declare-environment-inputs)).

### 4. Connect your coding agent

- **MCP server:** `https://smithers.sh/<owner>/<repo>/mcp` (or `smthrs mcp login --origin https://smithers.sh --repo <owner>/<repo>` for stdio clients)
- **Agent skill:** `.agents/skills/smithers-ci/SKILL.md` (`$smithers-ci`)

See [Connect your coding agent](docs/getting-started/agents.md).

---

## Free vs. Smithers Cloud (Alpha)

Run locally or on your own CI for free. Hosted CI is an invite-only private alpha for approved repositories. Sponsored trials end without a charge. Buying prepaid compute credits does not grant team CI access.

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
