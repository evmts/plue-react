---
title: Local CI worktrees and agent access
status: draft
area: ci
updated: 2026-12-13
links: [../work/ci-local-views.md]
---

## Run two agents against one commit

Use a trusted local repository. Copy this request into an agent.

> Create a local Smithers CI worktree named review from HEAD. Check its base and start its local sandbox. Run my test command there with the network off. Keep edits, stop the sandbox and show the worktree list. Ask before exporting a patch or removing anything.

```sh
smithers-ci worktree create review --from HEAD
smithers-ci worktree create docs
smithers-ci sandbox start review --local --workers 2
smithers-ci sandbox exec review -- /bin/sh -c 'echo checked > review.txt'
smithers-ci sandbox stop review
smithers-ci worktree list
smithers-ci worktree export review --out review.patch
smithers-ci worktree cleanup --dry-run
smithers-ci worktree remove docs
```

The first view materializes tracked files from a pinned commit. Subsequent views clone its files with APFS clone copy on macOS or required filesystem reflinks on Linux. New writes consume space independently. Git shares the object database. A changed file's logical size can exceed its actual newly allocated blocks. Neither ignored dependencies nor uncommitted edits come across from your original checkout.

The session records readiness. Each exec starts a separate restricted process with a fresh temporary home and no network. Only changes made inside the view persist. Workers is a hint to programs via SMITHERS_CI_WORKERS. Git control files and neighboring views stay outside the writable boundary. Linux requires bubblewrap with working namespaces. macOS requires sandbox-exec. An absent runtime stops execution. A Git worktree alone provides no execution isolation.

An export is a binary Git patch of the working files against the pinned commit. It includes untracked files except ignored files, and excludes index-only changes. Review before sharing. Inspect ignored and staged changes separately. Stop the session and preserve edits before cleaning. Removal refuses edited views, ignored files and changed commit tips. Use the displayed path to inspect a view, never edit the shared base.

## Connect a local MCP client

Set the client's working directory to the trusted repository. Use the installed executable as the command and `["mcp"]` as arguments. No cloud account or network listener is required. The server speaks newline-delimited JSON-RPC over stdio. Call its one tool `smithers_ci` with a JavaScript string in `code`.

```js
const views = await ctx.call("worktrees", {})
ctx.done(JSON.stringify(views.result))
```

Each invocation gets a fresh Smithers QuickJS WebAssembly realm. It can issue up to eight calls. Return a small projection via ctx.done. The cell has no host process, shell or file interface. Use `status` or `report` with a saved run ID in `{id}`. Pass `{id: "list"}` to report for the catalog. Check the returned ok flag, exitCode and result.

Only for a repository whose scripts you trust, start with `["mcp", "--allow-run"]` to add check, bench, stop and resume. These operations can execute repository code or interrupt an existing run. The check command runs with the same trust requirements as the local CLI. Benchmarks require an isolation runtime. On macOS, sandbox-exec limits replay to system tools, a disposable copy, its temporary files and home, plus read-only Git objects. The planner also reads its installed runtime and connects to Unix sockets in a private temporary directory. macOS replay runs offline. Steps that fetch packages or require Docker can fail. Without read tracing, checks without declared inputs rerun on every commit. Use Linux bubblewrap when you require namespace isolation. Setting `SMITHERS_CI_REQUIRE_JAIL=1` refuses macOS replay even if an unconfined override was also supplied.

```js
const run = await ctx.call("bench", { commits: 3, background: true })
ctx.done(JSON.stringify(run))
```

Check accepts fast, base and jobs (1–32). Bench accepts commits (1–20) and background. Stop and resume take a single ID. The CLI owns the checkout and commands. Cells cannot choose another directory, inject flags or issue arbitrary commands.

## Verify

From packages/ci, run `node_modules/.bin/vitest run test/worktree/Workspace.test.ts test/mcp/Server.test.ts`. Tests use disposable repositories and real platform processes.
