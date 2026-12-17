# Reuse local check results on another computer

Run `smithers-ci check` in a GitHub checkout with a Smithers workspace.
A second computer signed in to the same Smithers account can reuse a
successful confined check and restore its declared outputs. Each machine
talks to Smithers over HTTPS. The first machine can go offline as soon as
its check reports a publication.

On Unix the CLI discovers an existing `smthrs mcp login` on each computer.
Automatic login discovery stays off where POSIX ownership is unavailable,
including Windows. A host can still provide explicit cache credentials. It
requires a matching GitHub origin and workspace repository. It reads a
private, user-owned token file and honors its issuer, repository pin,
expiration and scopes. The checkout cannot supply a destination for that
login. An explicit host configuration or workspace remote takes precedence over login discovery. A read-only
credential never authorizes publication.

The CLI announces the channel and access mode on stderr. Set
`SMITHERS_CACHE_DISCOVERY=0` to turn off sharing or use `--no-cache` for
one check without reuse. Keep private data out of declared outputs.
Successful results include target metadata and may contain build products.
The account cache has no public object URLs.

## Trust and storage

The Worker handles `/api/repos/<owner>/<repo>/peer-cache`. Each request
requires a live OAuth token and a current repository role of Member or
higher. A delegated one-time credential cannot read or publish. Fetches
need `mcp:read`. Publication and missing-blob probes also need `mcp:write`.
Revocation takes effect on the next server request. Previously restored
local files remain on disk.

The Worker creates objects conditionally in the existing CiArtifacts R2
bucket under `peer-cache/v1/<person-id>/github/<owner>/<repo>/`. Both
action entries and artifact bytes use this partition. It accepts only
peer-prefixed action keys, with a 1 MiB limit, and SHA-256-verified
content up to 8 MiB per request. A conflicting publication preserves the
first result. A batch probe handles at most 128 digests and deduplicates them.
The per-person Cloudflare rate limit is 600 requests per minute per
location. The bucket's lifecycle rule expires objects after seven days.
These controls bound request bursts and retention. They provide no
global byte quota. No cache request
can list objects or select a person by URL.

The CLI separates local action metadata by endpoint, repository and login
credential. Switching accounts in one checkout starts with a fresh local
index. A renewed login can hydrate the same account's remote entry.
A protected check cannot reuse a peer entry through its local disk. Agents, CI, draft, pull request, merge and release stages,
remote pools and reproduction runs skip discovery. The regular target
cache enforces output validation and publication eligibility.

## Operations

The Worker emits `smithers_peer_cache_requests` with operation, tier and
status labels, a `peer_cache.transfer` span and a `peer_cache.request`
log with duration. The local JSON receipt's `peerCache` includes hit and
miss counts, acknowledged publications, byte counts, retry count, time
spent on remote work and whether the cache became unavailable. A 404 is
a miss. A missing bucket returns 503. Service or authorization failures
leave the local check responsible for the result.

To verify sharing, start with two independent cold checkouts of one
revision and use `smithers-ci check --json` on each. Check for a positive
`peerCache.published` on the first and `peerCache.remoteHits` on the
second. A repeat on the second machine should give `peerCache.localHits`
and zero transferred bytes. Use `--stage merge` to verify the same disk
cannot answer a protected check with peer metadata.
