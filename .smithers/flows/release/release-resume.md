# Release Smithers npm packages

When Will requests a Smithers npm release (HOST-13), the release agent obtains Fable review of the source and resolves blocking findings. The agent runs the source checks, lands verified source on append-only `main` using jj, and starts the [Release workflow](../../../.github/workflows/release.yml). That workflow builds the native helpers, verifies the packed candidate in installed consumers, and publishes in dependency order. Check the final registry integrity and dist-tags against the candidate receipt. Smithers' own release does not require a separate human review.

The local `release/runbook` offers an interactive cut and publish path. A person choosing that path answers its explicit confirmations. For an agent-run release, use the Release workflow. The tag-triggered Release workflow has its own source, credential, environment and integrity checks. A denied permission or failing gate stops publication and promotion. Use the verified archive procedure below to resume a partially published train.

## Resume an archived release candidate

Start a new `workflow_dispatch` of the existing **Release** workflow with the same `releaseTag` as the original candidate. Supply both `candidateRunId` (the completed Release run) and `candidateArtifactId` (its immutable `release-candidate-<run-id>` artifact ID). Leave `dryRun` enabled to verify the resume without publishing. Re-running the original run does not supply these new inputs and reuses its artifact name, so the workflow refuses any attempt after the first before its first gate; use a new dispatch for an archive resume. Empty archive inputs keep the normal new-candidate build, pack, and smoke path.

The original run may have failed during publication. Its candidate artifact was uploaded only after the source gates and installed-consumer smoke completed. The resume runs the current source gates again, then restores the original artifact instead of rebuilding or replacing its smoke receipt. The selected run must belong to this repository's Release workflow; fork/PR runs, expired or differently named artifacts, mismatched IDs, and missing integrity are refused.

The downloader selects the immutable artifact ID, caps the download at 512 MiB before writing excess bytes, verifies its SHA-256 archive digest, and extracts only unique flat regular files into a fresh temporary directory. Extraction is bounded by the expected source package count plus five fixed evidence files and 1 GiB of expanded bytes. It then verifies the requested tag's commit, the complete dependency-ordered package roster and versions, lockfile hash, original successful smoke receipt, every tarball's SHA-512 integrity, and any versions already on the registry. Only a fully verified candidate becomes the publish directory. Publication independently runs its preflight again and skips existing versions only when their integrity is identical.

The workflow-run source SHA can differ from the candidate's SHA when a workflow dispatch checks out a separate `releaseTag`. The restoration receipt records both. The candidate manifest and checked-out git tag establish the candidate's source identity; run/artifact metadata establish which workflow produced its archive.

`restore-evidence.json` records the original run/artifact IDs, archive digest, workflow source, candidate source, and packages still missing from the registry. The resumed workflow also archives the verified directory under its own run ID. Each retry can therefore use an immutable archive without repacking.

The workflow prints each package version, tarball and planned consumer tags in promotion order. Publication uploads missing tarballs under `staging`. It verifies every package’s integrity and `npm view <name>@<version> version` before promoting any consumer tag.

| Release    | `smithers-ci` | Other packages |
| ---------- | ------------- | -------------- |
| Prerelease | `next`        | `next`         |
| Stable     | `latest`      | `latest`       |

Use an exact version for previews until `npm view smithers-ci@next version` confirms the intended release. The publisher reserves `latest` for stable versions that pass the blocking release gates. Publication compares each planned tag independently and preserves any newer version by semver. It creates a missing tag and stops on an unreadable or invalid current version. The local release flow applies the same comparison. These tag writes follow the tested dependency-ordered roster, with `smthrs` last. Version reads retry with bounded backoff for registry propagation.

