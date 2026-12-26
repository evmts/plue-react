---
title: "API reference"
description: "Every export of @smthrs/effect-code-storage: the CodeStorage, GitRemote and GitProxy namespaces, their service, layers, models, errors and metrics."
---

The package root exports three namespaces and nothing else:

```ts
import { CodeStorage, GitProxy, GitRemote } from "@smthrs/effect-code-storage"
```

## `CodeStorage`

### `CodeStorage.CodeStorage`

```ts
class CodeStorage extends Context.Service<CodeStorage, Client>() {
  static readonly layer: (credentials: Credentials) => Layer.Layer<CodeStorage, CodeStorageError, HttpClient.HttpClient>
  static readonly layerConfig: Layer.Layer<CodeStorage, CodeStorageError | Config.ConfigError, HttpClient.HttpClient>
}
```

The client as a service. `layer` imports the key once; a key that doesn't
import fails the layer with `{ operation: "configure", code: "invalid_key" }`.
`layerConfig` reads its credentials with `config`.

### `CodeStorage.Client`

```ts
interface Client {
  readonly createRepo: (options: CreateRepoOptions) => Effect.Effect<CreatedRepo, CodeStorageError>
  readonly deleteRepo: (repo: string) => Effect.Effect<void, CodeStorageError>
  readonly pullUpstream: (repo: string) => Effect.Effect<void, CodeStorageError>
  readonly listFiles: (repo: string, options?: ListFilesOptions) => Effect.Effect<FilesPage, CodeStorageError>
  readonly readFile: (repo: string, options: ReadFileOptions) => Effect.Effect<FileContents, CodeStorageError>
  readonly streamFile: (repo: string, options: Omit<ReadFileOptions, "maxBytes">) => Effect.Effect<{
    readonly stream: Stream.Stream<Uint8Array, CodeStorageError>
    readonly blobSha: string | undefined
  }, CodeStorageError>
  readonly listCommits: (repo: string, options?: ListCommitsOptions) => Effect.Effect<CommitsPage, CodeStorageError>
  readonly listBranches: (repo: string, options?: ListBranchesOptions) => Effect.Effect<BranchesPage, CodeStorageError>
  readonly listTags: (repo: string, options?: ListRefsOptions) => Effect.Effect<TagsPage, CodeStorageError>
  readonly createBranch: (repo: string, options: CreateBranchOptions) => Effect.Effect<CreatedBranch, CodeStorageError>
  readonly gitRemote: (repo: string, namespace?: RefNamespace) => Effect.Effect<GitRemote.Upstream>
}
```

- `createRepo` creates a repository, mirroring `github` when given. It is
  idempotent by name: `created` is `false` when the repository already
  existed. The same name with another upstream fails `conflict`.
