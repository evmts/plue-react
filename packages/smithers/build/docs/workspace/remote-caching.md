---
title: "Remote caching"
description: "The two caches that carry the word remote, what each stores, and the /ac and /cas services behind them."
---

Two independent caches carry the word "remote". They store different things,
speak different protocols, and are wired in different places. Read this page
before choosing one.

|                 | CLI result cache                                                        | Engine step cache and artifact CAS                                             |
| --------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Stores          | Success values and declared output files                                | Keyed step results, plus the files a declared `TreeArtifact` boundary produced |
| Keyed by        | The planner content key                                                 | The engine step key                                                            |
| Local tier      | JSON under `<cacheDirectory>/cache`, blobs under `<cacheDirectory>/cas` | The Smithers local step cache and artifact store                               |
| Remote tier     | HTTP `/ac` and `/cas`, read-through                                     | HTTP `/ac` and `/cas`                                                          |
| Wired by        | The CLI's cache module, when one is configured                          | Not composed by the smithers-build CLI today                                   |
| Configured with | `Workspace.cache.remote`; `SMITHERS_CACHE_URL` overrides                | `RemoteCacheStore` and `RemoteArtifacts` layer options                         |

If no configured credential is available (unset, empty or whitespace-only),
the CLI keeps both the action cache and output CAS local. It sends no remote
requests and prints `smthrs: remote cache off: no credentials` once per run
(each `watch` cycle is a run), with no remote-failure or unconfined-publication
warning. A committed public read token counts as a credential, and a read
credential alone keeps remote reads on. A server that accepts unauthenticated
requests still needs a non-blank token.

## The CLI result cache remote tier

Smithers checks file groups against the local cache only. The planner already
hashed their members, so a remote lookup would save no build or test work.
A change to a member still invalidates the group and its dependents.
Build and test results remain eligible for remote reuse.

Callers of `@smthrs/build-cli/Cache` can request local metadata for one
lookup with `cache.get(key, { localOnly: true })`. A local miss returns
`null` without contacting the server. This option fetches no remote
blobs and leaves later lookups and publication settings unchanged.

Declare the HTTPS endpoint in `WORKSPACE.ts` and pass it to `Workspace.cache`.
A standalone `remoteCache` export in `PACKAGE.ts` is not consumed by the CLI.
The runtime, package manager, and installed modules below are the workspace's
existing declarations:

```ts
// WORKSPACE.ts
import { Smithers } from "@smthrs/targets"

const remote = Smithers.RemoteCache.make({
  endpoint: "https://build.smithers.sh"
})

export const Workspace = Smithers.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: Smithers.Cache({ directory: ".flows", remote }),
  runtime,
  packageManager,
  nodeModules
})
```

`token` is a `Secret` declaration and defaults to `Secret("SMITHERS_CACHE_TOKEN")`.
It may name another environment variable, but the bearer-token value must only
arrive through that variable; never put it in a declaration file.

### Read and write credentials

One token that both reads and publishes is the shape a cache-poisoning path
needs: any job holding it can replace an entry every later job trusts. A
declaration may therefore split the credential in two, and the server enforces
the split rather than trusting the client to respect it.

```ts
// WORKSPACE.ts
import { Smithers } from "@smthrs/targets"

const remote = Smithers.RemoteCache.make({
  endpoint: "https://build.smithers.sh",
  read: Smithers.Secret("SMITHERS_CACHE_READ_TOKEN"),
  write: Smithers.Secret("SMITHERS_CACHE_WRITE_TOKEN")
})

export const Workspace = Smithers.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: Smithers.Cache({ directory: ".flows", remote }),
  runtime,
  packageManager,
  nodeModules
})
```

`read` names the same slot as `token`, so a declaration passes one or the
other, never both. `write` is optional: omitting it means the read credential
publishes too, which is the single-token model above.

