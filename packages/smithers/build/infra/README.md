# Hosted remote cache

This directory deploys the hosted smithers build remote cache to Cloudflare with
[Alchemy](https://alchemy.run). Production serves
`https://build.smithers.sh`. The Worker stores action-cache JSON in D1 and
content-addressed blobs in R2.

The hosted service and the self-hosted service under [`../terraform/`](../terraform/)
serve the same HTTP routes, and cache keys and payloads do not change between
them. Both carry the read and write credential split and both refuse two equal
credentials. They are two implementations, not one: the self-hosted
`protocol.js` is written by hand, imports nothing from this Worker, and is not
generated from it. Its exported bounds are held equal to the Worker's by
`../test/CacheProtocolParity.test.ts`, and the black-box corpus in
`../terraform/modules/cache/service/test/conformance_test.js` runs the same
requests through both handlers. The tiers differ by contract on journal
provenance, which the self-hosted tier stores and this Worker refuses (see
"Hosted arbitration contract"). Treat this file as the contract for the
hosted service alone.

The same stack deploys the hosted sandbox service, a second Worker that lends
Cloudflare containers to other hosts over HTTP, on every stage not deployed
with `--cache-only`; see "Sandbox service".

The service has two credentials: one that may read and one that may publish.
[`CACHE-TRUST.md`](./CACHE-TRUST.md) states the trust model, which secret
belongs in which CI job, and the order to roll the two out in.

## Before you begin

This directory is the `@smthrs/build-infra` workspace package at
`packages/smithers/build/infra`. Use Node.js 26.15.1 or later with pnpm 11.25.0, and
install from the repository root:

```sh
pnpm install --frozen-lockfile --offline
```

Provide these credentials in the deploying shell:

- `SMITHERS_CACHE_READ_TOKEN` and `SMITHERS_CACHE_WRITE_TOKEN`: The two bearer
  tokens used to derive the Worker's Cloudflare `secret_text` verifiers. Use at
  least 32 random bytes each. The deployment enforces that floor: it refuses a
  value shorter than 32 or longer than 4096 printable ASCII bytes, one with a
  space, or one drawn from a single character class (only digits, only
  lowercase, only uppercase, or only punctuation). The Worker receives only
  their SHA-256 digests, which are unsalted and live in the stage's Alchemy
  state (its local `.alchemy/` working copy and its R2 object) and in the
  Worker's secret binding, so a guessable value is recoverable offline from
  any copy; do not put a bearer value in an `.env` file or source control. Both are required and they must differ. The deployment reads the pair before it
  applies any resource and fails when either is missing or the two are equal,
  because one value under two names lets every reader publish. To roll the
  split out without breaking a client that still sends one credential, set
  the write token to the current shared value and mint a new read token;
  [`CACHE-TRUST.md`](./CACHE-TRUST.md) gives the full order, including when
  to rotate the write token.
- `SMITHERS_SANDBOX_TOKEN`: The sandbox service's bearer token, held to the
  same length and character-class rule. Production and every stage deployed
  without `--cache-only` need it, and the deployment fails before it applies
  any resource when it is missing or weak. A cache-only stage, which
  `pnpm run deploy:dev` deploys, does not read it. See "The sandbox token".
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`: The deploy wrapper
  reaches the R2 state bucket with this token (see "Where the state lives"),
  so every deployment, plan, and destroy needs both, and Alchemy uses the same
  token for the resources.

Generate the bearer tokens in the current shell without writing them to disk:

```sh
export SMITHERS_CACHE_READ_TOKEN="$(openssl rand -hex 32)"
export SMITHERS_CACHE_WRITE_TOKEN="$(openssl rand -hex 32)"
```

Production already runs with one pair. The repository secret
`SMITHERS_CACHE_READ_TOKEN` and the `cache-publish` environment secret
`SMITHERS_CACHE_WRITE_TOKEN` hold it. GitHub never returns their values, so
keep the pair in your own secret store. A redeploy either exports that same
pair or rotates both: mint a new pair, deploy, then run
`gh secret set SMITHERS_CACHE_READ_TOKEN` and
`gh secret set SMITHERS_CACHE_WRITE_TOKEN --env cache-publish`. A deploy with a new pair
and no secret update leaves CI with credentials the Worker refuses.

The API token needs permission to manage Workers, D1, and R2. Production also
attaches the custom domain `build.smithers.sh`, so a production deployment
needs the `smithers.sh` zone in the account and permission to manage Worker
custom domains in it. A development stage answers on a `workers.dev` URL and
needs neither. A stage with the sandbox service also needs permission to
manage Containers and Durable Objects.

### Where the state lives

Alchemy knows which physical Worker, D1 database, and R2 bucket belong to a
stage only through its state. Lose the state and the next deploy creates a
second production beside the first. The durable copy of each stage's state is
therefore one object in R2,
`smithers-build-infra-state/alchemy/SmithersBuildRemoteCache/<stage>.json`,
and the stage's directory in the ignored
`.alchemy/state/SmithersBuildRemoteCache/<stage>/` is a working copy of it.
Each stage has its own object, its own lock, and its own working copy, so
deploying one stage never reads, locks, or publishes another stage's state.

`scripts/deploy.ts` owns the round trip. The state directory must be an
absolute path with no symbolic link in it or in any ancestor; the wrapper, the
snapshot read and write, and redaction each check this before they take
ownership, pull, or change anything, so a linked directory's target is never
touched. Before Alchemy starts the wrapper takes the stage's lock
object (the stage's key with `.lock` appended) with a conditional write, and
pulls the stage's snapshot over its working copy. After Alchemy exits it
redacts, then publishes the snapshot back with a compare-and-swap on the
version it pulled, whether or not Alchemy succeeded, because a failed run can
still have created resources that only its state records. It then deletes the
lock. A held lock, an unreachable bucket, or a snapshot that changed during the
run fails the command and names the cause. A lock left by a killed deployment
names its host and process id; delete that object only once that process is
gone. The wrapper also owns the stack's whole `.alchemy/state/` directory on
this machine for the run, so two commands from one checkout run one at a
time, whatever their stages.

A plan (`--dry-run`) runs Alchemy's read-only `plan`. It still verifies the
Cloudflare token, reads the stage's object, and writes it into the working
copy, because a plan against unsynced local state is wrong, but it takes no
lock, runs no redaction, and publishes nothing. A destroy (`--destroy`) takes
the same round trip as a deployment; once Alchemy has deleted the stage's
state, the wrapper deletes the stage's object instead of publishing an empty
one. A destroy of a protected stage, or of one whose state holds a sandbox
Worker, needs `--allow-destroy=<stage>`; see "Deploy a development stage".

Each remote operation has a 30-second deadline, including token verification,
request signing, response bodies, and lock deletion. Termination during
initialization cancels the pending request and releases local ownership without
starting Alchemy. An acquired remote lock is deleted with a fresh deadline
independent of that cancellation. If a lock write's outcome is unknown, cleanup
reads its holder and deletes it only when its unique attempt identifier matches
this deployment attempt.
A failed or timed-out deletion reports the
cleanup stage and leaves the lock for operator inspection; termination handlers
stay installed until cleanup finishes.

Snapshot replacement supports well-formed Unicode filenames on local POSIX
filesystems whose aliases are limited to case folding and canonical equivalence,
using Unicode tables no newer than the running Node version's. This includes
case-insensitive macOS APFS. Windows and filesystems with additional aliases
(such as trailing-dot stripping or compatibility normalization) are unsupported.
The working copy requires exclusive access throughout validation and replacement.

Before deleting state, the writer checks the complete snapshot and retained
local entries using a conservative path identity: NFD, lowercase, uppercase,
lowercase, then NFD. It rejects malformed Unicode and ambiguous spellings even
on case-sensitive filesystems, including aliases of shared remote or local
directory names. A topology refusal throws `TypeError` and leaves the tree and
file bytes unchanged. Non-state entries (including the ownership lock and
temporary files) are kept. A remote file can replace a directory only when it
contains state files or empty directories.
Only displaced directories are removed. Single case/Unicode renames of state
files remain valid. Replacement is not a transaction against later I/O failures
or concurrent local modifications.

The wrapper reaches R2 through its S3 API with credentials derived from
`CLOUDFLARE_API_TOKEN` (the token id and the SHA-256 of its value), so it needs
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and no second secret.
Cloudflare's REST object API ignores conditional headers, so it cannot hold the
lock. The shared `alchemy-state-store` Worker is not used because reading its
bearer needs Cloudflare Secrets Store access.

The compare-and-swap needs the object's plain ETag. R2 serves a GET that
accepts gzip compressed, with a weak ETag (`W/"…"`) that no `If-Match`
satisfies, so the wrapper reads state with `accept-encoding: identity` and
refuses a weak ETag with `WeakEtagError` instead of reporting a false
concurrent change.

A run that changes state but does not publish it, because redaction failed, the
publish lost the compare-and-swap, or the process was killed, leaves
`.smithers-unpublished-state` in the stage's working copy. The marker records the
remote version the run pulled. The next deployment keeps the changed local
state instead of pulling over it, so resources that run created stay recorded,
and publishes it. When the remote also changed since that pull, the deployment
refuses until an operator reconciles both copies and deletes the marker.

The stack program refuses to run unless the wrapper started it
(`SMITHERS_BUILD_INFRA_STATE_SYNCED`), so `alchemy deploy` or `alchemy plan`
run directly fail before they read unsynced local state. The wrapper sets that
variable and `SMITHERS_BUILD_INFRA_CACHE_ONLY` for every run and refuses
Alchemy's `--env-file`, which Alchemy reads before the process environment and
which could otherwise override either. Export a run's other variables in the
shell; a `.env` file here is read after the process environment and cannot
override them. `alchemy destroy`
never runs the stack program, so nothing refuses it: destroy a stage only
through the wrapper, which keeps the R2 object in step. The state bucket is
created once by hand, outside the stack, because the stack's state cannot
record the bucket that holds it.

The wrapper also runs `scripts/redact-state.ts` after every Alchemy command,
including a failed one, and publishes nothing that failed redaction.
Redaction fails closed: a credential binding may hold the redaction sentinel or
a verifier derived from a currently configured bearer, every other value is
replaced whatever its type, and a credential binding in a shape the script
cannot read is refused rather than reported clean. A rotated-away credential
therefore cannot survive a run that claims success. Current state contains
only the one-way cache verifiers, and the redaction placeholder where the
sandbox token was.

Redaction reads every state file in the deployed stage's working copy: each
resource's `<logical id>.json`, the stack output, and the temporary siblings
Alchemy leaves after an interrupted write. It recognizes a credential by its
binding name (`CACHE_READ_TOKEN`, `CACHE_WRITE_TOKEN`, the legacy
`CACHE_TOKEN`, and `SANDBOX_TOKEN`), not by the file it sits in, so the
sandbox Worker's `SandboxWorker.json` is scrubbed like the cache Worker's. It
never reads another stage: that stage's verifiers derive from tokens the
deploying shell does not hold. Alchemy stores every secret value as
`{"__redacted__": <value>}`; one under any other name is a secret redaction
cannot classify, so the run fails and publishes nothing rather than send it to
R2 in clear. An empty state file, or a temporary sibling an interrupted write
left incomplete, is refused with its path: check it and delete it, then run
again. Redaction refuses duplicate JSON member names, including escaped
spellings, and audits credential bindings in every decoded root, including
arrays. Published replacements fit the 16 MiB read limit;
indentation falls back to compact JSON when needed, and oversized
replacements are refused before publication.

### Move state to one object per stage

State used to be one object for every stage,
`smithers-build-infra-state/alchemy/SmithersBuildRemoteCache.json`, with one
lock. A deployment, plan, or destroy refuses while that object still holds
state, and names the command that splits it.

Before you migrate, check every machine that has deployed this stack. A
machine whose last deployment failed to publish has
`.smithers-unpublished-state` directly in
`.alchemy/state/SmithersBuildRemoteCache/`, and its state is missing from the
shared object. Deploy once more from that machine with a revision from before
per-stage state, which publishes it, or reconcile it by hand and delete the
marker. The migration refuses while the machine that runs it has the marker,
and every later deployment from a machine that has it refuses too; neither can
see the other machines. Then run it once, from any machine with the Cloudflare
credentials:

```sh
pnpm run migrate-state -- --dry-run
pnpm run migrate-state
```

The dry run takes no lock and writes nothing; it prints what it would write.
The migration takes the shared object's lock and copies the shared object,
byte for byte, to `alchemy/SmithersBuildRemoteCache.pre-split.json`. It
writes each stage's files, byte for byte, to that stage's object, and reads
the backup and every stage object back. Only when all of them match does it
replace the shared object with a marker that names the stage objects. Running
the migration again does nothing, and a run that stopped part way finishes.
It refuses, before it writes anything, when the backup or a stage's object
already holds different bytes. If it is interrupted, delete the lock object
it names, then run it again.

Never delete the marker at `alchemy/SmithersBuildRemoteCache.json`. A wrapper
from before per-stage state reads that key: it refuses the marker, but it
treats a missing object as a first deployment and would create a second
production beside the first.

To undo the migration, while no deployment runs:

```sh
pnpm run restore-shared-state -- --dry-run
pnpm run restore-shared-state
```

Under the shared lock it copies the backup back over the marker and deletes
each stage object that still holds exactly what the migration wrote, so
wrappers from before per-stage state deploy again. It refuses, before it
writes anything, when a stage was deployed with per-stage state since the
migration, because restoring would lose that deployment. It keeps the backup.

## Deploy production

Run both commands from `packages/smithers/build/infra`. Preview the production
plan against the state pulled from R2; the plan takes no lock and publishes
nothing:

```sh
CI=1 pnpm run plan
```

Apply it:

```sh
CI=1 pnpm run deploy --yes
```

The `CI=1` prefix is for the environment-token path. Omit it when you use an
interactive Alchemy OAuth profile.

Alchemy creates a stage-specific D1 database and R2 bucket, applies every SQL
file in `worker/migrations/` in order, applies the bucket's artifact lifecycle
rules, deploys the Worker with its nine bindings and its retention cron
trigger, and attaches `build.smithers.sh` as its custom domain. Migration `0001_initial.sql` creates the action-cache table;
`0002_bound_cache_rows.sql` bounds every insert and every update of the
guarded columns; `0003_cobuild_leases.sql` creates the short-lived cobuild
lease table and expiry index. Migration `0002_bound_cache_rows.sql` does not revalidate rows written before it, and the read
path's access-metadata update deliberately does not fire it. The production
Worker does not expose a `workers.dev` URL.

## Deploy a development stage

A development stage is the cache alone: its own Worker on a `workers.dev`
URL, its own D1 database and R2 bucket, and its own state object. It needs the
Cloudflare credentials and the two cache tokens, and no zone, Docker, or
sandbox token. Run these from `packages/smithers/build/infra`:

```sh
export CLOUDFLARE_API_TOKEN=<API token> CLOUDFLARE_ACCOUNT_ID=<account ID>
export SMITHERS_CACHE_READ_TOKEN="$(openssl rand -hex 32)"
export SMITHERS_CACHE_WRITE_TOKEN="$(openssl rand -hex 32)"
STAGE=needlefish_poc

CI=1 pnpm run plan:dev -- --stage "$STAGE"
CI=1 pnpm run deploy:dev -- --stage "$STAGE" --yes
```

The deploy prints the stack's outputs. Set `URL` to its `url`. `/healthz`
answers `200`, and a cache read with the read token answers `404` for a key
nobody wrote (`401` without the token):

```sh
URL=<url from the deploy output>
curl --fail-with-body "$URL/healthz"
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $SMITHERS_CACHE_READ_TOKEN" "$URL/ac/verify"
```

Destroy the stage when you are done. This deletes its Worker, its D1
database, its R2 bucket and every object in it, then its state object. If that
last delete fails, run the destroy again: the stage's working copy records it,
and the next run deletes the object instead of pulling it back.

```sh
CI=1 pnpm run destroy:dev -- --stage "$STAGE" --yes
```

Without `--stage`, the three scripts use `dev_$USER`, not Alchemy's own
default, `live_$USER`, which would name a second development stack.
`deploy:dev` and `plan:dev` pass `--cache-only`, which leaves the sandbox
Worker, its container applications, and its token out of the stack. They
refuse a stage whose state already has a sandbox Worker, such as `vibelang`,
rather than delete it; deploy such a stage with
`node scripts/deploy.ts --stage <stage> --yes` and the sandbox token.

Only a throwaway stage gets its bucket emptied on destroy. A `--cache-only`
deployment of a stage outside the protected list records `forceDestroy` on its
bucket; a full deployment, or any deployment of a protected stage, does not,
and R2 then refuses to delete the bucket while it holds objects. A stage last
deployed without `forceDestroy` stops at the non-empty bucket and keeps the
state of what remains. The protected stages are `prod` and `vibelang`
(`protectedStages` in `deployment.ts`). A destroy refuses a protected stage,
and any stage whose state records a sandbox Worker, unless a flag names it:
`--allow-destroy=<stage>`.

## Verify the service

`GET` and `HEAD /healthz` are public readiness probes. They check D1 and R2,
return no cache state, and coalesce successful probes for one second. They
do not consume cache request slots:

```sh
curl --fail-with-body https://build.smithers.sh/healthz
```

Every `/ac`, `/cas`, and `/cobuild` request requires a bearer token. `GET`,
`HEAD`, and `POST /cas/findMissing` accept either credential. `PUT`, `DELETE`,
and every `/cobuild/{cobuildId}` request require the write credential and answer
`403` to the read one, before the request body is read and without spending the
request budget.

The repository's gates for this package are build targets. Run them from the
repository root:

```sh
pnpm exec smithers-build ci '//packages/smithers/build/infra/...'
```

That plans the typecheck (`:check`), the suite (`:suite`), ESLint (`:lint`),
dprint (`:fmt`), and the README parity check (`:docs`). ESLint and dprint use
the infra-local configurations, matching `pnpm run lint`. Worker and script
source globs include new modules automatically; worker tests use their own
TypeScript configuration. The fast local loop is
`pnpm exec vitest run` from `packages/smithers/build/infra`.

The suite computes coverage and fails below 100% on branches, functions,
lines, and statements, the workspace's contract for every default run.
`alchemy.run.ts` only names the Cloudflare resources; every option object and
the stack program live in `deployment.ts`, where the suite executes them, and
importing the graph under the suite covers the wiring itself.

## Sandbox service

The same stack deploys a second Worker, `SandboxWorker`, that lends
Cloudflare containers to other hosts. It serves
[`HttpSandbox.serve`](../../flows/sandbox/docs/guides/reach-sandboxes-behind-an-http-service.md)
over a retained `CloudflareSandbox`, so a build server or a laptop reaches a
container with a URL and a bearer token through `HttpSandbox.make`. It shares
nothing with the cache Worker but the stack: it has its own entry
(`worker/SandboxWorker.ts`), its own secret, and its own container
applications, and a deploy that adds it leaves the cache Worker unchanged.

### Instance types

Each instance type is a Cloudflare container application on a Durable Object
class of its own, because Cloudflare allows one application per class. All of
them run one image, built from [`sandbox/Dockerfile`](./sandbox/Dockerfile).

| Name         | Cloudflare `instanceType` | vCPU | Memory | Disk  | Worker binding       | Class              |
| ------------ | ------------------------- | ---- | ------ | ----- | -------------------- | ------------------ |
| `standard-4` | `standard-4`              | 4    | 12 GiB | 20 GB | `SANDBOX_STANDARD_4` | `SandboxStandard4` |
| `standard-3` | `standard-3`              | 2    | 8 GiB  | 16 GB | `SANDBOX_STANDARD_3` | `SandboxStandard3` |

`worker/sandbox-instances.ts` declares them once; the deployment and the
Worker both read it. A session without ceilings gets `standard-4`, the first.
A session acquired with `limits` gets the smallest type that has at least its
`cpus` and `memoryMib`; a session that asks for more than `standard-4` is
refused with `400`. Each type runs at most 20 containers at once
(`maxSandboxInstances`). A container that stays idle past the SDK's
`sleepAfter` stops and loses its disk.

The image extends `docker.io/cloudflare/sandbox`, whose tag must equal the
`@cloudflare/sandbox` version in `package.json`, and adds the tools VibeLang's
post-merge checks run: Node 26, pnpm 11.25.0, Bun 1.4.4, Go, Git 2.56.1, jj, tar and
base64. Every download is pinned by version and SHA-256, and the build fails
if a tool reports another version. The image builds Git in a separate stage
and checks a local `fetch --porcelain`, which jj needs for remote operations.
To move a tool, change its `ARG` pair: the
version and the SHA-256 of the new download.

### The sandbox token

`SMITHERS_SANDBOX_TOKEN` is the bearer every request to the sandbox Worker
carries. Its holder runs any command on containers the account pays for, so
treat it like the cache write token. The deployment applies the cache
credentials' rule to it: at least 32 random bytes, at most 4096 printable
ASCII bytes, and two character classes. Unlike the cache tokens, the Worker
holds the token itself in its `SANDBOX_TOKEN` secret, because
`HttpSandbox.serve` compares the presented bearer in constant time. The deploy
wrapper's redaction replaces it in the stage's Alchemy state before the state
is published, so neither `.alchemy/` nor the stage's R2 object keeps it. A
Worker without the secret answers every request `503`; a request without the
token gets `401`.

Wrappers before per-stage state read only `CacheWorker.json` and left the
token raw in `SandboxWorker.json`, in the R2 state and in every working copy
pulled from it. Treat a sandbox token deployed by one of them as exposed to
anyone who could read the state bucket or such a copy, and rotate it.

Mint it in the deploying shell, beside the cache pair:

```sh
export SMITHERS_SANDBOX_TOKEN="$(openssl rand -hex 32)"
```

A redeploy exports the same token, or rotates it: every host that holds the
old token is refused from the moment the new Worker is live.

### Deploy the sandbox service

The deploy builds the image, so the deploying machine needs Docker with
`linux/amd64` builds. The API token also needs permission to manage
Containers and Durable Objects. Then deploy as above: `pnpm run plan`
lists `SandboxWorker` and one container application per instance type, and
`pnpm run deploy` applies them. Any other stage gets the sandbox service only
when deployed without `--cache-only`:
`node scripts/deploy.ts --stage <stage> --yes`. The stack's output `sandboxUrl` is the
Worker's `workers.dev` URL; the sandbox service claims no custom domain on any
stage.

### Verify the sandbox service

A request without the token is refused:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$SANDBOX_URL/v1/sessions"
```

That prints `401`. With the token, acquire a machine, run a command in it,
then destroy it:

```sh
auth="Authorization: Bearer $SMITHERS_SANDBOX_TOKEN"
remote="$(curl --fail-with-body -X POST "$SANDBOX_URL/v1/sessions" -H "$auth" \
  -H 'content-type: application/json' -d '{"key":"verify-1"}' | jq -r .remoteId)"
curl --fail-with-body -X POST "$SANDBOX_URL/v1/sessions/$remote/commands" -H "$auth" \
  -H 'content-type: application/json' \
  -d '{"id":"verify-1","command":"node --version && go version && jj --version"}' |
  jq -r .stdout | base64 --decode
curl --fail-with-body -X DELETE "$SANDBOX_URL/v1/sessions/$remote?id=verify-1" -H "$auth"
```

The `remoteId` starts with `standard-4-`, the default instance type. The
command prints the three versions the image pins. The first request after a
deploy starts a container and can take a minute.

### Point a host at it

A workspace runs CI on the service by declaring it as an `S.Remote.Http`
remote; `limits` choose the instance type:

```ts
remotes: S.Remotes({
  cloudflare: S.Remote.Http({
    url: "https://<sandboxUrl>",
    token: S.Secret("SMITHERS_SANDBOX_TOKEN"),
    machines: 16,
    limits: { cpus: 4, memoryMib: 12288 },
    workdir: "/workspace/ci",
    setup: ["pnpm install --frozen-lockfile"]
  })
})
```

`smthrs ci //... --remote cloudflare` then runs each part in a fresh
`standard-4` container and destroys it after. See
[Run CI on other machines](../build-cli/docs/guides/run-ci-on-other-machines.md).
Any other program reaches the service with `HttpSandbox.make` from
`@smthrs/sandbox`, given the URL, the token and an Effect `HttpClient`.

## Protocol

All artifact digests are 64 lowercase hexadecimal SHA-256 values. Action-cache
keys are the CLI's sanitized, non-empty path segments.

| Request                  | Success response       | Behavior                                                                                                            |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GET /ac/{keyDigest}`    | `200` JSON             | Returns the original JSON bytes; refreshes access metadata at most once per day per key. Missing entries return `404`. |
| `PUT /ac/{keyDigest}`    | `201`, `200`, or `409` | First writer wins. A new entry returns `201`; an identical result returns `200`; a different result returns `409`.  |
| `DELETE /ac/{keyDigest}` | `200`                  | Deletes an entry, or returns `404`. Supply `recordedRunId` and `recordedEventSeq` together for a fenced delete.     |
| `GET /cas/{digest}`      | `200` bytes            | Streams an R2 object as `application/octet-stream`; missing objects return `404`.                                   |
| `PUT /cas/{digest}`      | `201` or `200`         | Hashes the complete upload before an atomic R2 publication. A digest mismatch returns `400`.                        |
| `HEAD /cas/{digest}`     | `200`                  | Checks R2 without returning a body; missing objects return `404`.                                                   |
| `POST /cas/findMissing`      | `200` JSON             | Accepts `{"digests":[...]}` and returns unique missing digests in request order.                                    |
| `POST /cobuild/{cobuildId}`  | `200` JSON             | Write-only atomic cobuild lease transition (`acquire`, `renew`, `finish`, `fail`) on the server clock.              |

### Hosted arbitration contract

Every response, including `/healthz` and refusals, advertises
`Smithers-Cache-Contract: result-only-v1`. This tier retains one head per key
and arbitrates publications on their canonical result. It does not implement
`RemoteCacheStore`'s immutable journal-identity ledger.

The `/ac` body can be the CLI's `CachedResult` JSON verbatim or a
`CacheEntry`-shaped envelope without journal provenance. A document is an
envelope only when it contains both `keyDigest` and `result`; its key must
match the request path. Conflict
classification uses the envelope's `result`, and uses the whole document for
every other shape. Object keys are canonicalized before comparison, while the
first writer's original JSON text is preserved for reads.

A valid envelope carrying `recordedRunId` and `recordedEventSeq` is refused
with `422` and JSON code `UNSUPPORTED_PROVENANCE`, including first writes and
identical retries. Malformed provenance still returns `400`. A `GET /ac` with
either provenance query parameter also returns `422` without reading the
head. The step-cache `RemoteCacheStore` client maps `422` to
`CacheStoreError` with code `persistence_failed`, so these operations cannot
silently become `ExistingSame` or a head fallback. Use a tier implementing
`RemoteCacheStore`'s two-stage contract for provenance-bearing step entries.

Head reads and unconditional deletion remain available for existing entries.
Fenced `DELETE` remains supported for legacy rows: it compares the stored
provenance and returns `404` on a mismatch. Deletion and replacement retain
no historical journal row. Metadata and `createdAtMs` in an envelope without
journal provenance are stored but do not participate in arbitration.

The service stores an entry verbatim and does not index the artifacts its
metadata declares. Nothing consumed that reference list, so entries are not
reference counted, a digest written in any shape costs the publisher nothing,
and retention is time based rather than reference aware.

### Distributed cobuild leases (`POST /cobuild/{cobuildId}`)

When multiple trusted CI runners check an empty action cache concurrently,
`POST /cobuild/{cobuildId}` coordinates short-lived work ownership so one
runner computes the target while others take independent work or wait for the
published result.

- **Key and owner:** `{cobuildId}` is the 64 lowercase hex SHA-256 of the
  attempt context (trusted repository, workflow attempt, execution environment)
  and full action key. The JSON body is bounded to 1,024 bytes and must be
  exactly `{"op":"acquire"|"renew"|"finish"|"fail","owner":"<32 lowercase hex>"}`,
  where `owner` is a fresh 128-bit lowercase hex generation identifier per
  acquisition.
- **Authorization:** Write bearer credential only. Missing or invalid
  credentials return `401`; read credentials return `403` before the body is
  read and charge no request budget. No new credentials, bindings, or
  permissions are added.
- **Response and timing:** HTTP `200` JSON
  `{"state":"owned"|"busy"|"finished"|"failed"|"lost","retryAfterMs":number}`.
  Active leases live for a fixed 30 seconds (`30_000` ms) on the database server
  clock and return `retryAfterMs: 10000` to renew every 10 seconds. Contended
  waiters receive `state: "busy"` with `retryAfterMs` bounded to `1..2000` ms
  (clamped to the remaining lease time). Terminal states (`finished`, `failed`)
  and `lost` return `retryAfterMs: 0`.
- **Atomic conditional transitions and stale generations:** Every transition
  checks row status, owner generation, and database server time (`unixepoch` in
  D1, `clock_timestamp()` after locking in Postgres) atomically. Expired owners
  cannot renew, finish, fail or publish. A repeat acquire with the row's
  expired owner token is refused. After takeover or cleanup the database
  no longer remembers old owner tokens, so clients must generate a fresh
  owner on every new acquisition. Rows are never unconditionally deleted.
- **Attempt-specific terminal state and immutable `/ac` publication:** `finish`
  and `fail` record attempt-specific terminal markers with a bounded 1-hour
  (`3_600_000` ms) expiration. Failures stay strictly in `/cobuild` and never
  enter `/ac`; a deliberate retry uses a fresh attempt context and therefore a
  distinct `{cobuildId}`. `/ac` publication remains immutable
  first-valid-result-wins (`201`/`200`/`409`), so a late stale publisher cannot
  overwrite an already published valid result.
- **Stale-owner fencing of `PUT /ac/{keyDigest}`:** First-writer-wins alone
  lets an owner that paused past its lease publish *before* the generation that
  replaced it. A participating publication therefore sends
  `Smithers-Cobuild-Id: <64 lowercase hex>` and
  `Smithers-Cobuild-Owner: <32 lowercase hex>`. Both headers or neither: one
  without the other, a malformed value, or a repeated header returns `400`
  before the body is read. With both, the entry is written only while that
  owner holds an unexpired `leased` row on the database server clock, checked
  in the same atomic step as the write: the D1 insert carries the ownership
  predicate in its own `WHERE`, and Postgres locks the lease row `FOR SHARE`
  against `clock_timestamp()` inside the publication transaction and holds it
  to commit. An owner that expired, was taken over, already finished or
  failed, or never acquired gets `412` with JSON code `COBUILD_LEASE_LOST`,
  stores nothing, and is not told whether an entry exists. A deployment with
  no coordinator answers `412` to any fenced publication. Publish the entry
  with the fence first, then `finish`; a `finish` sent first makes the owner
  terminal and its publication `412`. Publications without the headers are
  unchanged and never read the lease table. A current owner pays one D1
  statement for a new entry and two for an existing one; a refused one pays
  three and writes no rows.
- **Bounded cleanup and read-only waiter polls:** Waiter `acquire` polls
  (`busy`, `finished`, `failed`) and expired same-owner retries settle in one
  read-only primary-key lookup without mutating rows, holding locks, or running
  cleanup. Each newly acquired lease (cold miss or expired takeover) removes at
  most 16 rows expired past a 60-second grace window (`cobuild_id <> current`,
  ordered by `expires_at`, using the covering `(expires_at, cobuild_id)` index)
  after securing its own row.
  The daily retention cron (`RetentionSweep.ts`) drains any remaining expired
  cobuild rows in bounded batches of 500 sharing the 60-second budget.
- **D1 vs. R2-only design judgment:** Cobuild leases live in D1 alongside
  action-cache metadata while R2 remains strictly the immutable content-addressed
  blob backend. This adds zero new Cloudflare services or bindings (D1 is
  already bound on the Worker and mirrors Postgres in the self-hosted tier),
  avoids R2's 1 write/second/key ceiling under multi-runner contention, executes
  expiry and ownership checks atomically on one agreed database server clock
  rather than ETag read-modify-write loops driven by Worker wall clocks, and
  supports indexed bounded cleanup (`expires_at_ms <= cutoff LIMIT N`) instead
  of R2's day-granularity lifecycle rules. An R2-only design would only be
  justified for a deployment that drops D1 altogether.

Requests use these bounds:

- `/ac` JSON body: 1 MiB.
- `/cas` upload: 16 MiB and `application/octet-stream`.
- `/cas/findMissing`: 256 KiB, at most 1,000 digests, and
  `application/json`.
- `/cobuild/{cobuildId}`: 1 KiB, `application/json`, write credential only.

JSON is also bounded to depth 64, 100,000 aggregate members, a 2 MiB canonical
conflict discriminator, and 16,384 stream chunks. Action keys and recorded run
identifiers are each at most 512 UTF-8 bytes.

A JSON body must survive its own parse. Every number is read as an IEEE-754
double, so a literal is accepted only when it is finite and is already the
shortest form that renders that double: `9007199254740993`, `1e400`, `1.0`,
and negative zero are refused with `400`, while `9007199254740992` and `1e+21`
are accepted. A duplicate member name in one object is refused for the same
reason. Both would otherwise let two mathematically different results
canonicalize to the same discriminator and answer `200` where this table
promises `409`.

One isolate admits at most 64 cache requests, with independent route ceilings
of four action-cache publications, eight `findMissing` requests, sixteen
cobuild transitions, two artifact
uploads, and sixteen artifact downloads. An artifact transfer holds its slot
until the transfer ends: a `PUT` body is buffered inside the slot, and a `GET`
slot is held by the response body until the client drains or cancels it.
Downloads have the larger ceiling because the R2 body streams through one pull
at a time and no artifact is buffered, while a cold restore fetches hundreds of
artifacts. The self-hosted service reads each artifact whole from Postgres, so
it keeps two transfers of either kind. Excess work returns
`429` with `Retry-After: 1` and its request body is cancelled without waiting
for a hostile cancellation promise.

A `findMissing` request reserves its route slot before its asynchronous
credential-budget check. Refusal, failure, cancellation, and completion return
that slot, so overlapping budget checks share the same eight-request ceiling.

Admitted request bodies have a 10-second idle deadline and a 60-second total
deadline. Storage operations and readiness checks have a 30-second deadline.
During these waits, request aborts cancel body readers and release request
permits promptly; aborts and deadlines return `503`. Storage adapters receive an optional
`AbortSignal`. Operations that ignore cancellation retain separate per-method
permits until they settle, bounded by the corresponding route ceiling (64 for
action reads, deletes, and artifact presence checks; four for action
publications; eight for `findMissing`; sixteen for artifact gets; two for
artifact puts).
Readiness retains at most one backend probe.
While an uncancellable operation occupies every dependency permit, retries
return `503`; they cannot accumulate more backend work.

Malformed input returns `400`, unsupported content types return `415`, and
oversized input returns `413`. A publication whose key, body, and canonical
result together exceed 1998976 bytes also returns `413`: D1 stores the body and
the result in one row, and D1 refuses a row over 2000000 bytes. Unsupported
methods return `405`. An internal storage refusal returns `503`. The
target-cache CLI treats `503` as a remote failure: it marks the remote degraded
and falls back to local caching and execution for the rest of the process,
without retrying the remote. Repair the connection or storage issue and retry
in a fresh invocation. The CLI retries a `429` on an artifact transfer or a
`findMissing` probe a few times within 8 seconds, then treats it as a miss for
that GET or a dropped publication for that PUT and keeps the remote enabled. A
`findMissing` that outlives its deadline after three tries skips only that
publication. The engine's
artifact and step-cache clients have separate error handling; any retries
configured in their HTTP transport or callers do not change the target-cache
CLI policy.

Programmatic `createHandler` callers retain one handler for the isolate lifetime.
`maxArtifactBytes` defaults to 16 MiB, `health` to an async no-op, and an omitted
credential budget permits requests within the isolate concurrency limits.
Construction throws `TypeError` synchronously for invalid dependency records or
methods, invalid or identical SHA-256 credential hashes, or artifact limits
outside 1..16777216. The returned function resolves an HTTP `Response`.

Worker failure logs include fixed internal `code` and `operation` fields, plus
up to four nested cause codes containing at most 32 letters, digits, underscores,
dots, or hyphens (safe integer codes are also accepted). Provider messages,
stacks, and request payloads are omitted. For example, a corrupt discriminator
logs `D1_RESULT_NON_CANONICAL` under `actionCache.put`, a lost R2 publication
logs `R2_PUBLICATION_LOST` under `contentStore.put`, and a failed readiness
sentinel logs `D1_READINESS_INVALID` under `health`. Responses remain generic `503`.

A stored R2 object whose provider checksum is absent or does not match its
content address is reported absent rather than refused. This lets the CAS
client identify the digest as missing so a publisher can republish and repair
it; a `503` fails the CAS existence probe instead of identifying missing content.

## Observability

The Worker writes one Analytics Engine datapoint at response headers to the dataset
`smithers_build_cache_requests_<stage>`: the route class (`ac`, `cas`,
`cobuild`, `findMissing`, `healthz`, or `other`) as the index, then the route class,
method, and status as blobs and the duration in milliseconds as the first
double. Streamed hits also write a terminal `stream_complete`, `stream_failed`,
or `stream_cancelled` outcome with elapsed time through the transfer's end.
Stream failures log an allowlisted `STREAM_READ_FAILED` diagnostic for the
store read. Each retention run writes one more under `retention`, with `ok` or
`failed` as its outcome, the action rows removed as the second double, `1` as
the third double when the run stopped with stale rows left, and the expired
cobuild rows removed as the fourth double. The retention run also
logs one JSON record, `{"event":"smithers.build.retention","removed":...,
"cobuildRemoved":...,"backlog":...,"cutoff":...}`. Workers Logs keep every invocation log and
Workers Traces sample one request in ten.

## Retention and capacity

D1 holds 10 GB per database and an action-cache entry is up to 1 MiB, so an
unpruned store would refuse every publication with `503` after roughly ten
thousand entries. A cron trigger runs the Worker's `scheduled` handler daily;
it deletes entries whose `last_accessed_at` is more than 30 days old, in
batches of 500, using the LRU index the read path already maintains. Deleting
a cold entry only costs the next build a cache miss.

One run deletes batches until a batch comes back short or 60 seconds have
passed. A run that stops at the 60-second budget logs `"backlog":true`, and
the next daily run continues from the oldest remaining entry. Alert on
`backlog` staying true across runs: stale rows are then accumulating faster
than one run deletes them.

R2 has no such ceiling and no scheduled reader, so artifact retention is the
bucket's own lifecycle: an artifact expires 90 days after it was uploaded, and
an abandoned multipart upload is aborted after one day. R2 measures an object's
age from its upload rather than from its last read, which is why the artifact
window is three times the entry window. A hot entry can still outlive the
upload age of an artifact it names. When it does, `GET /cas/{digest}` answers
`404`, `@smthrs/artifacts` raises `ArtifactMissing`, and the engine's step
boundary falls back to a real execution: a dangling reference costs a cache
miss, never a corrupt restore.

`DELETE /ac/{keyDigest}` is the manual escape hatch for one entry; it removes
the D1 row and never the R2 objects the entry named.

## Roll back a deployment

Alchemy deploys every change to all traffic at once, so a bad Worker fails
every CI cache request until it is replaced. Roll back by deploying the last
good commit through the wrapper:

1. Check out the last good commit.
2. From `packages/smithers/build/infra`, run `CI=1 pnpm run deploy --yes`.
3. Confirm the rollback with the checks in [Verify the service](#verify-the-service).

Never deploy a commit older than the one that added `scripts/remote-state.ts`.
Its wrapper does not pull state from R2, so it plans against an empty local
directory and creates a second production. Once state is one object per
stage, a commit from before that change refuses to deploy, because its
wrapper reads the migration marker as invalid state, so roll back only to a
commit that has per-stage state.

Do not roll back with `wrangler rollback` or the Cloudflare dashboard. Either
restores the older script while Alchemy state still describes the newer one,
so the next plan compares against a script that is no longer live.

D1 migrations are forward-only. Deploying an older commit does not undo a
migration it lacks. Repair a bad migration with a new migration file in
`worker/migrations/`, then deploy.

## Deploy wrapper

The deploy wrapper forwards termination to the Alchemy process group and sends
SIGKILL to surviving members after a bounded grace period. After interruption,
it waits until the group is observed gone before redaction and return, even if
the leader exits first. Windows waits for the directly signalled child.
Ordinary command completion does not wait out the grace period. The wrapper
runs state redaction after success, failure, or signal, then publishes the
redacted state to R2 (see [Where the state lives](#where-the-state-lives)).
Redaction uses bounded descriptor-stable reads and atomic durable publication;
the stack refuses to run unless the wrapper started it.

The wrapper owns the stack's state directory, the parent of every stage's
working copy, for the whole run, from before Alchemy starts until redaction
has published its last file, through an exclusive SQLite transaction. It is
the stack's directory and not the stage's because Alchemy's destroy deletes
the stage's directory. The OS releases ownership if the process exits. The persistent
`.smithers-state-owner.sqlite` file must not be deleted or replaced; all callers
must lock the same file. A separate PID file supports diagnostics and older
wrappers; stale PID reclamation is serialized under the SQLite lock. A second deployment or a
standalone `scripts/redact-state.ts` run against the same state is refused
while it runs; a lock left by a process that no longer exists is reclaimed.

Programmatic redaction returns the number of changed Worker state files. A
missing state directory or already-clean state returns zero. The directory must
be absolute and resolve to a canonical directory without symbolic links.
Invalid options, paths, state shapes, or ownership reject with `TypeError`;
discovery, JSON, and byte limits reject with `RangeError`. Changed file
identities, filesystem, and ownership failures also reject. Publication is per file, so earlier
replacements remain if a later operation fails.

```ts
import { redactAlchemyState } from "./scripts/redact-state.ts"

const changed = await redactAlchemyState({ directory: "/srv/smithers/.alchemy/state/build" })
console.log(`Redacted ${changed} Worker state file(s).`)
```

## Self-host instead

Use [`../terraform/`](../terraform/) when cache data must remain on
self-managed Docker, Postgres, and local storage. That stack remains supported
and independent of these Cloudflare resources. It exposes the same `/ac`,
`/cas`, and `/cobuild` routes, so no cache-data or client-protocol migration is required.

### CLI output-cache traffic and retention

The CLI uses `/cas` for declared outputs, including deterministic 16 MiB
chunks and an index for large files. One cold publication of 5000 distinct
blobs across entries costs 5000 artifact uploads, at least 40
`findMissing` requests (128 digests per batch; entry boundaries can add probes), and one `/ac` request per
entry. Entries are limited to 1000 direct artifact references. Concurrent jobs
share the credential's 120000-request and 6000-probe per-minute location budgets
in `deployment.ts`; bursts can receive `429`. The client retries each refused
exchange briefly within a bounded budget, then skips that publication or
restore and rebuilds locally. It never raises those budgets.

A `findMissing` probe answers with one R2 `HEAD` per digest, sixteen at a time
inside the request, so its latency grows with its digest count and with the
other probes its isolate is serving. Nothing in the handler orders probes, but
probes that share an isolate share its R2 throughput: one 128-digest probe took
1.5 to 1.9 seconds alone, and the slowest of sixteen concurrent ones took 22
seconds. That is a limit of the service, not a fault, so the CLI gives a probe
11.2 seconds, tries it three times, and then skips only that entry's
publication. A publisher of 4,061 files sends 32 probes one at a time per
entry, and at most eight entries probe at once, which matches the isolate's
eight-probe ceiling and stays well inside the 6000-probe per-minute budget.

Every chunk and index is declared directly in the publication's artifact
references, so the self-hosted reference accounting retains both while the entry
is live. Hosted R2's 90-day upload-age lifecycle remains independent of action
entry access: a frequently read entry can outlive an index or chunk. That is a
verified miss and rebuild, never a partial restore. No retention guarantee or
deployment budget changes with this client feature.
