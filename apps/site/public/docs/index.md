# Welcome to Smithers

> What Smithers is, how it layers on GitHub, and where to start.

Automate maintaining your codebase with durable flows beside your code. Start by installing `@smthrs/cli` ([Install Smithers](https://smithers.sh/docs/installation/)) or running a local coding flow on your own subscription ([Run agents on your Mac](https://smithers.sh/docs/local-quickstart/)). You can also [open a hosted terminal](https://smithers.sh/docs/quickstart/) or attach your coding agent (Claude Code, Codex, Antigravity, Cursor) over BYOA MCP.

[Smithers CI](https://ci.smithers.sh) replays recent commits to measure which checks it can reuse. Replay runs code from your Git history. Use a TypeScript checkout whose history you trust on Linux with working bubblewrap, Git, Node.js 26.4 or newer and your project’s tools. A full run needs at least 11 first-parent commits, one for warmup and ten to measure. With Bun installed, run `bunx smithers-ci@1.0.0-rc.23 --commits 10`.

```text
+-----------------------+    reads    +-------------------------------+    +-----------------------------------+
| GitHub (Truth)        | ----------> | Smithers Engine               | -> | Hosted: smithers.sh               |
| - main (append-only)  |             | .smithers/flows/<name>/flow.ts|    | Terminal with GitHub sign-in      |
| - Issues & PRs        | <---------- | [Button] [/cmd] [Agent]       |    +-----------------------------------+
| - People merge        |   draft PR  | All run the same typed flow   | -> | Local: smthrs CLI                 |
+-----------------------+             | with durable SQLite journal   |    | Runs on your Mac & subscription   |
                                      +-------------------------------+    +-----------------------------------+

HARD TRUST BOUNDARY: Agents propose diffs and receipts. People approve and merge every change.
```

_How Smithers sits beside GitHub, runs typed flows through three doors, and keeps humans as the merge boundary_

## Three rules Smithers enforces

1. **GitHub stays the source of truth.** Your repository's `main` branch, issues, pull requests, and reviews remain on GitHub. Smithers reads them and writes changes back as branches and pull requests.
2. **People merge; agents propose.** An agent writes code, runs tests, and attaches evidence. A person approves and merges every change to `main`. System flows are protected actions and cannot be replaced by personal revisions.
3. **Every action is a durable flow.** A UI button, a chat `/` command, and an agent tool call all invoke the same typed program. Every step is journaled to SQLite, so a crash resumes rather than starts over.

The Hosted Sandbox Preview at [smithers.sh](https://smithers.sh) opens a terminal. For Chat, personal flows, and Settings, use the address of a separate Smithers web app deployment (`apps/mvp`) provided by your organization.

## Pick your starting point

| If you want to... | Run on | Sign-in required | Start with |
| --- | --- | --- | --- |
| Open a terminal or request a repository | Hosted at `smithers.sh` | GitHub to open a terminal | [Quickstart](https://smithers.sh/docs/quickstart/) |
| Configure personal model keys, spend alerts, or sandbox limits | Web app (`apps/mvp`) | Member / Admin | [Settings](https://smithers.sh/docs/settings/) |
| Have a coding agent edit a local project on your Codex subscription | Your Mac (`smthrs` CLI) | Local Codex login only | [Run agents on your Mac](https://smithers.sh/docs/local-quickstart/) |
| Understand why flows plan before running and survive crashes | Concepts | None | [How durable flows work](https://smithers.sh/docs/durable-flows/) |
| Create and run personal flows or author SDK file flows | Web app & `.smithers/flows/` | Member (web) / None (CLI) | [Flows reference](https://smithers.sh/docs/flows/) |
| Look up every chat `/` command and minimum role | Web app (`apps/mvp`) | Varies by command | [Chat commands](https://smithers.sh/docs/commands/) |
| Configure Cloudflare deployment model and sandbox limits | Web app (`apps/mvp`) | Admin / Operator | [Operator configuration](https://smithers.sh/docs/operator/) |
| See how Smithers composes with VibeLang, Smithers CI, Action, Hub, zmux, claude-p, Dub, and ghostty-effect | Ecosystem | None | [The Smithers ecosystem](https://smithers.sh/docs/ecosystem/) |
| Install the CLI or read the planned Mac host setup | Local or LAN Mac | None | [Install Smithers](https://smithers.sh/docs/installation/) |