Give the read credential to every job that only consumes the cache, which is
most of them, and the write credential only to the jobs that are trusted to
publish. A request presenting the read credential is refused with `403` for
every `PUT` and `DELETE`, on `/ac` and `/cas` alike, before the request body is
read. `GET`, `HEAD`, and `POST /cas/findMissing` are open to both credentials.

`infra/CACHE-TRUST.md` records the trust model the split exists to enforce, and
what still has to land before a pull-request job on a fork can be given cache
access at all. Every tool the CLI
spawns gets an environment with `SMITHERS_CACHE_URL` and the declared token
variable removed, so a target's own commands never see the credential. The
`smithers-build` process itself clears the two default names from its own environment
before it loads any `PACKAGE.ts` file. It does not delete any other variable from
the environment it was given, because the programmatic API runs inside a
caller's process and must not corrupt it.

```sh
export SMITHERS_CACHE_TOKEN='<token>'
smithers-build ci //...
```

A process can read what every other process of its user was started with, so
a target's commands could read the token from `smthrs` itself or from the
shell that started it. When `smthrs` is started with `SMITHERS_CACHE_TOKEN`
for a command that runs targets (`ci`, `build`, `test`, `lint`, `docs`,
`review` or `run`) on Linux with bubblewrap, it starts itself again in a
process table of its own. What it runs there sees no other process, `sudo`
gains no privilege, and no process in sight was started with the token. On
macOS and Windows, as `root`, where bubblewrap is missing or cannot start, and
for a token under another name, a target's commands can read the token from
the process that runs them. A target that can talk to a container daemon can
have the daemon read any process, whatever `smthrs` does.

`SMITHERS_CACHE_URL` is an optional process override and has precedence over
the declared endpoint. It requires HTTPS except for `http://localhost`,
`http://127.0.0.1`, and `http://[::1]`, which are admitted for a cache running
on the same host.

Behavior:

- A local hit with complete output blobs never touches the remote. Missing local blobs are fetched from `/cas` and SHA-256 verified before the runner restores declared outputs.
- A local miss queries the remote. A remote hit hydrates the local file, so the
  next read stays on disk.
- A put writes the local result first. A publishable, confined target probes `/cas/findMissing`, uploads missing blobs, then publishes `/ac`. A failed blob upload suppresses that entry; local data remains usable.
- Any remote failure prints one warning line to standard error and degrades the
  store to local-only for the rest of the process. A run never fails because the
  remote cache failed.
- A `429` means the remote is busy or the credential spent its budget. An
  artifact download, artifact upload, or `findMissing` probe is retried up to
  six times with jittered exponential backoff from 100 milliseconds, within 8
  seconds of waiting; a `Retry-After` longer than the time left stops at once.
  After that the client warns once, treats that GET as a miss or drops that one
  publication, and keeps the remote enabled.
- A `findMissing` probe that outlives its deadline is a busy remote, not a
  broken one. It is tried three times; then that one publication is skipped
  with one warning and the remote stays enabled. Three publications in a row
  that lose their probe this way, with no answered probe between them, disable
  the remote like any other failure.
- A `PUT` returning `201` inserted the entry, `200` found an identical entry,
  and `409` found a different result under the same key. A `409` warns without
  failing the run or disabling subsequent remote reads.

### Measuring restore cost

Use `SMITHERS_CACHE_TELEMETRY=json` for a cache summary on close. Compare the
same target on a new checkout, a second run with local state intact and a new
checkout backed by the populated remote. Keep inputs and tool versions fixed.
Record time for the command as well as cache activity. A fast cache lookup
can still lead to a slow build if it has to restore a large directory.

The summary separates metadata requests, transfers, local verification and
writes, publication and estimated execution cost. Concurrent requests overlap.
Use active remote wall time for the interval spent accessing the remote.
Summed durations help locate expensive stages and can exceed elapsed time.
Check bytes and request counts alongside hits. A hit on a persistent machine
may need only the action record. For a declared result whose files are already
present, the runner checks their contents before downloading replacements.

