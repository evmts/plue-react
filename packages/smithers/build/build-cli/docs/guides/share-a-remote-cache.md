---
title: "Share results through a remote cache"
description: "Declare a shared cache, choose a credential shape, publish from CI under a trust domain, and diagnose a remote that is not answering."
sidebar:
  order: 3
---

A remote cache turns one machine's work into every machine's cache hit. This
is how to wire one up and how to tell whether it is working.

## Declare the remote

The remote is the `remote` field of the workspace cache declaration:

```ts
import { Smithers as S } from "@smthrs/targets"

export const Workspace = S.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: S.Cache({
    directory: ".flows",
    remote: S.RemoteCache.make({
      endpoint: "https://cache.example.com",
      read: S.Secret("SMITHERS_CACHE_READ_TOKEN"),
      write: S.Secret("SMITHERS_CACHE_WRITE_TOKEN")
    })
  })
  // the rest of the declaration
})
```

The endpoint must be an absolute HTTPS URL with no userinfo, query, or
fragment. Anything else fails the declaration.

## Choose a credential shape

Pick the one that matches who is allowed to publish.

**One credential for both directions.** Everyone who can read can publish.

```ts
S.RemoteCache.make({ endpoint, token: S.Secret("SMITHERS_CACHE_TOKEN") })
```

Omitting `token` entirely defaults to that same name, so this is also what a
bare `S.RemoteCache.make({ endpoint })` means.

**Split read and write.** Developers get the read credential; CI gets both.
Use `read` plus `write`, as in the declaration above. `token` and `read` name
the same slot and are mutually exclusive.

**A committed public read token.** Reads use a literal committed to the
repository, and only writes need a credential from the environment:

```ts
S.RemoteCache.make({
  endpoint,
  publicReadToken: "smithers_cachero_0123456789abcdef0123456789abcdef01234567",
  write: S.Secret("SMITHERS_CACHE_WRITE_TOKEN")
})
```

The literal can only read that one repository's cache, which is the same
posture as a read-only access token in other build caches. It is exclusive
with `token` and `read`.

If no configured credential is available (unset, empty or whitespace-only), the
remote stays off for the whole run. No action-cache or output CAS request is
sent. The CLI prints `smthrs: remote cache off: no credentials` once per run
(each `watch` cycle is a run) and keeps results local, without a remote-failure
or publication-skipped warning. A committed public read token counts as a
credential, and a read credential alone keeps remote reads on.

## Point one machine somewhere else

`SMITHERS_CACHE_URL` overrides the declared endpoint for one process:

```bash
SMITHERS_CACHE_URL=https://cache.staging.example.com \
  pnpm exec smithers-build ci '//packages/...'
```

The override changes the endpoint only. Which credentials the workspace
declared is unchanged, so a split read and write pair survives it.

The process entry point reads `SMITHERS_CACHE_URL` and `SMITHERS_CACHE_TOKEN`
once and deletes both from the environment before any declaration evaluates,
so no workspace module can read them, and both are stripped from every spawned
tool's environment.

## Publish from an untrusted job under a namespace

A pull-request build should read the trusted cache and publish somewhere that
cannot poison it. `SMITHERS_CACHE_NAMESPACE` is that boundary:

```bash
SMITHERS_CACHE_NAMESPACE="pr-${PR_NUMBER}" \
  pnpm exec smithers-build ci '//packages/...'
```

Set, results publish under `<namespace>/<key>`. Unset means the trusted
domain, which is what a post-merge build has. Which domain a job belongs to is
a property of the job rather than of the workspace it builds, which is why it
is an environment variable rather than a declaration.

A job whose credential may not publish still reads everything. A refused
publication stops publication only; it never fails the run.

## Decide whether to publish from CI

Publishing pays when results are shareable. A result is shared only when an
enforced confined run produced it. Even when a workspace sets its default
sandbox to `S.Sandbox.None()`, evidence-cached targets (`Vitest`,
`VitestBench`, `NodeTest`, `NodeBench`, `Typecheck`, `EsLint`, `Dprint`,
`DtsBuild`, and `TsBuild`) attempt a confined run first on Linux hosts with `bwrap`, and publish
to the remote cache when that confined run succeeds. Targets that run unconfined
(such as `sandbox: "none"`, `Bundler.Rspack`, `S.Repo.Target`, or an evidence
target whose confined attempt fell back to an unconfined run) stay in the local
cache; when the remote is on, the runner warns once that publication was
skipped.

To publish from a trusted trunk job, declare `publishesToCache` on the job and
pair it with the write credential and environment described above.

## Tell whether it is working

The transport reads through HTTP `/ac` and `/cas`. A local hit with complete
output blobs avoids the network, a remote hit hydrates the local entry and
missing output blobs. A publishable
put uploads blobs before publishing its result entry. Files from 16 MiB up to 4 GiB
use deterministic chunks and a small content-addressed index. Downloads verify
every artifact and whole-file digest before output restoration. A missing or
corrupt chunk is a miss; no partial output file is published. Existing local
whole-file entries remain readable. One entry may reference at most 1000
artifacts, represent at most 16 GiB of unique files, and have a remote body
under 1 MiB. Complete legacy local results remain usable above remote limits.

| Symptom                                        | What it means                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `remote cache off: no credentials`             | No configured credential is available; the run sends no remote requests.     |
| One warning, then no further remote activity   | A remote failure disabled the remote for the rest of the process.            |
| A `409` warning                                | Two jobs published the same key. The first result stands.                    |
| Everything runs on a machine you expect to hit | The key moved. Compare `--plan` key previews between the two machines.       |
| A `publication skipped` warning                | A result ran unconfined (`sandbox: "none"`, a bundler or repository target). |

To compare keys across machines, run the same pattern with `--plan` on both
and diff the key previews, or set `SMTHRS_DEBUG_KEYS=<file>` to append every
node's full key material to a file. Check `ambient` for differences in Node
version, platform, architecture, lockfile digest or build implementation
fingerprint.

## Check whether a slow cache recovered

Set `SMITHERS_CACHE_TELEMETRY=json` to get a summary when the cache closes.
Check `counts.adaptiveSkips` for restores that exceeded the predicted cost
cutoff and `counts.budgetExceeded` for restores that ran out of time. By
default the cutoff is 95% of the estimated local execution time.
`activeRemoteWallTimeMs` counts overlapping requests once.

By default, after eight consecutive skips Smithers allows one retry within
the remaining time budget. When the caller supplies a target, label and
execution estimate, skips for that action count across changing keys even
before the first local timing sample. Without a complete action identity,
each key keeps its own count. Reuse still requires a matching cache entry.

## Related

- [Caching](../concepts/caching.md): what a key covers, and what the
  content-addressed store guarantees.
- [Target execution](../concepts/execution.md): why an unconfined result stays
  local.

Artifact transfers have a 60-second deadline, including their bounded response
body, verification, and local blob publication. Metadata retains 3-second reads
and 8-second writes. Bulk `findMissing` probes contain at most 128 digests.
Their deadline is the metadata write budget plus 25 milliseconds per digest
(11.2 seconds for a full batch by default), capped by the artifact read budget.
This covers the request and bounded response body; a timeout identifies
`findMissing` in the warning. A programmatic `timeouts.get` override caps bulk
probes; `timeouts.put` supplies their base budget.
An output-limit refusal warns once and skips that entry while other remote
operations remain available. During an outage, local metadata still reaches the
runner so it can accept outputs that already measure correctly on disk.
Go module-cache `directory-archive` blobs use the same verified transport.
