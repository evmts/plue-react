# Release Smithers npm packages

When Will requests a Smithers npm release (HOST-13), the release agent obtains Fable review of the source and resolves blocking findings. The agent runs the source checks, lands verified source on append-only `main` using jj, and starts the [Release workflow](../../../.github/workflows/release.yml). That workflow builds the native helpers, verifies the packed candidate in installed consumers, and publishes in dependency order. Check the final registry integrity and dist-tags against the candidate receipt. Smithers' own release does not require a separate human review.

The local `release/runbook` offers an interactive cut and publish path. A person choosing that path answers its explicit confirmations. For an agent-run release, use the Release workflow. The tag-triggered Release workflow has its own source, credential, environment and integrity checks. Stable publication requires every blocking gate. For prereleases the candidate can publish while the separate gates lane is still running or has failed. Use the verified archive procedure below to resume a partially published train.

## Diagnose grouped test failures

The **Repository and app tests** step runs seven targets in one Smithers plan with up to two running at once. The job uploads a result for each target. Find the failed label in the `smthrs-results-repository-0-<attempt>` artifact and rerun it locally, for example with `pnpm exec smthrs test '//apps/debugger:test' --verbose`. A missing, failed or skipped step withholds release evidence for all seven targets.

The **Release tooling tests** step plans eight test targets together in Smithers and runs up to two at a time. Find the failing label in the step log or the job’s Smithers results artifact. To reproduce one target from the checkout root, run `pnpm exec smthrs test '//.smithers/flows:releaseSuite' --verbose`, substituting the failing label.

The release verifier requires the complete generated command on the source commit. A missing, skipped or failed step leaves all eight checks unverified. A local rerun helps debug a failure. Only the complete successful push run supplies release evidence. **Release smoke** and **npm consumer dedupe** still run separately.

## Check declaration drift

Run `pnpm exec smthrs build '//.smithers/flows:apiBaseline'` from the repository root. Smithers builds or restores every library before comparing the declarations in `dist/esm` and the private adapters in `dist/vendor` with the reviewed baseline. These are the same files the release pack consumes. Missing declarations or a changed API fail the check.

For an independent comparison from source, run `node .smithers/flows/release/check-api-baseline.mjs --build-declarations`. This emits declarations into a temporary tree using each package’s release compiler. It runs up to four compilers at once, allowing one per available CPU and per 2 GiB of available memory, with a minimum of one. A failure stops new work and waits for active writes before cleanup. If the two checks disagree, inspect the library outputs and cache inputs before updating the baseline. Review every API change first.

## Refresh public install commands

After verifying the published packages, consumer tags and clean installs, run
`gh workflow run public-install.yml --repo smithersai/smithers --ref main`.
Check the **Public install commands** result and the resulting pin on main.
The daily schedule retries delayed npm propagation. A push to main checks
the current pin without advancing it. A rehearsal never triggers a refresh.

The refresh compares all three tagged packages with their exact npm version
records before editing files. It requires matching integrity declarations,
the expected commands and exact CLI dependencies. It accepts a preview on
`next` only while `smithers-ci@latest` is still on 0.x. If records disagree,
keep the previous pin and recheck propagation. Clean installs and verification
of downloaded artifacts remain separate release checks.

## Resume an archived release candidate

Start a new `workflow_dispatch` of the existing **Release** workflow with the same `releaseTag` as the original candidate. Supply both `candidateRunId` (the completed Release run) and `candidateArtifactId` (its immutable `release-candidate-<run-id>` artifact ID). Leave `dryRun` enabled to verify the resume without publishing. Re-running the original run does not supply these new inputs and reuses its artifact name, so the workflow refuses any attempt after the first before its first gate; use a new dispatch for an archive resume. Empty archive inputs keep the normal new-candidate build, pack, and smoke path.

The original run may have failed during publication. The archive records tested package bytes and installed-consumer smoke evidence. For a prerelease, check the independent gates lane and its `push-ci.json` separately. A resume repeats the gate checks and restores the original archive without rebuilding or replacing its smoke receipt. The selected run must belong to this repository's Release workflow; fork/PR runs, expired or differently named artifacts, mismatched IDs, and missing integrity are refused.