When `phases.verificationAndWriteMs` dominates a restore, inspect the completed
operations within that total. `blobDigestMs` measures content verification.
`blobOpenMs`, `blobWriteMs`, `blobSyncMs` and `blobCloseMs` measure temporary
file creation, writing, flushing and closing. `blobPublishMs` covers the atomic
rename, including verification of a competing writer when needed. Each value
sums elapsed time across downloads, including filesystem queueing. Compare
them with `phases.downloadMs` to separate disk delays from network waits.

The cache uses observed execution times to bound remote waits. An abandoned
restore or a prediction that running locally would finish sooner is a miss.
The target still needs a successful execution or verified result. A later
probe can detect that the remote has recovered. Programmatic callers can
set `adaptiveRestore.mode` to `"observe"` to compare estimates with real
transfers before using them to skip work.

### Sharing a cold miss

Give the processes working on one trusted build the same fresh
`SMITHERS_COBUILD_CONTEXT`. For example, a controller can generate an ID once
with `node -p 'crypto.randomUUID()'` and pass it to its children. Leave it
unset to disable coordination. Change it for every retry. Never put a secret
in this value.

Processes sharing a local cache can coordinate offline. Separate checkouts
can coordinate through a shared cache with write access and cobuild support.
Readers still check local state first. The context and the full action key
identify a claim. Changing the runtime or declared inputs changes the key.
Keep side effects and work with unknown inputs out of the shared path.

After a miss one worker builds. Peers can take other ready targets, then
check for a verified result. The owner renews a 30-second lease every 10
seconds. An expired owner cannot publish a participating result after another
worker takes over. Failures belong to this attempt and never become reusable
successes. Timeouts and an unavailable coordinator can lead to independent
execution, so a claim cannot guarantee exactly one execution.

Read the `smthrs: cobuild` summary alongside the cache summary. An `owned`
target acquired a lease. A `waited-hit` reused a result after contention,
while a warm cache hit needed no lease. A `shared-fail` came from another
worker in this attempt. A `fail-open` ran independently. A `lease-lost`
means a worker could no longer prove ownership. None of these counts alone
measures CPU time saved.

For a first trial, start two workers on the same cold target. Compare target
executions, waiting time and the time until both finish against a run without
coordination. Count work started before the first publication separately from
ordinary warm hits. Check that both workers return the same result and files.
Repeat after stopping the first worker and with a new attempt after failure.

### Output files and chunking

A fresh machine can restore declared output files and directories from the same
remote endpoint. The runner still binds manifests to exactly the target's
declared outputs, verifies every whole-file digest, and stages output files
before publication. A missing or corrupt artifact is a cache miss.

Files up to 16 MiB are single artifacts. Larger files, up to 4 GiB, use fixed 16 MiB chunks
and a small content-addressed `smithers-build/chunks-v1` index containing
the ordered chunk digests and sizes. The file manifest keeps its whole-file
digest and adds `index`. Chunking is deterministic; the remote result uses a
canonical timestamp so equivalent publishers receive `200`. The envelope
keeps the actual publication time outside its compared result. Readers restore
that publication time in the local result's `storedAt` field.

The alternative, embedding chunk lists in each file manifest, would grow the
`/ac` document with each large file and repeated file reference. Index blobs
keep that document compact while remaining individually bounded and verified.
All indexes and chunks are listed as direct declared-output artifact references,
so the self-hosted service's retention accounting sees every referenced blob.
One entry is limited to 1 MiB, 1000 unique artifact references, and 16 GiB
across unique whole files; entries that exceed a bound stay local. A reader
checks aggregate index sizes before assembling large files. Complete legacy
local results remain usable above the remote limits.

