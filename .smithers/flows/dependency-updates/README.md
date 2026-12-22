# dependency-updates

A Smithers Cloud workflow that scans configured package manifests for outdated
third-party dependencies, groups compatible updates, separates major/0.x
breaking bumps, discovers existing PRs (including Dependabot) per dependency
to avoid duplicates, and provides an optional isolated check+write path for
scoped PRs.

## Invocation

### Automatic (cron)

Runs Monday 15:00 UTC. Overlap is skipped, no catch-up. Registered in
`factory.json` with cron trigger `0 15 * * 1`.

### Manual (Smithers Cloud)

1. Open your repository in the **Smithers Cloud** dashboard.
2. Navigate to **Actions** > **Run**.
3. Select the **dependency-updates** flow.
4. Set branch to **main**, leave inputs empty.
5. Click **Run**.

Prerequisites: manual access must be enabled for your repository in the
Smithers Cloud settings. Verify the run completed by checking the run
summary in the Actions UI.

### Direct scan (no install needed)

```sh
node .smithers/flows/dependency-updates/scan.ts --cloud-preview --repo smithersai/smithers
```

## What it does

The CiJob runs `scan.ts` with `--cloud-preview` mode. It fetches real data
from registries permitted by Cloud egress (registry.npmjs.org and github.com
only):

- **npm**: `registry.npmjs.org/<package>` with bounded timeout (30 s) and
  retries (2). No credentials. Filters prereleases, respects `maxBump` policy.
  Throws on HTTP errors (never silently returns stale data).
- **Node runtime**: in cloud mode, resolved via `npmLatestStable("node", ...)`
  from registry.npmjs.org. In standalone mode, `nodejs.org/dist/index.json`.
- **GitHub Actions**: parsed (`uses: action@ref`), reported as unsupported.
- **GitHub PRs**: in cloud mode, discovered from public
  `https://github.com/{owner}/{name}/pulls` HTML page (embedded JSON).
  Reports incomplete when totalCount exceeds visible results. In standalone
  mode, paginated listing from `api.github.com` (fail-closed, rejects
  truncated lists).
- **Version pins**: only exact (`5.9.3`), caret (`^5.9.3`), or tilde
  (`~5.9.3`) pins are accepted. Complex ranges are rejected with an error.

### Pilot config

Scans only `smithersai/smithers` with a small surface:

- `package.json` with `only: ["typescript"]`, maxBump `minor`
- `.node-version` (currently `26.15.1`), maxBump `patch`

### Update strategy

- **No blind latest**: resolved from registry with semver policy, no
  dist-tag fallback
- **Group compatible**: patch + minor together (configurable)
- **Separate breaking**: each major bump and each 0.x minor bump isolated
- **Per-dependency PR matching**: exact branch match and title match
  (`Bump foo from X to Y`, `Update Node.js to X`). No prefix false
  positives: `foo-bar` does not match `foo`
- **Bounded concurrency**: default 5, clamped to >= 1
- **Bounded retries**: default 2, clamped to [0, 5]

## Optional write path (npm only)

**Smithers Cloud runs scan/preview only.** The Cloud CiJob discovers
updates and reports them; it never writes PRs. The write path
(`applyGroupWithChecks`) is designed for a **standalone parent process**
that supplies opt-in `GitWriteAdapter` and `ContainerRunner` adapters
from `adapters.ts`. Only root `package.json` npm manifests are
supported for writes. GitHub Actions and runtime-pin manifests are
scan-only and cannot be written.

Steps:

1. **Validates authorization**: repo match, 40-hex baseSha, non-empty
   token, safe branch name. Rejects before touching any adapter.
2. **Rejects non-npm and non-root** manifests.
3. Checks if the branch already exists via `GitWriteAdapter.branchExists`.
   If the branch exists without a corresponding PR, reports `skipped`
   (orphan branch needing reconciliation), not `pr-exists`.
4. Gets base source archive via `GitWriteAdapter.getArchive` at immutable
   `baseSha` (public GitHub tar for confirmed SHA).
5. Runs **baseline checks** in an isolated container (offline by default,
   no mounts, stdin archive, `--cap-drop=ALL`, `--user=node`):
   `npm ci --ignore-scripts && npm run lint && npm test && npm run smoke`.
   Blocks publish if baseline fails. For real `npm ci`, the caller must
   provide a `registryNetwork` pointing to a pre-existing
   operator-managed Docker network with npm-registry-only egress.
6. Reads root `package.json` from the archive, rewrites version strings
   via JSON parse (not regex) in dependencies/devDependencies only.
7. Regenerates `package-lock.json` via `npm install --package-lock-only
   --ignore-scripts` with updated manifest overlaid. Validates lock
   output is valid JSON.
8. Runs **candidate checks** in a fresh isolated container with updated
   manifest AND regenerated lockfile. Blocks publish if candidate fails.
9. Invokes optional `DownstreamCheckSeam` and blocks on incompatible.
10. Publishes exactly `package.json` and `package-lock.json` via
    `GitWriteAdapter.publishFiles` (Git Data API: blobs, tree with
    correct tree SHA from base commit, commit, ref, PR). Checks base
    branch hasn't moved and no PR already exists. No auto-merge, no
    force-push, no merge, no delete.