The downloader selects the immutable artifact ID, caps the download at 512 MiB before writing excess bytes, verifies its SHA-256 archive digest, and extracts only unique flat regular files into a fresh temporary directory. Extraction is bounded by the expected source package count plus five fixed evidence files and 1 GiB of expanded bytes. It then verifies the requested tag's commit, the complete dependency-ordered package roster and versions, lockfile hash, original successful smoke receipt, every tarball's SHA-512 integrity, and any versions already on the registry. Only a fully verified candidate becomes the publish directory. Publication independently runs its preflight again and skips existing versions only when their integrity is identical.

The workflow-run source SHA can differ from the candidate's SHA when a workflow dispatch checks out a separate `releaseTag`. The restoration receipt records both. The candidate manifest and checked-out git tag establish the candidate's source identity; run/artifact metadata establish which workflow produced its archive.

`restore-evidence.json` records the original run/artifact IDs, archive digest, workflow source, candidate source, and packages still missing from the registry. The resumed workflow also archives the verified directory under its own run ID. Each retry can therefore use an immutable archive without repacking.

The workflow prints each package version, tarball and planned consumer tags in promotion order. Publication uploads missing tarballs under `staging`. It verifies every package’s registry metadata integrity (`dist.integrity`), confirmed version (`npm view <name>@<version> version`), and actual tarball download integrity (fetching the tarball bytes from the public npm endpoint and computing SHA-512) before promoting any consumer tag. The tarball fetch verification closes the gap between registry metadata declaring integrity and the tarball being actually fetchable with matching bytes. The tarball URL is derived from the strictly validated package name and version — `https://registry.npmjs.org/<name>/-/<unscoped-name>-<version>.tgz` — not from the local `pnpm pack` filename, which may differ for scoped packages. The fetch uses `curl -q` (no curlrc), HTTPS only (`--proto =https`), no redirects (`--max-redirs 0`), bounded size (50 MiB) and timeout (120 s), no credentials. The `fetchTarball` function is injectable for deterministic tests.

| Release    | `smithers-ci` | Other packages |
| ---------- | ------------- | -------------- |
| Prerelease | `next`        | `next`         |
| Stable     | `latest`      | `latest`       |

Use an exact version for previews until `npm view smithers-ci@next version` confirms the intended release. The publisher reserves `latest` for stable versions that pass the blocking release gates. Publication compares each planned tag independently and preserves any newer version by semver. It creates a missing tag and stops on an unreadable or invalid current version. The local release flow applies the same comparison. These tag writes follow the tested dependency-ordered roster, with `smthrs` last. Version reads retry with bounded backoff for registry propagation.

The Release workflow uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for every upload and dist-tag change. Configure each package for GitHub Actions, repository `smithersai/smithers`, file `release.yml`, environment `npm-publish`. Enable both `npm publish` and `npm dist-tag`. The separate manual `npm-dist-tag.yml` workflow requires a second grant for `npm dist-tag` in the same environment. Neither workflow uses a repository npm token. A dry run checks package names but cannot establish write access.

Publication rewrites `publish-receipt.json` atomically (write to temp, rename) after every package it publishes or promotes, and the run uploads that file as `release-publish-receipt-<run-id>` after the publish step, on failure as well. A train that stopped halfway therefore leaves a record of which names landed, next to the registry preflight the resume runs anyway. `promoted` lists a package only after npm serves the expected consumer tag. A tag read that stays stale stops the train before the next promotion. For previews the publisher also checks every default tag against its pre-upload value. If a default changed, reconcile the registry history before resuming. For a prerelease, verify that `next` moved and `latest` stayed unchanged with `npm view smithers-ci dist-tags --json`. A resume verifies all existing package bytes and versions again, skips identical tarballs, and repeats the idempotent tag writes, including after a partial promotion, unless a newer version now holds the tag. The registry remains the authority; the receipt records progress. `awaiting` lists names whose upload npm accepted and has not served yet; a name whose upload failed is never in it. npm serves a version minutes after it accepts the upload (82 to 498 s on the v1.0.0-rc.18 run), so publication reads each version once after its upload, uploads the next without waiting, then re-reads every awaiting name for up to 30 minutes after the last upload. Different bytes still stop it at once.