A cache handle runs its CAS exchanges concurrently across targets, through one
shared admission bound. The client can reuse a recent concurrency estimate
and backs off on throttling. A restore fetches an entry's missing files, indexes, and chunks
through that bound; targets that share bytes fetch each digest once. Local
verification, chunking, and assembly share a second fixed bound of eight units.
Both bounds admit restores in the order they were requested, so the first
target to ask for its outputs finishes first rather than every target sharing
the bound until all finish together.
Each unit holds at most one 16 MiB artifact in memory, so a handle holds a
bounded amount however many targets restore at once.
Once a direct download passes its digest check, up to eight small files can
finish writing while the next downloads begin. Each must fit in a backing
buffer of at most 64 KiB (512 KiB total). When a slot opens, the oldest
verified small write still holding its permits can release them immediately,
even if its own disk sync is still in progress. Larger buffers, indexes and chunks
keep their permits. The restore still waits for file sync and atomic
publication before reporting a hit.
Files are streamed while hashing and split into bounded buffers; downloads are
bounded to one artifact before verification and atomic CAS publication. Every
chunk is verified again when a large file is assembled, and the whole file is
verified before it enters the CAS. The first missing artifact of a restore stops
fetches that have not started, and the entry is a miss. Request
deadlines cover the response body and are real races. No large file is buffered
whole. Previously written whole-file manifests remain locally restorable.

Artifact transfers have a 60-second deadline, including their bounded response
body, verification, and local blob publication. Metadata retains 3-second reads
and 8-second writes. Bulk `findMissing` probes contain at most 128 digests.
Their deadline is the metadata write budget plus 25 milliseconds per digest
(11.2 seconds for a full batch by default), capped by the artifact read budget.
This covers the request and bounded response body; a probe that still times
out after its retries skips that publication and names `findMissing` in the
warning. A programmatic `timeouts.get` override caps bulk
probes; `timeouts.put` supplies their base budget.
An output-limit refusal warns once and skips that entry while other remote
operations remain available. During an outage, local metadata still reaches the
runner so it can accept outputs that already measure correctly on disk.
Go module-cache `directory-archive` blobs use the same verified transport.

The client sends the richer action-cache envelope used by the self-hosted
service and accepts either that envelope or the CLI `CachedResult` JSON returned
by older compatible services. Authentication is `Authorization: Bearer`; the
token is never part of the body, a cache key, or a stored entry.

For generated CI, `cacheUrlSecret` optionally emits `SMITHERS_CACHE_URL`, so it
has the same endpoint precedence as local use. `cacheTokenSecret` emits the
bearer token under `cacheTokenEnv`, which defaults to `SMITHERS_CACHE_TOKEN`.

## The Smithers Cloud-hosted cache

> **Coming soon.** Smithers Cloud has not been released yet; the discovery, the committed read token, and the endpoint below describe the interface ahead of general availability.

At `https://smithers.sh`, Smithers Cloud serves this same protocol per repository at
`/api/repos/<owner>/<name>/build-cache`. Two things
differ from the two services below. A checkout of a Smithers Cloud repository needs no
declaration at all: with no `RemoteCache` and no `SMITHERS_CACHE_URL`, the CLI
discovers the repository from the git remote and reads anonymously. And the
read credential can be committed: `Smithers.RemoteCache.smithersCloud({ repo,
publicReadToken })` carries a per-repository public read token that can only
read that one cache, so every clone and every pull-request job reads without a
secret while publishing still needs `SMITHERS_CACHE_TOKEN`. See
[The Smithers Cloud-hosted cache](smithers-cloud-cache.md).

## The engine step cache services

The Smithers engine has its own two-store split: `RemoteCacheStore` for keyed step
entries and `RemoteArtifacts` for content-addressed blobs. Both speak one HTTP
protocol.

