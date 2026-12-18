---
title: "Welcome to Smithers"
summary: "Run Smithers CI on your Linux machine or self-hosted runner, or start a local coding flow on a Mac."
---

[Smithers CI](https://ci.smithers.sh) replays recent commits to show which checks it can reuse. Local and self-hosted runs are free and require no signup.

[Start the Linux quickstart](quickstart.md) with a TypeScript repository and history you trust. Replay executes repository commands. You need working bubblewrap, Git, Node.js 26.4 or newer, your project's tools and at least 11 first-parent commits. With Bun installed, run `bunx smithers-ci@1.0.0-rc.28 --commits 10` for one warmup and ten measurements.

Smithers Cloud is invite-only. [Join the private waitlist](https://ci.smithers.sh/invite) to request access. A request does not grant access.

For coding flows, [install the separate `@smthrs/cli` package](https://smithers.sh/docs/installation/#install-the-cli) or [run agents on your Mac](local-quickstart.md).

![How Smithers sits beside GitHub, runs typed flows through three doors, and keeps humans as the merge boundary](diagrams/smithers-overview.svg)

## Three rules Smithers enforces

1. **GitHub stays the source of truth.** Your repository's `main` branch, issues, pull requests, and reviews remain on GitHub. Smithers reads them and writes changes back as branches and pull requests.
2. **People merge; agents propose.** An agent writes code, runs tests, and attaches evidence. A person approves and merges every change to `main`. System flows are protected actions and cannot be replaced by personal revisions.
3. **Every action is a durable flow.** A UI button, a chat `/` command, and an agent tool call all invoke the same typed program. Every step is journaled to SQLite, so a crash resumes rather than starts over.

For Chat, personal flows, and Settings, use the address of a separate Smithers web app deployment (`apps/mvp`) provided by your organization.

## Pick your starting point

| If you want to... | Run on | Sign-in required | Start with |
| --- | --- | --- | --- |
| Benchmark CI on a trusted TypeScript project | Linux machine or self-hosted runner | None | [Quickstart](quickstart.md) |
| Configure personal model keys, spend alerts, or sandbox limits | Web app (`apps/mvp`) | Member / Admin | [Settings](settings.md) |
| Have a coding agent edit a local project on your Codex subscription | Your Mac (`smthrs` CLI) | Local Codex login only | [Run agents on your Mac](local-quickstart.md) |
| Understand why flows plan before running and survive crashes | Concepts | None | [How durable flows work](durable-flows.md) |
| Create and run personal flows or author SDK file flows | Web app & `.smithers/flows/` | Member (web) / None (CLI) | [Flows reference](flows.md) |
| Look up every chat `/` command and minimum role | Web app (`apps/mvp`) | Varies by command | [Chat commands](commands.md) |
| Configure Cloudflare deployment model and sandbox limits | Web app (`apps/mvp`) | Admin / Operator | [Operator configuration](operator.md) |
| See how Smithers composes with VibeLang, Smithers CI, Action, Hub, zmux, claude-p, Dub, and ghostty-effect | Ecosystem | None | [The Smithers ecosystem](ecosystem.md) |
| Install the CLI or read the planned Mac host setup | Local or LAN Mac | None | [Install Smithers](https://smithers.sh/docs/installation/) |