The Release workflow uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for both the `smithers-ci` upload and its tag writes. In [the package settings](https://www.npmjs.com/package/smithers-ci/access), choose GitHub Actions, repository `smithersai/smithers`, file `release.yml`, environment `npm-publish`. Enable both `npm publish` and `npm dist-tag`. A valid publish grant alone does not allow tag changes. The workflow installs npm 11.21.3 separately for these operations and excludes the repository token. The name check and a dry run cannot verify write access.

Other packages retain their current publication credentials and use the repository token for tags. Confirm each package's permissions before moving it to trusted tag writes. The manual `npm-dist-tag.yml` workflow has a separate OIDC identity (`npm-dist-tag.yml`, environment `npm-publish`) and needs its own trusted-publisher grant with `npm dist-tag` enabled (falling back to `NPM_TOKEN` for packages without one).

Publication rewrites `publish-receipt.json` after every package it publishes or promotes, and the run uploads that file as `release-publish-receipt-<run-id>` after the publish step, on failure as well. A train that stopped halfway therefore leaves a record of which names landed, next to the registry preflight the resume runs anyway. `promoted` lists a package only after npm serves the expected consumer tag. A tag read that stays stale stops the train before the next promotion. For previews the publisher also checks every default tag against its pre-upload value. If a default changed, reconcile the registry history before resuming. For a prerelease, verify that `next` moved and `latest` stayed unchanged with `npm view smithers-ci dist-tags --json`. A resume verifies all existing package bytes and versions again, skips identical tarballs, and repeats the idempotent tag writes, including after a partial promotion, unless a newer version now holds the tag. The registry remains the authority; the receipt records progress. `awaiting` lists names whose upload npm accepted and has not served yet; a name whose upload failed is never in it. npm serves a version minutes after it accepts the upload (82 to 498 s on the v1.0.0-rc.18 run), so publication reads each version once after its upload, uploads the next without waiting, then re-reads every awaiting name for up to 30 minutes after the last upload. Different bytes still stop it at once.

All publishing jobs in the Release workflow share the `npm-publication` concurrency group across release tags, with in-progress cancellation disabled. This keeps each consumer-tag read and write inside one publishing job. Gates, dry runs and source rehearsals use separate groups. GitHub retains only one pending job per group, so dispatch a release again if a later dispatch cancels it while pending.

A missing or expired archive is a failed resume, not permission to rebuild different bytes under an already published version. For a changed candidate, use a new version and repeat the complete release validation. Publication remains controlled by the workflow's existing `dryRun` input and npm-publish environment.

The local restore implementation uses Node, the GitHub CLI, and Python 3's standard ZIP library, available on the workflow's Ubuntu runner. All GitHub calls are read-only and request JSON metadata under API version `2026-03-10`; archive bytes are downloaded by artifact ID. The action token needs `actions: read`. The endpoint and metadata contract is documented by GitHub's [artifact API](https://docs.github.com/en/rest/actions/artifacts) and [workflow-run API](https://docs.github.com/en/rest/actions/workflow-runs).

## A package name that is new to npm

Trusted publishing cannot create a package name: npm configures it per existing package. The `NPM_TOKEN` token creates names in the scope it was granted and in no other, so an unscoped name, or a name in another scope, needs the npm account owner once. On the v1.0.0-rc.18 tag run (44620940500) the token created `@smthrs/fuzz`, `@smthrs/platform-cloudflare` and `@smthrs/views`. The unscoped `smithers-ci` answered 403 after 49 immutable uploads, leaving `smthrs` unpublished and no consumer tag moved.

Before its first upload, publication therefore reads whether npm knows the name of each package whose version the registry lacks (`npm view <name> name`; 404 means the name is new, and any other answer fails the run). A new name passes when npm already serves another package of the candidate in its scope (`@smthrs` today), or when the `allowNewNames` input lists it; the run prints each name it admits. Any other new name stops publication with an error that names every such name. The same check runs on the paths that publish nothing:

- A dry run of a new candidate: "Compute the publish plan" runs `publish-release.mjs --check-names` on the packed candidate and reads every name. The local rehearsal driver runs that step too.
- A restore of an archived candidate, dry run or not: it runs the publication preflight.
- The local release flow: candidate verification runs the publication preflight before the approval prompt. It has no `allowNewNames` input.

`allowNewNames` is a Release `workflow_dispatch` input, passed to the scripts as `RELEASE_ALLOW_NEW_NAMES`: exact package names of the candidate, comma separated. Set it only after the token can create those names, for example once its grant covers a new scope.

To publish a candidate with a new name the token cannot create, the npm account owner:

1. Downloads the candidate archive the resume will restore and publishes each new name once from its tarball, with npm 11:

   ```sh
   npm publish smithers-ci-1.0.0-rc.18.tgz --access public --tag staging --provenance=false
   ```

   The tarball must be the candidate's own bytes: the resume compares the registry's `dist.integrity` with the candidate's and refuses other bytes under that version. A tag run stops before its first upload and has already archived its candidate, so its `release-candidate-<run-id>` archive is the one to use; a dry run of the tag works the same way. A `sourceRef` rehearsal's candidate cannot be restored, so its report is notice only. npm 11 lets these flags override the tarball's `publishConfig` (`tag: next`, `provenance: true`); provenance needs the workflow's OIDC identity, which a hand publication lacks.
2. Gives the release credentials the name: adds the package to the `NPM_TOKEN` token's packages and configures its trusted publisher as for the existing packages. The resume moves the package's consumer tags with that token.
3. Resumes the candidate as the start of this page describes. Its preflight finds the hand-published version with identical integrity and skips it, publishes the versions still missing, then moves the consumer tags in roster order, `smthrs` last.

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

### Prereleases

A suffixed version such as `1.0.0-rc.1` is a prerelease. It publishes under the npm `next` dist-tag only. The publish job runs two parallel lanes.

| Lane        | Runs                                                                       | A failure                                   |
| ----------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| `candidate` | Version check, build, pack, installed-consumer smoke, archive, publication | Fails the run and stops publication         |
| `gates`     | Every gate, including the changelog check                                  | Shows red on the run; the run does not fail |

A rehearsal of a prerelease is green when the `candidate` lane, the native helpers and the installer jobs pass. Read the `gates` lane for what is red on that commit; its results are in `release-gate-results-<run-id>-gates`. Installer signing does not run for a suffixed version.

To move a tag manually for a package in the release roster, dispatch `.github/workflows/npm-dist-tag.yml`. It installs npm 11.21.3, attempts GitHub Actions OIDC trusted publishing (`id-token: write`) first, falls back to the `NPM_TOKEN` repository secret when needed, and requires an exact published version. Moving `latest` from a 0.x version requires `replaceZeroLatest=true`.

```sh
gh workflow run npm-dist-tag.yml -f package=@smthrs/flows -f version=1.0.0-rc.8 -f tag=latest
```

An unsuffixed version runs one `release` lane: every gate, then the candidate, then publication. Any red gate blocks it, and a stale changelog blocks it before the build.

New candidates must pass installed-consumer smoke on Node 26.15.1 with npm 11.16.0, using the tarballs they were packed as. The separate `release-smoke-evidence-<run-id>` artifact retains `node26.json`; its upload also runs on failure. The candidate's `smoke-evidence.json` is the Node 26.15.1 receipt. Archived-candidate restores preserve the original receipt.

`sourceRef` is refused for publication and for every archived-candidate restore, including a restored dry run. Those paths still require a real release tag pointing to the exact tested source. An untagged rehearsal does not authorize creating or pushing that tag. The local rehearsal script skips the checkout action, so it does not establish that GitHub checked out the selected SHA.