| Request                  | Behavior                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ac/{keyDigest}`    | Returns the stored entry JSON, or `404`.                                                                                         |
| `PUT /ac/{keyDigest}`    | First writer wins: `201` new, `200` identical, `409` different.                                                                  |
| `DELETE /ac/{keyDigest}` | Deletes an entry. Supplying `recordedRunId` and `recordedEventSeq` together makes it a fenced delete.                            |
| `GET /cas/{digest}`      | Streams the blob as `application/octet-stream`, or `404`.                                                                        |
| `PUT /cas/{digest}`      | Hashes the complete upload before publication; a digest mismatch returns `400`. A `Content-Range` request is refused with `400`. |
| `HEAD /cas/{digest}`     | Existence probe.                                                                                                                 |
| `POST /cas/findMissing`  | Takes `{"digests":[...]}` and returns the missing ones in request order.                                                         |

Publication order is blobs before metadata: probe with `findMissing`, upload what
is missing, write the local row, then publish the entry. A shared entry must
never be observable while a blob it references is missing.

Both backends enforce the same request bounds before they allocate anything, and
both refuse the same way:

| Bound                                          | Refusal |
| ---------------------------------------------- | ------- |
| `PUT /ac` body, 1 MiB                          | `413`   |
| `PUT /cas` body, the configured artifact bound | `413`   |
| `POST /cas/findMissing` body, 256 KiB          | `413`   |
| `POST /cas/findMissing` digests, 1000          | `413`   |
| `Content-Length` that is not a decimal count   | `400`   |
| Body that is not UTF-8 JSON                    | `400`   |
| Wrong content type                             | `415`   |
| Malformed percent-encoding in the path         | `400`   |

`PUT /ac` requires `application/json` or a `+json` media type, and `PUT /cas`
requires `application/octet-stream`. The bound is enforced against the stream, so
a chunked upload that declares no length is refused at the same point as one that
declares a false length. A storage failure is always `503`, never a `404`: the
client retries a refusal and must never read one as a miss.

Neither backend implements the resumable `Content-Range`/`308` upload sequence
`RemoteArtifacts.Options.chunkBytes` can speak. Both answer a ranged
`PUT /cas` with `400` before reading the body, the answer RFC 9110 gives a
resource that does not support partial `PUT`, and the client reads that as its
cue to send the blob in one request. One artifact body is therefore bounded by
the configured artifact cap, at most 16 MiB on either tier, so a larger
artifact requires a client representation such as the CLI's chunk index; the
engine artifact client still sends whole artifacts in either mode.

An action-cache document is stored and returned verbatim. Two shapes are
accepted: the `CacheEntry` envelope `RemoteCacheStore` publishes, and the CLI's
bare `CachedResult` JSON. A document is an envelope only when both `keyDigest`
and `result` are present, and the key must match the route. Conflict is decided
on that envelope's `result` and on the whole document otherwise, compared with
object members in sorted order, so a re-publication that only reordered its
members is `200` rather than `409`.

The endpoint and its bearer token arrive as layer construction options. They are
capabilities, so they never enter a step key or the journal.

## The current engine boundary

The CLI composes its own target-result and output-blob cache over `/ac` and
`/cas`. It does not compose the engine step-cache and artifact layers. The executor builds its runtime from
the install layer, `ExecLive`, the catalog action layers, and an in-memory flow
engine. Using remote engine artifacts still means composing
`RemoteCacheStore` and `RemoteArtifacts` into a flows runtime yourself.

### Self-hosted stack

`terraform/` runs the service on one machine with no cloud account. The module
starts Postgres and a Bun HTTP service on a private Docker network, publishing
only the service port on loopback. Run Terraform on the Docker daemon's machine:
the module bind-mounts its local `migrations/` directory into Postgres for
initialization.

```sh
cd terraform/examples/docker
terraform init
terraform apply \
  -var 'postgres_password=<password>' \
  -var 'read_auth_token=<read token>' \
  -var 'write_auth_token=<write token>' \
  -var 'postgres_image=postgres@sha256:<digest>' \
  -var 'bun_image=oven/bun@sha256:<digest>'