The candidate archive is created after installed-consumer smoke passes and before publication starts. The publish receipt is a separate file created and updated atomically during publication. Both reside in the same candidate directory but serve different purposes: the archive preserves the tested bytes, and the receipt tracks publication progress. On an archived-candidate restore, the restore validates that any prior receipt in the archive is bound to the same candidate (`candidateIntegrity` match); a mismatched receipt blocks the restore rather than silently dropping it. An absent receipt is accepted. Its absence from the archive tells you nothing about later upload attempts.

If **candidate lane result** fails, open the corresponding **validate, build, and publish** job first. The former only watches the latter. For a failed upload, compare the separate publish receipt with the archive’s smoke evidence using `candidateIntegrity`, then check npm for every exact version and tag. An `uploadedAt` timestamp records an attempt. If npm reports `ENEEDAUTH`, check the package’s trusted publisher settings and the workflow identity before retrying. Keep the original tag and archive intact.

The receipt includes `candidateIntegrity` binding so a resume verifies it resumes the same candidate, `uploadedAt` with ISO timestamps for every upload attempt (recorded before sending so a crash-restart can distinguish an attempted upload from an unattempted one), and the existing `published`, `promoted`, and `awaiting` arrays. On restart, the publisher reads the prior receipt and recovers upload timestamps if the candidate matches. Tarball download integrity is reverified on every resume — the publisher never trusts a prior receipt's verification state to skip the actual tarball fetch, because registry availability and artifact bytes must be confirmed before each promotion.

Upload of each package records its intent in the receipt before sending. If the publisher loses connection during an upload (ETIMEDOUT, ECONNRESET, etc.), it checks the registry once: a matching integrity means the package was accepted; a 404 means the package might still be propagating. In neither case does the publisher re-upload; the settle loop polls for delayed visibility instead. A definite 429 (rate limit) or 5xx (server error) is safe to retry with bounded backoff jitter. The publisher parses `Retry-After` from npm error output (integer seconds, decimal seconds, or HTTP date), and never waits less than the Retry-After value. Jitter adds a small positive offset on top of the minimum delay; it never reduces the delay below `Retry-After` or the base backoff.

All publishing jobs in the Release workflow share the `npm-publication` concurrency group across release tags, with in-progress cancellation disabled. This keeps each consumer-tag read and write inside one publishing job. Gates, dry runs and source rehearsals use separate groups. GitHub retains only one pending job per group, so dispatch a release again if a later dispatch cancels it while pending.

A missing or expired archive is a failed resume, not permission to rebuild different bytes under an already published version. For a changed candidate, use a new version and repeat the complete release validation. Publication remains controlled by the workflow's existing `dryRun` input and npm-publish environment.

The local restore implementation uses Node, the GitHub CLI, and Python 3's standard ZIP library, available on the workflow's Ubuntu runner. All GitHub calls are read-only and request JSON metadata under API version `2026-03-10`; archive bytes are downloaded by artifact ID. The action token needs `actions: read`. The endpoint and metadata contract is documented by GitHub's [artifact API](https://docs.github.com/en/rest/actions/artifacts) and [workflow-run API](https://docs.github.com/en/rest/actions/workflow-runs).

## A package name that is new to npm

A trusted publisher needs an existing npm package. The release plan checks every package name before any upload, even for a package in an existing scope. If the registry has no package by that name, the account owner must create it from the verified candidate tarball and configure its trusted publisher before resuming. Use the exact archived bytes under the `staging` tag. The resume checks their integrity before promoting any consumer tag.

## Rehearse an untagged main commit

For a fresh candidate before creating a release tag, dispatch **Release** from `main` with `dryRun=true`, an explicit `sourceRef` containing the full 40- or 64-character commit SHA already pushed to main, and `releaseTag` naming the intended `v<version>`. Leave both archived-candidate IDs empty. From a clean checkout of the chosen commit, check the version across the synchronized manifests, sources and changelog before dispatching the rehearsal.

```bash
SOURCE_SHA="$(git rev-parse HEAD)"
VERSION="$(node -p "require('./packages/ci/package.json').version")"
node .smithers/flows/release/set-release-version.mjs --check "$VERSION" &&
gh workflow run release.yml --ref main \
  -f releaseTag="v$VERSION" \
  -f sourceRef="$SOURCE_SHA" \
  -F dryRun=true
```