- `deleteRepo(repo)` permanently retires a repository through
  `DELETE /api/repos/<repo>` with a five-minute `repo:write` token for exactly
  that repository. The API origin defaults to `https://api.<org>.code.storage`;
  the repository is encoded into one path segment. Returns `void` on acceptance;
  physical storage cleanup continues asynchronously. HTTP 404 `not_found` and
  `repository_not_found`, and HTTP 409 `repository_deleted`, remain typed
  `CodeStorageError`s. No errors are swallowed or retried. A `transport` failure
  may hide an accepted deletion. Records the `CodeStorage.deleteRepo` span,
  request outcome count and bytes read from bounded error bodies; the success
  body is released unread. Contract: [Code Storage OpenAPI](https://code.storage/docs/openapi.json),
  `repos-delete`, verified 2026-10-23.
- `pullUpstream` starts a sync and releases the success body unread. While a sync runs, calls on the
  repository fail `sync_in_progress`.
- `listFiles` lists one page of the tree. `nextCursor` is set when there is
  another page.
- `readFile` reads one file's bytes, up to `maxBytes`.
- `streamFile` returns `{ stream, blobSha }` without buffering or a preview cap.
  Its Effect stream consumes chunks on demand, counts consumed bytes and fails
  with `CodeStorageError` code `transport` if the body breaks off. The consumer
  owns its byte budget and cancellation. Stopping the stream cancels the body.
  A declared length mismatch at EOF fails with `invalid_response`.
  See [stream an original file](guides/stream-file.md).
- `listCommits` lists one page of commits, newest first.
- `listBranches` lists one page of branches, each with its head commit.
- `gitRemote` signs a five-minute `git:read` token for `repo` and returns
  `{ url: "https://<org>.code.storage/<repo>.git", authorization }`, the token
  as Basic `t:<token>` in a redacted value. The URL is built on `gitUrl` when
  the credentials set it. It sends nothing; hand the result to
  `GitProxy.uploadPack` or `GitRemote.ref`, never to a guest.
- `listTags` lists one page of tags in lexical order, each with the commit it
  names (dereferenced for an annotated tag).
- `createBranch(repo, { branch, from })` creates `branch` at the commit `from`
  names (a branch, tag or commit) with a `git:write` token, through
  `POST /api/repos/<repo>/branches/create`: no clone, no push. It answers
  `{ branch, sha }`, `sha` the commit Code Storage reports, `undefined` when it
  doesn't. A branch that exists fails `conflict`; a `from` it can't resolve,
  `ref_not_found`. `force: true` moves a branch that exists to `from` instead,
  fast-forward or not (the provider's `force`); moving it to where it is
  changes nothing.

Every API operation rejects a malformed repository name with
`invalid_argument` before it signs a token or sends HTTP: a name containing an
unpaired UTF-16 surrogate, or one with a `/`-separated segment that is empty,
`.` or `..` (`""`, `"a/../b"`, `"a//b"`, `"/a"`). A URL parser drops or
resolves those segments, so the request would reach another route.
`gitRemote` keeps its infallible public type: the same names are a defect,
`CodeStorage.CodeStorageInvalidRepository`, which carries no part of the name,
and no token is signed.

No call follows a redirect. Each request carries a signed token, and a
followed 3xx would send it to an origin the host never named, so the client
sets `redirect: "manual"` on the fetch transport and fails a 3xx answer with
code `redirect` and its status, without reading its body.

### `CodeStorage.Credentials` and `CodeStorage.config`

```ts
interface Credentials {
  readonly org: string
  readonly key: Redacted.Redacted<string>
  readonly apiUrl?: string | undefined
  readonly gitUrl?: string | undefined
}
const config: Config.Config<Credentials>
```

`key` is the organization's ES256 key as a PKCS#8 PEM; newlines escaped as
`\n`, as an environment variable often carries them, work too. `apiUrl`
defaults to `https://api.<org>.code.storage`. `gitUrl`, the origin
`gitRemote` builds its URL on, defaults to `https://<org>.code.storage`. Each
defaults on its own, so a host that points `apiUrl` at another deployment,
such as staging, sets `gitUrl` too; otherwise `gitRemote` hands out a
production URL. `config` reads `CODE_STORAGE_ORG`, `CODE_STORAGE_KEY`
(redacted) and the optional `CODE_STORAGE_API_URL` and `CODE_STORAGE_GIT_URL`.

### Options and results

```ts
interface GitHubUpstream {
  readonly owner: string
  readonly name: string
}
interface CreateRepoOptions {
  readonly name: string
  readonly defaultBranch?: string | undefined
  readonly github?: GitHubUpstream | undefined
}
interface CreatedRepo {
  readonly name: string
  readonly created: boolean
}

interface ListFilesOptions {
  readonly ref?: string | undefined
  readonly path?: string | undefined
  readonly recursive?: boolean | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}
interface FileEntry {
  readonly path: string
  readonly type: string
  readonly mode: string
}
interface FilesPage {
  readonly ref: string
  readonly paths: ReadonlyArray<string>
  readonly entries: ReadonlyArray<FileEntry>
  readonly nextCursor: string | undefined
  readonly bytesRead: number
}

interface ReadFileOptions {
  readonly path: string
  readonly ref?: string | undefined
  readonly maxBytes: number
}
interface FileContents {
  readonly bytes: Uint8Array
  readonly blobSha: string | undefined
}

interface ListCommitsOptions {
  readonly ref?: string | undefined
  readonly path?: string | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}
interface Commit {
  readonly sha: string
  readonly parentShas: ReadonlyArray<string>
  readonly message: string
  readonly authorName: string
  readonly authorEmail: string
  readonly date: string
}
interface CommitsPage {
  readonly commits: ReadonlyArray<Commit>
  readonly nextCursor: string | undefined
  readonly bytesRead: number
}

interface ListRefsOptions {
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}
interface Branch {
  readonly name: string
  readonly sha: string
  readonly createdAt: string
}
interface BranchesPage {
  readonly branches: ReadonlyArray<Branch>
  readonly nextCursor: string | undefined
  readonly bytesRead: number
}
interface Tag {
  readonly name: string
  readonly sha: string
}
interface TagsPage {
  readonly tags: ReadonlyArray<Tag>
  readonly nextCursor: string | undefined
  readonly bytesRead: number
}
```

- A `ref` is a branch, a tag or a commit SHA, and defaults to the repository's
  default branch.
- `listBranches` and `listTags` send only the options given; Code Storage's
  `limit` defaults to 20. A branch's `sha` is its head commit, Code Storage's
  `head_sha`.
- `listFiles` sends only the options given. Code Storage's `limit` defaults to
  1,000 and allows up to 5,000. `paths` lists blobs only; `entries` also has
  trees, symlinks and submodules, with `type` and git's six-digit `mode`.
- When a listing advertises another page, it must supply a cursor different
  from the one requested. Empty pages can advance.
- Commit IDs, parent IDs, branch heads and tag targets must be nonzero
  lowercase hexadecimal Git IDs of 40 or 64 digits. A branch creation
  response may omit `commit_sha`. Commit and branch timestamps include a
  calendar date, time with seconds and a UTC designator or numeric offset.
- Both file methods require a complete HTTP 200 response without
  `Content-Range`. A partial response fails with `invalid_response`.
  For uncompressed responses, a declared length above `maxBytes` makes
  `readFile` fail `too_large` with `size` before reading the body.
  A clean EOF with a different byte count from the declared length fails
  either file method with `invalid_response`.
  For encoded responses the declared length describes the wire bytes.
  `readFile` enforces the limit on delivered chunks and reports `too_large`
  without `size` when they exceed it.
- `bytesRead` is the size of a page's answer in bytes; a file's is
  `bytes.length`. Code Storage bills outbound transfer and reports no usage
  through its API, so a host that keeps a spend budget adds these up itself.

### `CodeStorage.CodeStorageError` and `CodeStorage.isTransient`

```ts
class CodeStorageError extends Schema.TaggedError<CodeStorageError>()("@smthrs/effect-code-storage/CodeStorageError", {
  operation: "configure" | "createRepo" | "deleteRepo" | "pullUpstream" | "listFiles" | "readFile" | "listCommits" | "listBranches" | "listTags" | "createBranch",
  code: string,
  status?: number,
  retryAfterMillis?: number,
  size?: number,
  unknownCode?: string
})
const isTransient: (error: CodeStorageError) => boolean
```

- **`code`** comes from one of three places:
  - Code Storage's own code, when its problem body carries one the docs list,
    such as `sync_in_progress`, `repository_not_found` or
    `insufficient_scope`.
  - The status's generic code otherwise, such as `bad_request`, `not_found`,
    `rate_limited` or `service_unavailable`. That includes a code the docs
    don't list, which they say to treat as the status's generic code. On a
    status with no generic code in the docs' table, the server's code stands
    (the docs define it as that status's text in snake_case), or
    `http_<status>` without one.
  - One of the client's own:
    - `transport`: no answer, or a body that broke off;
    - `invalid_response` covers JSON over 8 MiB, malformed UTF-8 or JSON,
      invalid metadata, a missing or repeated continuation cursor and partial file responses.
    - `redirect` indicates a 3xx answer or opaque redirect (status 0).
    - `too_large`;
    - `invalid_argument`: a malformed repository name (an unpaired surrogate,
      or an empty, `.` or `..` segment) or invalid `readFile` `maxBytes` (not
      a finite, non-negative safe integer);
    - `invalid_key`.
- **`retryAfterMillis`** is the server's `Retry-After` in milliseconds, from
  delta-seconds or an HTTP date. For a retry, `@smthrs/flow`'s `RetryPolicy`
  takes the larger of its backoff and the hint, then caps the delay at
  `maxMs` and the remaining `expirationMs`. A zero hint leaves backoff intact.
  To honor a server minimum, both limits must allow that delay.
- **`unknownCode`** is the undocumented code that `code` replaced, kept for
  diagnosis. Branch on `code`, never on `unknownCode`.
- **`message`** is `Code Storage <operation> failed: <code> (<status>)`, or
  `(<status>, unknown code <unknownCode>)`. It holds no server text: a code
  is used only when it is a snake_case identifier.
- **`isTransient`** is true for `transport`, `request_timeout`,
  `rate_limited`, `sync_in_progress`, `repository_thawing`,
  `authentication_unavailable` and HTTP 500, 502, 503 and 504.

### `CodeStorage.requests`

```ts
const requests: Metric.Counter<number>
```

`code_storage_requests` records one count per call by `operation` and `outcome` (`ok`, `defect`, `interrupted`, or the failure's code).
For `streamFile`, `readFile/ok` means the stream has been opened.

### `CodeStorage.fileTransfers`

```ts
const fileTransfers: Metric.Counter<number>
```

When consumption of a file stream ends, `code_storage_file_transfers` counts
its `outcome` as `ok` on completion, `transport` on body failure,
`invalid_response` on a length mismatch or `cancelled` on early stop.
This count and streamed byte counts use the registry that opened
the file, even when another context reads it.

### `CodeStorage.bytesRead`

```ts
const bytesRead: Metric.Counter<number>
```

`code_storage_bytes_read`: response body bytes received, by `operation`, counted as each chunk arrives. It includes an error's problem body and a body cut at its cap or broken off. A file refused by its declared size counts nothing. It is the proxy for Code Storage's outbound transfer charge.

### `CodeStorage.Operation`

```ts
type Operation =
  | "configure"
  | "createRepo"
  | "deleteRepo"
  | "pullUpstream"
  | "listFiles"
  | "readFile"
  | "listCommits"
  | "listBranches"
  | "listTags"
  | "createBranch"
```

## `GitRemote`

### `GitRemote.head`

```ts
const head: (remote: string | Upstream) => Effect.Effect<Head, GitRemoteError, HttpClient.HttpClient>
interface Head {
  readonly sha: string
  readonly branch: string | undefined
}
```

- **What it reads:** the HEAD of the git remote at `remote`, such as
  `https://github.com/octocat/Spoon-Knife.git`. It sends
  `GET <remote>/info/refs?service=git-upload-pack` with no credential, or, for
  an `Upstream`, with its credential.
- **How much it reads:** only the start of the answer, up to the first ref
  line, and never more than 64 KiB. An answer whose first ref line doesn't
  arrive inside 64 KiB fails `too_large`.
- **`branch`:** the target of `symref=HEAD:refs/heads/<branch>`, or
  `undefined` when HEAD is detached. Any name git allows reads back exactly,
  `日本語` and emoji included: packets are framed by their byte lengths, and
  each one is decoded only once it is whole.
- **`sha`:** a SHA-1 or a SHA-256 commit id.

### `GitRemote.Upstream` and `GitRemote.ref`

```ts
interface Upstream {
  readonly url: string
  readonly authorization?: Redacted.Redacted<string> | undefined
}
const ref: (upstream: Upstream, branch: string) => Effect.Effect<string, GitRemoteError, HttpClient.HttpClient>
```

- **`Upstream`:** a remote's smart HTTP base and the `Authorization` value the
  host adds to every request it sends there.
- **`ref`:** the commit `refs/heads/<branch>` points at. It asks git protocol
  v2's `ls-refs` for that ref (`POST <url>/git-upload-pack`, `Git-Protocol:
  version=2`, `ref-prefix refs/heads/<branch>`) with the credential, so a
  remote with many pull request refs answers in one line. It reads the answer
  one packet at a time as it arrives and stops at the branch's line, or at the
  flush that ends the answer, when the remote has no such branch
  (`ref_not_found`). Reading costs time linear in the answer however the
  network cuts it, and stops at 1 MiB: an answer that reaches that cap before
  the branch's line or the flush fails `too_large`. A branch whose
  `ref-prefix` line passes git's largest pkt-line (65,520 bytes, so a branch
  over 65,493 UTF-8 bytes) fails `invalid_argument` and sends nothing.
- Both Git readers expect HTTP 200 and the exact upload-pack media type,
  ignoring case and media type parameters. Discovery requires the exact
  upload-pack service line. A null object ID in a ref listing is invalid.
- **Redirects** with a credential are never followed. A 3xx or opaque
  redirect (status 0) is `unavailable`. `head` of a plain URL, with no credential, leaves
  redirects to the transport, as `git clone` follows a renamed repository.

### `GitRemote.GitRemoteError`

```ts
class GitRemoteError extends Schema.TaggedError<GitRemoteError>()("@smthrs/effect-code-storage/GitRemoteError", {
  code:
    | "not_found"
    | "empty"
    | "ref_not_found"
    | "unavailable"
    | "transport"
    | "too_large"
    | "invalid_response"
    | "invalid_argument",
  status?: number
})
```

| `code`             | Meaning                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `not_found`        | The remote answered 401, 403 or 404. That is how GitHub answers for a repository that is missing or private |
| `empty`            | The remote has no HEAD: no commits, or refs but no HEAD                                                     |
| `ref_not_found`    | `ref` only: the remote has no such branch                                                                   |
| `unavailable`      | Any other failing status, in `status`                                                                       |
| `transport`        | No answer, or the answer broke off                                                                          |
| `too_large`        | The answer reached the read's cap (64 KiB for `head`, 1 MiB for `ref`) before it said what was asked        |
| `invalid_response` | Not an upload-pack advertisement or `ls-refs` answer, malformed, or a line it needed isn't UTF-8            |
| `invalid_argument` | `ref` only: the branch is too long for one pkt-line. Nothing is sent                                        |

### `GitRemote.requests`

```ts
const requests: Metric.Counter<number>
```

`git_remote_requests`: one count per `head` or `ref`, by `outcome` (`ok`, `defect`, `interrupted`, or the failure's code). Each call is also one span, `GitRemote.head` or `GitRemote.ref`, with the attribute `git.remote`.

## `GitProxy`

### `GitProxy.uploadPack`

```ts
type Source = "proxy" | "upstream"

interface Observation {
  readonly service: Service | "refused"
  readonly source: Source
  readonly outcome: string
  readonly status: number
}

interface UploadPackOptions {
  readonly onResponse?: ((observation: Observation) => void) | undefined
}

const uploadPack: (
  request: HttpServerRequest.HttpServerRequest,
  upstream: GitRemote.Upstream,
  branch?: string,
  options?: UploadPackOptions
) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpClient.HttpClient>
```

- **What it admits:** `GET <path>/info/refs?service=git-upload-pack` and
  `POST <path>/git-upload-pack`, whatever `<path>` is. Additional query
  parameters are refused. Anything else is 403 and
  nothing is sent.
- **What it sends:** the same request to `upstream.url`, with only the guest's
  `Content-Type`, `Content-Encoding`, `Accept` and `Git-Protocol` headers and
  the upstream's `Authorization`. The request body streams through.
- **What it answers:** the upstream's status and body, with only its
  `Content-Type` and `Cache-Control`. It asks for `Accept-Encoding: identity`
  and never passes `Content-Encoding` on: the host's `fetch` decodes a
  compressed answer (GitHub gzips `info/refs`). No answer is 502.
- **Redirects:** it never follows one, which would carry the credential to an
  origin the host never chose. An upstream that answers 3xx is a bodyless 502
  to the guest.
- **Observations:** when `options.onResponse` is passed, `uploadPack` reports a
  bounded `{ service, source, outcome, status }` receipt immediately before
  returning response headers (for proxy refusals/errors or upstream responses),
  never leaking URLs, paths, headers, bodies, or credentials. Observer errors
  are ignored.

### `GitProxy.classify`

```ts
type Service = "info-refs" | "upload-pack"
const classify: (method: string, url: string) => Service | undefined
```

Which service a request asks for, or `undefined` when `uploadPack` refuses it.

### `GitProxy.requests`

```ts
const requests: Metric.Counter<number>
```

`git_proxy_requests`: one count per request, by `service` (`info-refs`,
`upload-pack` or `refused`) and `outcome` (`ok`, `refused`, the upstream's
status class such as `4xx`, `transport`, `unsupported_format` for a scoped SHA-256 tip,
`redirect` for a redirect it refused to follow, or `broken` for an answer that broke off), counted once the answer's
body has ended. The count and the log line run with the request's services,
whichever services the server streams the body with. Each request is also one span,
`GitProxy.uploadPack`, annotated with `git.proxy.service` and
`http.response.status_code` before the headers are returned. The span ends at
the headers; one log line, `git.proxy`, records the service, outcome, status and
duration through the end of the body.

### Ref namespaces

`RefNamespace` is `"default" | "ephemeral"`. `ListBranchesOptions` extends
`ListRefsOptions` with optional `namespace`. `ListFilesOptions`,
`ReadFileOptions`, and `ListCommitsOptions` also accept `namespace`.
`CreateBranchOptions.namespace` selects the destination and `fromNamespace`
selects the source. Omitted options use the default namespace. `force` maps to
the provider's `force` ("Allow non-fast-forward updates when recreating an
existing named branch"): Smithers moves a conversation's ephemeral ref to the
commit its published GitHub branch reached this way.

The [provider OpenAPI](https://code.storage/docs/openapi.json) maps these to
`ephemeral` on reads, `base_is_ephemeral` and `target_is_ephemeral` on create.
`gitRemote(repo, "ephemeral")` appends `+ephemeral` before `.git` after encoding
the repository path; signing still scopes the token to `repo`.

### Branch-scoped sandbox access

Pass `branch` to `GitProxy.uploadPack(request, upstream, branch)` when a
namespace contains refs with different access policies. Discovery synthesizes
only HEAD and `refs/heads/<branch>`; even a protocol-v2 discovery request
receives a valid protocol-v0 advertisement. No upstream ref list or capability
list reaches the guest. The namespace remains part of the host's `upstream`.

Scoped access uses Git's default SHA-1 format. A 64-digit tip returns 502
before the proxy advertises a branch or forwards a pack request. The proxy
does not negotiate SHA-256 with the upstream.

Scoped upload-pack accepts protocol-v0 pkt-lines with or without a terminal
LF on each text packet, uncompressed or with
`Content-Encoding: gzip` or `x-gzip`. The 1 MiB limit applies to the decoded
bytes; malformed gzip and larger decoded bodies return 403.
Every want must equal the selected branch's current tip. Have lines are
removed, preventing private-object ACK probes; side-band-64k and ofs-delta are
the only accepted capabilities. Unknown commands, v2 command bodies, malformed frames,
trailing bytes, shallow/filter requests and unsupported content encodings return 403.
The proxy therefore supports complete clone/fetch, with potentially larger
packs; shallow and partial clones are unsupported. A failed host ref lookup
returns 502, and an invalid branch name is refused before any upstream call.