```

The module publishes a loopback HTTP endpoint. A local CLI may point
`SMITHERS_CACHE_URL` at it directly; put TLS in front of it before using it in a
checked-in `RemoteCache` declaration, because declarations require HTTPS.
Engine layers may also use the module output directly on the trusted local
host.

Terraform deployments require a `read_auth_token` and a different
`write_auth_token`, each 16-4096 printable ASCII characters, and immutable
`name@sha256:digest` references for both container images. The service
classifies every request against the two: a request presenting the read
credential is refused with `403` for every `PUT` and `DELETE`, before its body
is read, which is the same model the hosted Worker enforces. `postgres_password`
must be at least 12 characters; ports and `max_body_bytes` must be integers,
and one artifact is capped at 16 MiB. The service still supports empty tokens
when run directly for development, but then it binds itself to `127.0.0.1`; the
Terraform module never enables that mode, and it refuses the old single
`SMITHERS_CACHE_TOKEN` rather than accepting it as both credentials. Startup validates the same values, checks the database schema version
before binding, and refuses a bad configuration rather than turning it into a
request-time `503`. `/healthz` is unauthenticated so the container runtime can
probe it, but it performs a database/schema readiness check and reveals no
cache state.

The service admits at most 64 cache requests at once and, within that bound,
at most four action publications, eight `findMissing` requests, and two large
artifact uploads or downloads. Excess work receives `429` with
`Retry-After: 1`; refused request bodies are cancelled without waiting for a
hostile cancellation promise. The Terraform container is limited to 256 MiB with no swap,
runs as the image's unprivileged user on a read-only root filesystem, drops all
Linux capabilities, and enables `no-new-privileges`. Postgres is limited to
512 MiB with no swap, and the service's SQL pool uses at most eight connections.

Requests cancel on client disconnect or a route deadline: five seconds for
readiness, 60 seconds for artifact uploads and downloads, and 15 seconds for
other routes. Dependency timeouts answer `503`. Response streams retain their
admission permits until completion, cancellation, or the route deadline.
Storage receives the request's abort signal; cancelled SQL statements and
publication rollback settle before their permits are released. Each SQL
connection enforces a ten-second statement timeout, a two-second lock timeout,
a ten-second idle-transaction timeout, and a five-second connection timeout.
Readiness probes share one bounded check and cache successful checks for one
second. Startup readiness and each shutdown wait are bounded to five seconds;
a stalled listener is force-stopped and database connections are force-closed.

Terraform marks credentials and the database URL sensitive, which suppresses
ordinary CLI display but does not encrypt Terraform state or Docker container
inspection output. Keep state in an encrypted, access-controlled backend and
restrict access to the Docker daemon. For a managed production deployment,
inject credentials through the platform's secret manager instead of treating
this local Docker module as a secret-distribution system.

The Postgres schema lives in `terraform/modules/cache/migrations/0001_initial.sql`:
`smithers_build_cache_entry` for step entries, `smithers_build_artifact` for blobs,
`smithers_build_cache_entry_artifact` for references, and two explicit release functions
for eviction. Nothing deletes on its own. An entry row keeps the published
document in `body`, its conflict discriminator in `result_canonical`, and journal
provenance in `recorded_run_id` and `recorded_event_seq`, which are null together
for a client that publishes none and are what a fenced `DELETE` compares.

There is no in-place migration runner. Postgres applies that file once, when it
initializes an empty data directory, so a change to it reaches an existing
deployment only by recreating the `<name_prefix>-cache-pgdata` volume. That
discards the cache, which is reconstructible by definition. The service checks
`smithers_build_cache_schema` before listening, so an old volume fails closed rather
than running new code against an old layout.

The service is `terraform/modules/cache/service`: `protocol.js` is the protocol,
`storage.js` is its Postgres translation, `config.js` is the environment
contract, and `server.js` is startup and nothing else. Its tests run without a
database or a listener:

```sh
cd terraform/modules/cache/service
bun test
```

Publishing an entry is one transaction at Postgres' default `READ COMMITTED`
isolation. It takes a transaction-scoped advisory lock folded from the key,
which serializes every publisher of that key, and it holds the row it
classified with `FOR NO KEY UPDATE` until it commits. That is what makes the
`201`, `200`, and `409` a claim about a row that still exists when the client
reads the answer, and what keeps one publication's artifact references off
another's result. The two release functions select their candidates
`FOR UPDATE SKIP LOCKED`, so eviction never blocks behind a publication and
never reports a count it did not take. `storage.js` states the assumptions in
full.

`postgres_test.js` runs the same storage against a real Postgres, which is the
only thing that checks the locking statements and the schema rather than a
fake of them. It skips itself unless `SMITHERS_CACHE_TEST_DATABASE_URL` names
a database. The `cacheServicePostgres` target supplies one: a `postgres`
container pinned by digest, declared as a service, published on loopback port
55434, with the URL in the target's environment. The suite therefore runs under
`smithers-build test` and in the CI lane that invokes the package graph, and a
statement Postgres rejects fails the build rather than a deployed cache.

```sh
smithers-build test //packages/smithers/build:cacheServicePostgres
```

To run it by hand instead, set `SMITHERS_CACHE_TEST_DATABASE_URL` to a
throwaway database: setup drops and recreates every `smithers_build_` object
the migration defines.

```sh
docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=smithers_build_cache_test --name smithers-build-cache-test \
  'postgres@sha256:<digest>'
