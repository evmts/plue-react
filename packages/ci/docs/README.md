---
title: "Smithers CI"
description: "Fast, correct CI. Bring your own agent. Specialized for TypeScript projects and compatible with any CI."
---

**Fail fast. Reuse work.** Fast, correct CI—specialized for TypeScript projects and compatible with any CI (with deeper optimizations planned for Rust, Go, Python, Zig, Bazel, and Swift).

## Start in one line

Paste this into any coding agent (Claude Code, Codex, Cursor, OpenCode, Pi, Gemini CLI):

```text
Read https://ci.smithers.sh/prompt.md and follow it to onboard me onto Smithers CI in this repository.
```

Or run the 10-commit local benchmark directly in a trusted Linux checkout (or Linux VM on macOS/Windows) with `bubblewrap` and Node.js 26.4+:

```sh
npx --yes smithers-ci@1.0.0-rc.23 --commits 10
```

Use `pnpm dlx` if your repo enforces pnpm. Ensure at least 11 first-parent commits are fetched (1 warmup + 10 measured).

## Feature guides

Every capability on the homepage maps directly to a guide below:

| Homepage feature | Documentation | What you get |
| --- | --- | --- |
| **Reuse passing checks** | [Run affected checks](getting-started/affected.md) · [Caching](concepts/cache.md) | Skip unchanged checks; reuse passes only when exact inputs match. |
| **Find likely failures sooner** | [Predictive CI](predictive-ci.md) · [Benchmarks](about/benchmarks.md) | Run high-risk checks first using past PRs. |
| **Start drafting while CI runs** | [Read the early signal](predictive-ci.md#read-the-early-signal) | Move agents to the next task once CI is likely green. |
| **Bring your own agent** | [Connect your coding agent](getting-started/agents.md) | MCP server, `$smithers-ci` skill, and hosted onboarding prompt. |
| **Configure your CI as code** | [CI as code](ci-as-code.md) · [TypeScript tools](reference/typescript-tools.md) | Type-safe `PACKAGE.ts` & `WORKSPACE.ts` targets—no YAML. |
| **Smithers Cloud** | [Smithers Cloud](cloud.md) | Plans (Free / Starter / Pro / Enterprise), cloud cache, hosted runners, and setup. |

## Core concepts & reference

| Guide | Summary |
| --- | --- |
| [Cheat sheet](cheat-sheet.md) | One-page commands, flags, env vars, `PACKAGE.ts`, and MCP setup. |
| [Quickstart](getting-started/quickstart.md) | 10-commit replay, prerequisites, exit codes, and `smithers-ci apply`. |
| [GitHub Actions](concepts/github-actions.md) | Workflow generation, runner variables, and declaring env inputs. |
| [How it works](concepts/how-it-works.md) | Inventory, sandboxing, read recording, and replay isolation. |
| [Normal & fast mode](concepts/modes.md) | Exact content caching vs. predictive test selection ([fast mode](fast-mode.md)). |
| [Splitting targets](concepts/splitting.md) | Break coarse CI jobs into cacheable units. |
| [Own targets](concepts/own-targets.md) | Benchmark an existing Smithers workspace. |
| [Supported repositories](about/repositories.md) | Which CI workflows Smithers can replay today. |
| [Untrusted repositories](about/untrusted.md) | Replay untrusted code inside a Cloudflare Container. |
| [Command reference](reference/cli.md) | Full CLI commands, flags, environment variables, and exit codes. |
| [Launch post](/blog/launch) | Background, measurements, and rollout notes. |