`WriteAuthorization` requires explicit `repo`, `baseSha` (immutable),
`baseBranch`, `token` (never passed to containers or included in error
messages), and `labels`. `ContainerRunner` runs each call in a fresh
Docker container: offline by default (`--network=none`), with
`--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--user=node`,
`--workdir=/tmp`, no volumes, stdin tar.gz. File overlays restricted to
`package.json` and `package-lock.json` only, with strict base64
validation. Set `registryNetwork` to an existing isolated Docker
network for containers that need npm registry access.

## Per-repo statuses

| Status        | Meaning                                  |
| ------------- | ---------------------------------------- |
| `updated`     | PR opened successfully                   |
| `pr-exists`   | Existing PR covers this dependency       |
| `skipped`     | No manifest changes or preview mode      |
| `unsupported` | Manifest kind not yet implemented        |
| `error`       | Failed (detail has reason); never silent |

## Verification

Run the tests:

```sh
node --test .smithers/flows/dependency-updates/test/dependency-updates.test.ts
```

Expected output: all tests pass with no network calls (injected fetch).
Covers: semver, version pin validation, breaking detection, policy gating,
grouping, PR matching (branch and title), npm/node registry resolution,
cloud PR discovery (HTML parsing), `only` allowlist filtering, scan with
errors/unsupported, `processGroups` idempotence/retry/concurrency, manifest
rewriting, write path (baseline fail blocks, candidate fail blocks,
non-npm rejected, branch exists detected, downstream hook invoked,
successful publish asserts exact files), `boundedFetch` retry behavior,
workflow file assertions, `factory.json` projection assertions.

## Failure remedy

If the cron job fails:

1. Check the CiJob output for `ERROR:` lines (registry errors, file not
   found, unsupported version formats)
2. Verify registry.npmjs.org is reachable from Cloud egress
3. For PR discovery failures in cloud mode, `PR DISCOVERY:` lines indicate
   whether the HTML page was unreachable or the embedded JSON changed format
4. The scan exits non-zero on any error; the cron will retry on next
   schedule (overlap skip prevents concurrent runs)

## API adapters (opt-in, npm writes only)

`adapters.ts` provides concrete implementations of `GitWriteAdapter` and
`ContainerRunner` for use by callers that want the full write path.
**Only root `package.json` npm manifests are supported for writes.**

### Prerequisites

- **Node 24+** required (uses `--experimental-strip-types` via the
  workflow; test runner uses `node:test`).
- **Public repositories only**. The archive fetch and HTML PR discovery
  use unauthenticated public GitHub endpoints.
- **GitHub token** with `contents: write` and `pull-requests: write` on
  the target repository. Token is never passed to containers or included
  in error messages.
- **Docker** available on the host for `ContainerRunner`. Uses
  `child_process.spawn` with `shell: false` and an argv array (no shell
  interpolation). Each call runs in a fresh container:
  `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--user=node`,
  `--workdir=/tmp`, no volumes. Fixed `node:22-slim` image, 1 GB memory,
  2 CPUs.
- **Container networking** defaults to `--network=none` (offline). This
  means `npm ci` and lock regeneration will fail for packages that need
  registry access. For real installs, pass `registryNetwork` with the
  name of a **pre-existing operator-managed Docker network** that
  permits egress only to `registry.npmjs.org`. The flow never creates,
  provisions, or modifies Docker networks. `host`, `bridge`, and
  `default` are explicitly rejected.
- Caller must explicitly opt in by passing `enabled: true` to
  `createContainerRunner`.

### Limitations

- `GitWriteAdapter` creates branches and PRs only; it never force-pushes,
  merges, or deletes. It reads the base commit's tree SHA via
  `GET /git/commits/{sha}` before creating the new tree. If the base
  branch moves between authorization and publication, the publish fails.
  All API calls have a 30 s timeout and reject redirects.
- `ContainerRunner` isolates execution with no host credentials. File
  overlays are restricted to exactly `package.json` and
  `package-lock.json` with strict base64 validation. Output is bounded
  to 10 MB. Network access requires an explicit `registryNetwork` opt-in
  to an existing isolated network.
- Only root `package.json` npm manifests are supported for the write
  path. GitHub Actions and runtime-pin manifests are scan-only.
- No auto-merge. PRs require manual review.
- The default `execFn` uses `node:child_process.spawn` directly. No
  custom shell adapter is needed.

### Example caller

```ts
import { createContainerRunner, createGitWriteAdapter } from "./adapters.ts"
import { applyGroupWithChecks, type WriteAuthorization } from "./updates.ts"

const gitAdapter = createGitWriteAdapter(fetch)
const runner = createContainerRunner({
  enabled: true,
  registryNetwork: "npm-only" // pre-existing operator-managed network
})

const auth: WriteAuthorization = {
  repo: { owner: "myorg", name: "myrepo" },
  baseSha: "abc...40hex...",
  baseBranch: "main",
  token: process.env.GITHUB_TOKEN!,
  labels: ["dependencies"]
}

// const result = await applyGroupWithChecks(group, config, auth, runner, gitAdapter)
```

## Changing or disabling the cron trigger

To change the cron schedule, edit the `cron` field on the
`dependency-updates` trigger in `.smithers/FACTORY.ts`, then regenerate
`.smithers/factory.json` (run the factory build step).

To disable only the weekly cron while keeping manual runs and the catalog
entry, remove or comment out the `dependency-updates-weekly` cron trigger
in `.smithers/FACTORY.ts` and regenerate `.smithers/factory.json`. The
`dependency-updates-manual` trigger and the flow entry remain, so the
flow can still be started from the Actions Run UI.