SMITHERS_CACHE_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/smithers_build_cache_test \
  bun test
```

```sh
terraform destroy
```

removes the containers and the named cache volume.

### Hosted stack

`infra/` deploys the same protocol to Cloudflare with Alchemy: a Worker storing
action-cache JSON in D1 and blobs in R2, served at `https://build.smithers.sh`.
It is the `@smthrs/build-infra` workspace package, so the ordinary workspace
install covers it and it has no lockfile of its own. Cloudflare authentication
and the credential rollout order are in `infra/README.md`.
The deployment wrapper releases its remote state lock if pulling or reading the
local baseline fails. Resolve the read failure and retry; remove a lock by hand
only after confirming that its named deployment process is gone.

```sh
pnpm install --frozen-lockfile --offline
cd infra
export SMITHERS_CACHE_READ_TOKEN="$(openssl rand -hex 32)"
export SMITHERS_CACHE_WRITE_TOKEN="$(openssl rand -hex 32)"
CI=1 pnpm exec alchemy plan alchemy.run.ts --stage prod
CI=1 pnpm run deploy -- --yes
```

`alchemy.run.ts` reads those two names, not `SMITHERS_CACHE_TOKEN`: the Worker
hashes both and classifies every request against them.

`GET` and `HEAD /healthz` are public readiness probes over D1 and R2 and reveal
no cache state. Every `/ac` and `/cas` route requires a bearer token, and the
publishing methods require the write one. A client
switches between the hosted and self-hosted services by changing the endpoint
and token; cache keys and payloads do not change. Hosted migrations live in
`infra/worker/migrations/`; the second migration bounds legacy and future D1
rows before the Worker serves them.

## The current engine boundary

The CLI result cache publishes to the shared tier only what an enforced
confinement produced. `CacheStore.put` takes `shared: false` and both
surfaces pass it whenever the run was not confined: the target opted out with
`sandbox: "none"`, the workspace declared `S.Sandbox.None()`, or the
`PACKAGE.ts` workspace never declared a policy. Such a result is evidence for
the machine that produced it and stays in `<cacheDirectory>/cache`. A
confined run (see [Hermeticity](../concepts/actions-and-boundaries.md#hermeticity))
publishes as before.

Fetch declares `.flows/store/<manager>` as a `TreeArtifact`. The shipped
filesystem boundary can execute that action, capture the declared tree, and
replay it locally. The install actions still run outside the tool sandbox, so
that evidence stays run-local and no fetch result is admitted to the engine's
shared tier. The action is designed to be admissible, and becomes admissible
when the install flow runs under the same confinement the exec action does.

## Next

- [Caching](caching.md)
- [Actions and boundaries](../concepts/actions-and-boundaries.md)
- [GithubCiGen](../reference/targets/github-ci-gen.md)