This path checks out that exact commit and verifies its ancestry to `origin/main`. It runs every existing version, changelog, source, build, and smoke gate, archives the tested candidate, installs and starts the packed CLI on the four installer platforms, and skips publication. The intended tag need not exist. A stale changelog fails its gate. The release lanes below determine whether this stops publication. The candidate records the checked-out source SHA and intended release label.

### Time the installed consumer checks

From the repository root, point `PACK_DIR` at a verified candidate directory containing `manifest.json` and its tarballs. Use the same archive and the same initial cache state for each comparison.

```bash
time node .smithers/flows/release/release-consumers.mjs "${PACK_DIR:?Set PACK_DIR to the verified pack directory}"
```

npm and pnpm run side by side against one local registry. Each manager installs one project at a time in a fresh directory. Their output can interleave. Both finish before the Bun profiles run, and the receipt preserves manager order. Compare the individual `consumer ok` lines and final `consumerMatrix` counts as well as elapsed time. This command runs only the consumer matrix. It neither publishes packages nor replaces the full release checks.

The full smoke run also logs elapsed milliseconds for `isolated imports` and `installed CLI MCP handshake`. Use the end event for each phase when comparing wall time. Individual probes can overlap. Each package still runs in two fresh Node processes, first ESM and then CommonJS. Up to four packages load at once, limited by available CPUs and memory. Check the package summaries in manifest order and verify both manager handshakes before accepting the receipt.

### Prereleases

A suffixed version such as `1.0.0-rc.1` is a prerelease. It publishes under the npm `next` dist-tag only. The publish job runs two parallel lanes.

| Lane        | Runs                                                                       | A failure                                   |
| ----------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| `candidate` | Version check, build, pack, installed-consumer smoke, archive, publication | Fails the run and stops publication         |
| `gates`     | Release-specific gates and verification of shared push CI results          | Shows red on the run; the run does not fail |

A rehearsal of a prerelease is green when the `candidate` lane, the native helpers and the installer jobs pass. Read the `gates` lane for what is red on that commit; its results are in `release-gate-results-<run-id>-gates`. Installer signing does not run for a suffixed version.

The hosted workflow runs the root flows typecheck and suite, exclusive fault matrix and disaster recovery check. The other build graph checks run once in push CI. **Verify push CI** reads the run for the validated source commit on main, which can differ from the workflow revision. Each shared command must match the generated workflow, including all workspace shards. An exemption in the known-red list, missing or ambiguous job, skipped step, failed check or pending run leaves the report unverified. The default local command still runs the entire inventory.

Open `push-ci.json` in the gate results artifact for job links. To refresh the CI portion after a queued run finishes, use a clean checkout of the validated commit and GitHub CLI with Actions read access. This command checks the working revision and reads CI. It cannot change the original workflow result or publish a package.

```sh
node .smithers/flows/release/push-ci.mjs "$(git rev-parse HEAD)"
```

To move a tag manually for a package in the release roster, dispatch `.github/workflows/npm-dist-tag.yml`. It installs npm 11.21.3, uses GitHub Actions OIDC trusted publishing (`id-token: write`), and requires an exact published version. Moving `latest` from a 0.x version requires `replaceZeroLatest=true`.

```sh
gh workflow run npm-dist-tag.yml -f package=@smthrs/flows -f version=1.0.0-rc.8 -f tag=latest
```

Before starting a stable release, wait for the exact main push to pass. Use the command above to confirm. If the run was cancelled or only some jobs were retried, rerun all jobs for that commit and verify again. A different commit cannot qualify it.

The single stable `release` lane requires successful push verification, release-only checks and a current changelog before building or restoring a candidate. Missing evidence blocks publication. A pending check does too. Dispatch a fresh release after CI passes.

New candidates must pass installed-consumer smoke on Node 26.15.1 with npm 11.16.0, using the tarballs they were packed as. The separate `release-smoke-evidence-<run-id>` artifact retains `node26.json`; its upload also runs on failure. The candidate's `smoke-evidence.json` is the Node 26.15.1 receipt. Archived-candidate restores preserve the original receipt.

`sourceRef` is refused for publication and for every archived-candidate restore, including a restored dry run. Those paths still require a real release tag pointing to the exact tested source. An untagged rehearsal does not authorize creating or pushing that tag. The local rehearsal script skips the checkout action, so it does not establish that GitHub checked out the selected SHA.
