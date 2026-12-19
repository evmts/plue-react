# `smithers.sh` (`apps/sh`)

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Reconnect to the same shell from your browser or CLI.</strong></p>

<p align="center">
  <a href="https://smithers.sh/app">Open a sandbox</a> ·
  <a href="#cloud-access">Cloud access</a> ·
  <a href="#commit-a-file-from-the-terminal">Commit a file</a> ·
  <a href="#run-locally">Run locally</a>
</p>

## Overview

Smithers keeps your shell running in a sandbox so you can reconnect after closing a tab. The terminal-first client is built with `@effect/ui`, a Cloudflare Worker, and a retained zmux shell in each container. The browser includes a text surface and an optional Ghostty adapter. The default build currently uses the text surface.

## Quickstart

With hosting access, sign in at [smithers.sh/app](https://smithers.sh/app). Run `pwd` in the empty sandbox. Reconnect to the same running session and look for the command and its output in the terminal snapshot.

## What it does

- **`smithers.sh` (`/`)** features [Smithers CI](https://ci.smithers.sh) above a directory of Smithers projects. The same links appear for everyone and in the static HTML before JavaScript runs. `test/FrontDoor.test.ts` checks both versions.
- **Signed-out and unadmitted screens** say they belong to the hosted preview, give the import envelope (public repositories under 100 files and 4 MiB), keep **Sign in with GitHub** or **Request to add repo**, and link to the local durable flows guide, `smithers-ci` and `/docs`, which have no repository size limit.
- **`smithers.sh/app`** → drops straight into a terminal in an empty sandbox.
- **`smithers.sh/<org>/<repo>`** → checks hosting approval. An unadded repository shows **Request to add**. An approved repository with no workspace shows **Add repo** to a signed-in hosting operator. Its terminal opens once the source files are ready.
- **Minimal left sidebar** — sandbox switcher, **Fork**, **Stacked Changesets** (create/stack/merge), single-driver/multi-viewer control badge, and GitHub sign-in / quota pill. Everything else is the terminal.
- **Permissions & quotas** — GitHub sign-in required. Only maintainers can drive/commit on `main` or merge changesets into `main`. Non-maintainers can view `main`, fork sandboxes, open empty sandboxes, and create stacked changesets within daily/active quotas.
- **Sandbox commits** — `sfs commit` on a writable fork returns a CitC commit ID. Sandbox history and changesets read the stored commit receipts.
- **Single-driver multiplayer** — one principal drives (human today, `agent` principal built in for later), others watch live read-only. Each browser attaches to the sandbox’s retained PTY. A reconnect receives a native terminal snapshot and fresh driver status.
- **Client-agnostic architecture** — the browser (`smithers.sh`), local CLI (`smithers-sh`), and bare-metal clients (`nyc-01`/`nyc-02`) speak the exact same `HubClient` + WebSocket protocol.
- **Bring Your Own Agent + Smithers Code Mode MCP** — run any agent inside the sandbox with preinstalled `smithers-mcp`, or attach an external agent to `/api/mcp` (`smithers_search` + `smithers_execute`).
- **Pairing without showing the credential** — **MCP / CLI** shows the MCP URL and the attach command; **Copy token** and **Copy command** put the bearer token on the clipboard. The token is never rendered and never held in the app model.

## Cloud access

The [Cloud waitlist](https://ci.smithers.sh/invite) is the default. Only the exact operator setting `SH_CLOUD_SALES=enabled` enables the sales UI and opens the checkout and paid fork routes. Build and deploy the site and ShApi together with the same setting. Unset it and rebuild both to return to the waitlist. This switch does not change existing provider subscriptions or external payment links. The billing service has its own controls and must also permit sales. Review the waitlist canary and public terms before enabling purchases.

For a website-only waitlist update, complete the same pre-deploy checks in [scripts/deploy.mjs](scripts/deploy.mjs). Run Alchemy with `SH_SITE_ONLY=1` and `--include smithers-sh` for both plan and apply. Confirm the plan retains the deployed ShApi service binding and leaves sandbox images, domains, storage and API versions alone. Verify the live landing page, Cloud page and waitlist, then check that both purchase routes return `403 waitlist_only`. This scoped deployment cannot change the API service itself.

The site still allows invited team gifts, existing session management, signed payment callbacks and settlement while sales are closed. Use **Stop session** at `/cloud` to finish a running session early. Closing the browser leaves the timer running. The timer stops when the Hub accepts Stop. Snapshot and shutdown retries add no time. The hold stays in place until shutdown is verified and settlement succeeds. Commit changes with `sfs commit` before the time limit.

The Hub forks the CitC workspace and starts the same on-demand SFS mount used in preview. Smithers builds use a loopback adapter for action results and content-addressed artifacts. A Cloudflare outbound HTTP intercept attaches the sandbox identity. Only a live paid sandbox can use the service. Results are shared across paid forks by the same person from the same source. A cache hit shortens work but the clock keeps running until stop.

See [billing setup and verification](../mvp/docs/features/compute-billing.md#smitherssh-cloud-forks) before enabling checkout.

See [agent CI in paid Cloud forks](AGENT-CI.md) for automatic check requests, team learning, limits and operator setup.

## Watch a CI run

Open **View CI run** in the sidebar of a running paid Cloud fork. The signed-in fork owner can follow the latest [agent CI request](AGENT-CI.md) at `/ci?sandboxId=<fork-id>` or add `&requestId=<uuid>` to follow one request. Opening the viewer only reads progress. Closing it leaves the fork running.

Select a check to see its recorded reason and prerequisites. Choose a prerequisite to inspect it. The arrow keys move between checks, Home and End select the first and last checks, and Escape resumes following the active or failed check. A waiting or skipped check lists unfinished prerequisites when available.

The graph draws only recorded dependencies. It expands as the runner publishes new steps. **Reused** means a prior result was accepted. The duration on that check belongs to this run. The viewer shows the duration of previous work only when a separate measurement is available. Parallel checks can overlap, so that figure does not measure elapsed time saved.

### Run the viewer locally

Build the browser assets once from `apps/sh` with `pnpm run build`. Both commands below print a loopback URL. Open it in your browser and use Ctrl+C in the terminal to close the viewer.

To **start checks** in a trusted workspace, use a project CLI that writes `SMITHERS_CI_RUN_FILE` progress. The command defaults to `//...` and uses the workspace’s `node_modules/.bin/smthrs`. Set `SMITHERS_CLI` to override the executable.

```sh
node scripts/watch-ci.mjs /path/to/project //web:test
```

To **follow an existing durable flow**, run the CLI in the project containing the run. Replace `run-1` with the ID from `smthrs runs list`.

```sh
(cd /path/to/project && smthrs runs logs run-1 --follow --format jsonl) | node --import=vibelang/register scripts/watch-flow.mjs
```

The flow viewer accepts one ordered journal up to 16 MiB. It reads recorded times and projects the latest state per step with `RunTrace.monitorFromJournal` from the [catalog’s `@smthrs/gateway`](../../docs/libraries.md). It does not execute the flow or send journal payloads to the browser. Older journals may lack a plan, dependency edges or timings. CI progress is best effort and capped at 512 KiB. Use the CLI or final execution receipt to confirm the outcome.

To preview the [`@effect/ui` viewer](src/ui/CiPage.ts) without running a project, start `pnpm run dev` and open `/test/ci/`. The labeled example expands over 11 seconds. Add `?failure` to see a failed check or `?at=7` to pause at seven seconds. The production build excludes this example.

## How repository files reach a shell

```mermaid
flowchart LR
    person["Browser or CLI"] -->|HTTP or WebSocket| api["ShApi · Cloudflare Worker"]
    api -->|repo status, Add, open| hub["ShHubObject · app state and CitC Hub"]
    hub -->|explicit Add pins and verifies source| github["GitHub"]
    hub -->|refs, commits, sandbox records| sql["Durable Object SQLite"]
    hub -->|file bytes and manifests| r2["Cloudflare R2"]
    api -->|terminal attachment| box["ShBoxObject · one per sandbox"]
    box -->|attach| shell["zmux shell · Cloudflare Container"]
    shell -->|file I/O at /s/owner/repo| sfs["SFS · Linux FUSE"]
    sfs -->|fetch base or flush fork edits via scoped HTTP| hub
```

The hosted app builds its Hub service from [the embedded CitC implementation](worker/citc/index.ts). The Worker supplies SQLite and R2 through Effect layers in [ShApi](worker/ShApi.ts). SFS runs inside the container. A program can open `/s/owner/repo/README.md` as an ordinary file while Hub holds the pinned tree and its contents.

## Commit a file from the terminal

In a repository fork, run the following with the name of the mounted repository.

```sh
cd /s/owner/repo
printf 'hello\n' > greeting.txt
sfs commit owner/repo -m 'Add greeting'
```

The daemon sends the fork’s current commit, storage generation and changed files to Hub through the container’s scoped connection. Hub advances the fork and returns its commit ID. Creating a changeset in the sidebar captures that revision for review. The default branch advances when a maintainer merges the changeset.

If the commit reply is lost, the mount temporarily refuses edits. Retry the same command with the same message. SFS asks Hub for the outcome of the saved request. An accepted commit returns its original ID. A verified Git tree rejection leaves the draft available for correction. If Hub cannot establish the outcome, the draft stays frozen.

An imported mount contains the source files. For a Git working copy rooted at the mount, the sandbox’s post-commit hook reads the local commit’s tree ID and asks Hub to verify it before publication. An extra untracked file or a permission change that Git cannot represent causes the hook to report failure and preserves the draft. Git has already created its local commit when this hook runs. `jj commit` uses Jujutsu’s own commit path. Use `sfs commit` to publish the mounted fork directly.

## Changeset publication

Creating a changeset captures the committed file tree on its fork. A maintainer’s merge applies the captured changes to the current CitC default branch, preserves independent edits and advances the shared main mount. An overlapping edit or a changed source ref returns a conflict. A retry uses the stored landing receipt. The response identifies the source commit, landed commit and manifest. To verify the files, resolve the default ref and read its tree from the Hub.

The durable capture, land and finalize steps use `@smthrs/flow`, `@smthrs/plan` and the Node or Cloudflare host from the [library catalog](../../docs/libraries.md). Publishing to GitHub requires a separate explicit action. The terminal’s merge control publishes to CitC.

## Repository hosting requests

Visitors and signed-in people can open **Host a repo** at `/host`. Enter `owner/repo` or a GitHub repository URL and choose **Continue** to see the repository's existing hosting state. An unapproved repository offers **Request to add repo**. An approved repository awaiting installation offers **Add repo** to its hosting operator. A GitHub owner whose name is also a reserved site path, such as `docs`, opens under `/app/repos/docs/<repo>`.

Visiting a repository URL checks `GET /api/repos/:org/:repo/admission`. The lookup reports public repositories explicitly added by a hosting operator or listed in `SH_PUBLIC_APPROVED_REPOSITORIES`. Configure operator GitHub logins in `SH_REPOSITORY_PROVISIONERS`. An operator can choose **Add repo** for any supported GitHub repository without first editing the deployment. Opening its URL reads status. Adding records the signed-in person's explicit request and starts the source import. A successful public import makes the repository visible after reload while its approving operator remains configured. Removing a preconfigured repository from the list withdraws its list-based approval. A pending or failed import of an unlisted repository stays off the public list. The source reader currently supports public GitHub repositories. An existing workspace stays available, and its operator can select **Import source**. An import into existing storage requires an untouched bootstrap. A conflicting branch or an existing edit leaves the workspace intact.

| Action | HTTP request | Result |
| --- | --- | --- |
| View source status | `GET /api/repos/:org/:repo/source` | Current state, including an installed GitHub commit when available |
| Add repo | `POST /api/repos/:org/:repo/add` | Persisted request ID before any GitHub read |
| Start or resume | `POST /api/repos/:org/:repo/add/launch` with `{ "requestId": "…" }` | A verified source receipt or an actionable failure |

Source import uses the catalog’s `@smthrs/integrations` GitHub client and `@smthrs/flow` with its Node or Cloudflare runtime. It pins the public default-branch commit, verifies each Git blob and reconstructs the complete Git tree. The stored receipt identifies both the upstream commit and the CitC commit that a new fork mounts. Reloading only reads status. After an interrupted launch, the original operator can resume the same request. If that operator loses hosting authority, a current operator can explicitly start a fresh request.

The importer supports regular files, executable files and symlinks with UTF-8 targets. It refuses truncated trees, submodules and explicit empty subdirectories. The tested import envelope is 100 files, 32 subdirectories, 1 MiB per file and 4 MiB in total. If GitHub rate-limits an import, the app shows the UTC time to retry and the launch API returns it in the `Retry-After` header. **Retry import** uses the same request and pinned revision. Retrying early, including after a reload, makes no upstream request. After the wait, the import resumes at the interrupted step. The Smithers monorepo exceeds the current limits.

`POST /api/waitlist/join` forwards a hosting request to the existing waitlist service through the `CHAT_API` binding. Signed-out visitors can submit a repository URL. A submission receipt records a request for team review. A missing or unavailable binding returns HTTP 503. The Worker records a `sh_api.waitlist_proxy` span and counts requests by outcome in `smithers_sh_waitlist_requests`. See the [waitlist contract](../mvp/docs/features/waitlist.md).

## Existing terminal sessions

New containers reach Hub through the host binding scoped to their sandbox and mounted repository. Attaching a viewer keeps the same storage identity. An already-running container that uses the older credential receives HTTP 409 (`legacy_storage_session_requires_migration`) on execution. Preserve outstanding drafts and complete an operator-managed restart before accepting new commands there. A previously issued credential retains its original expiry. Changing the signing secret requires a separate operator decision because other Hub clients use it too.

## Run locally

Use `smithers-sh attach --repo owner/repo` for an existing repository. Request or add a new repository in the browser. An unsupported CLI command or malformed `--repo` exits before contacting the server.

```bash
# Terminal 1: start local / bare-metal hub (real shell sandboxes + WebSocket multiplayer + MCP)
pnpm --filter @smthrs/sh dev:server

# Terminal 2: start @effect/ui frontend
pnpm --filter @smthrs/sh dev

# Optional: attach from your local terminal or bare-metal host
node apps/sh/src/cli/main.ts attach --url http://127.0.0.1:8787 --token <token>
```

## Container terminal

The image starts `zmuxd` under `tini` as user 1000. The daemon starts Bash with a small allowlist of environment variables. The shell keeps its process ID, directory and variables while the container and shell are alive.

Each browser WebSocket reaches the sandbox’s Durable Object. It checks the driver lease and uses the catalog’s `@smthrs/platform-cloudflare` `ContainerTerminal` to run a private stdio client in the container. The client uses the pinned official zmux SDK over a Unix socket. Every viewer receives the current terminal screen and subsequent output. Only the current driver can send input or resize. Closing a tab ends that tab’s client. Reconnect attaches to the same shell, including an exited shell’s final screen.

The CLI attaches to the same shell and sends its bearer credential in the WebSocket authorization header. It returns a failure exit code if the connection is refused. After Bash exits, the current driver can press Enter to start a fresh shell.

Selecting a fork records its ID in the URL. Repository forks use `/<org>/<repo>/<sandboxId>` and scratch sandboxes use `/app/<sandboxId>`. A reload uses that exact ID. An inaccessible or stopped sandbox shows an error.

**Stop** disconnects terminal clients. On a fork, SFS flushes the mounted draft to Hub and the Worker independently checks the sandbox, base commit and overlay generation. The provider then snapshots files outside the mount, including `/workspace`. A stopped receipt requires confirmation that compute ended. If compute status is uncertain, the sandbox keeps its slot and Stop can be retried. If the provider confirms that a previously started container is gone and no checkpoint exists, the sidebar shows **Recovery required** and releases the slot. Hub retains the last flushed repository draft. Files written only inside the lost container have no verified checkpoint. If a start acknowledgment is missing, the slot stays charged until the host can establish what happened. A retry takes a fresh checkpoint if compute is still running. These checkpoints preserve files. Shell processes and their memory end with the container.

### Recover a flushed repository draft through the API

As the fork owner, read `GET /api/hub/v1/sandboxes/{lostId}` to get the saved mounts and overlay. Create a fresh personal fork of the same repo and read its Hub sandbox record **before opening the terminal**. Continue only when the new fork has an empty overlay, a separate writable ref and the same repository and base commit as the lost mount. If the base differs, stop here.

Send `PUT /api/hub/v1/sandboxes/{newId}/overlay` with `{ "expectedGeneration": <new fork generation>, "overlay": <saved overlay> }`. Omit `mounts` to preserve the new fork's ref. If the request conflicts or the reply is lost, read the new fork again. A matching overlay and unchanged mounts confirm the copy. Stop if the fork contains different changes. After success, open the new fork and verify the recovered files. The original draft stays in Hub. This restores the saved repository changes. Files that existed only in the old container, including scratch files in `/workspace`, require a container snapshot.

The local browser-to-container test uses Chromium, workerd and Docker. Build the image with `docker build -t smithers-sh-pty-test:local apps/sh/infra/sandbox`, then run `SH_CONTAINER_BROWSER_TEST=1 pnpm --filter @smthrs/sh exec vitest run test/HostedTerminalBrowser.test.ts`. It runs the production Worker bundle and verifies the kernel mount, a fork write with independent Hub readback, the same shell PID across reload, Ctrl-C and driver handoff. Add `SH_LIVE_PUBLIC_IMPORT=1` to import public `smithersai/hub` through the button and compare its mounted README with the pinned upstream bytes. On a new fork it compares every path, Git file mode and blob ID to the pinned GitHub tree, reloads, verifies the browser reconnects to the same fork, and repeats the comparison before writing. To use a different small public repository within the import limits above, choose one with a root `README.md` and set `SH_E2E_REPOSITORY=owner/repo`. This optional run consumes GitHub’s anonymous API quota.

The sandbox uses the two static SFS binaries built with Zig 0.17.1 from [smithersai/sfs at f767d31](https://github.com/smithersai/sfs/tree/f767d31889a97f36cc86b20dae8931105fd0a9af). In that checkout run `zig build -Dtarget=aarch64-linux-musl -Doptimize=ReleaseSmall` or substitute `x86_64-linux-musl`. The image includes Debian’s standard `fusermount3`. SFS opens the kernel mount as the sandbox user, and startup waits for the daemon’s hydration and mount receipt. Shared main exposes a read-only checkout. A fork has a writable overlay that `sfs flush` persists to Hub.

To test a built image, run `apps/sh/scripts/test-terminal-image.sh IMAGE arm64` or use `amd64` for an x86-64 image. The check starts the actual image with networking disabled, verifies the native tools match the requested architecture, and opens the same shell from separate clients. Set `CONTAINER_ENGINE=podman` to use Podman.

## Verify & deploy

```bash
pnpm --filter @smthrs/sh typecheck
pnpm --filter @smthrs/sh test
FLOWS_WORKERD_SMOKE=1 pnpm --filter @smthrs/sh test  # Includes a real local Durable Object restart
SFS_NATIVE_SMOKE=1 pnpm --filter @smthrs/sh test      # Native sfs on PATH or SFS_NATIVE_BINARY
pnpm --filter @smthrs/sh e2e          # Real Chromium E2E against built SPA + local hub
pnpm --filter @smthrs/sh e2e:waitlist  # Chromium, signed-in and signed-out receipts, isolated local Postgres
pnpm --filter @smthrs/sh e2e:prod     # Real Chromium E2E against https://smithers.sh
pnpm --filter @smthrs/sh deploy       # Pre-deploy E2E -> Alchemy deploy -> Post-deploy live E2E
```

Repository pages may have asset-like names, such as `/mrdoob/three.js`. After checking for a real static file, the site serves the app for a document request to that repository. Missing scripts, styles and other assets return 404. The site records the routing outcome and request ID without the repository name.

The signed-out release check visits and reloads a fresh, unapproved repository URL and expects **Request to add repo**. Run it alone with `pnpm --filter @smthrs/sh e2e:prod --grep "first visit and reload"`.

The signed-in fork check uses `SH_E2E_REPOSITORY`, a canonical `owner/repo` that the team has already added for release testing. It requires an authenticated test session and a completed source import. It writes and removes a unique file on a new fork and stops the fork. A signed-in production release run fails if the fixture is missing. Playwright reports the check as skipped when there is no production session.

The terminal site and API ship from `apps/sh`. The bound ChatApi ships independently from `apps/mvp`. For a change to both, use the [hosted deployment environment](../mvp/docs/infrastructure.md#deploy) for preflight, plan and publication. Preflight accepts configurations with GitHub sign-in disabled. Run `pnpm --filter @smthrs/mvp run plan --include ChatApi`. This selects ChatApi and its declared dependencies in the prod stage. Compare the planned bindings with the active Worker, including sign-in, storage and service bindings. Review any addition, removal or type change, then run `pnpm --filter @smthrs/mvp run deploy --include ChatApi --yes` before releasing the terminal.

The live waitlist check sends `HEAD /api/waitlist/join` and expects `405 Allow: POST`. It then posts an empty JSON object twice. The signed-out request must return `400 invalid_repo_url`, and the request with an expired session cookie must return `401 authentication`. Both bodies omit the repository URL. If the expired-cookie request returns the same validation error as the anonymous request, check which ChatApi version the terminal is bound to. After updating the backend, rerun `pnpm --filter @smthrs/sh e2e:prod --grep "public waitlist is reachable"`. This post-deploy check detects a mismatch after the terminal is already live.

Before deployment, `e2e:waitlist` verifies submission and database readback using the local test Postgres (`pnpm --filter @smthrs/mvp db:up`). It checks the receipt against the stored request, including a repeat submission from the canonical URL.

## Open source directory

The static docs page at [Open Source](https://smithers.sh/open-source) ships with
the homepage. Its native disclosures and source links work offline from a built
checkout. The rows in `scripts/open-source.json` are a curated list. Check
the license, active Smithers maintenance and canonical source before adding
a project. Include only published packages, each once. Put single-package
npm names on the repository and monorepo names on the package paths.
The nearest listed ancestor owns each group. Repository totals include every
listed descendant. They measure downloads, including dependencies.

Run `node scripts/refresh-open-source.mjs` with GitHub CLI access to refresh the
snapshot. It ignores unrelated repositories and stops before writing if a
selected repository disappears, becomes archived or a package lacks a valid
measurement for the same week.
Run `node --test scripts/open-source.test.mjs` from a full checkout to check
coverage, then `pnpm e2e` for the keyboard and mobile regression tests.
