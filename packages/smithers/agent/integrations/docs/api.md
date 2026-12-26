---
title: "API reference"
description: "Every public export of @smthrs/integrations: signatures, behavior, and errors, for the Core, GitHub and Telegram namespaces."
---

The package exports `Core`, `GitHub` and `Telegram` from `@smthrs/integrations`,
`@smthrs/integrations/core`, `@smthrs/integrations/github`, and
`@smthrs/integrations/telegram`.
`Environment` is available through `@smthrs/integrations/Environment`.

Conventions worth knowing before the signatures:

- Clients are Effect services. Each has a tag (for example `GitHubClient`), a
  `make` constructor for direct use, and a `layer` for composition.
- Everything that speaks HTTP (`GitHubClient`, `Proxy`, `OAuthToken`, `Telegram.Source`) takes
  Effect's `HttpClient` from context. Provide `FetchHttpClient.layer` from
  `effect/http`, or, in a test, a client of your own that injects a transport
  fault. None of them follows a redirect: each sets the fetch transport's
  `redirect` to `"manual"` and sends no `b3` or `traceparent` header. Do not
  hand them a client wrapped in `HttpClient.followRedirects`.
- GitHub client calls fail with `Core.IntegrationError`. GitHub actions
  report the two cases of [`Core.ActionFailure.Failure`](#coreactionfailure).
- Plan-time helpers validate their arguments by throwing, the way an ordinary
  constructor does. Those throws are `SmithersError` values with codes such
  as `INVALID_INPUT`, or an `IntegrationError`, and they mean the caller has
  a bug to fix rather than a failure to journal. See
  [the errors API](../../../../errors/docs/api.md) for `SmithersError`.
- Explicit configuration wins over the environment, and a passed `env` record
  replaces the ambient environment rather than layering over it.

## Example

```ts
import { GitHub } from "@smthrs/integrations"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"

const comment = Effect.gen(function*() {
  const client = yield* GitHub.GitHubClient.make({})
  return yield* client.request("POST", "/repos/OWNER/REPO/issues/1/comments", { body: "Triaged." })
})

await Effect.runPromise(comment.pipe(Effect.provide(FetchHttpClient.layer)))
```

## Core

The service-agnostic pieces every provider builds on, exported as `Core`.

### Core.Signature

Constant-time HMAC-SHA256 verification, the check every webhook source uses.
The HMAC is WebCrypto's, so computing and verifying are Effects. A host
without WebCrypto, such as an insecure browser context, is a defect.

| Export                    | Signature                                                           | Notes                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `verifySignature`         | `(options: VerifyOptions) => Effect<boolean>`                       | Accepts GitHub's `sha256=<hex>`, a bare hex digest, and a base64 digest. Succeeds with `false`, never fails, for a missing signature, an empty secret, a wrong prefix, or an undecodable digest. |
| `constantTimeEqual`       | `(left: Uint8Array, right: Uint8Array) => boolean`                  | Always scans the longer input and folds the length difference into the result, so a mismatch leaks nothing through timing.                                                                       |
| `computeHmacSha256Hex`    | `(payload: string \| Uint8Array, secret: string) => Effect<string>` | The lowercase hex digest, for signing test deliveries.                                                                                                                                           |
| `GITHUB_SIGNATURE_PREFIX` | `"sha256="`                                                         | The prefix GitHub puts in front of its hex digest.                                                                                                                                               |

`VerifyOptions` fields: `payload` (the exact bytes the provider signed, never
a re-serialized copy), `secret`, `signature` (nullable), and an optional
`prefix` that is required and stripped before decoding. Omit `prefix` to
strip an optional `sha256=` and otherwise accept a bare digest.

### Core.Channel

The binding between a provider webhook and a `@smthrs/control` `Channel`.
[How adapters sit on the control plane](./concepts/control-plane.md) explains
the contract. Decoder warnings contain only the channel and failure category;
raw exceptions and schema issues never enter logs.

| Export             | Signature                                                                           | Notes                                                                                                                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make`             | `(config: Config) => Channel`                                                       | Builds the control-plane channel for one provider webhook. A delivery whose signature does not verify fails `Unauthorized` before the decoder or `Control` is reached; the decoder's output is validated against `Core.ExternalEvent` before it leaves the channel. |
| `constantSecret`   | `(secret: Redacted<string>) => SecretResolver`                                      | Always answers with one secret, for a single-tenant deployment.                                                                                                                                                                                                     |
| `credentialSecret` | `(credentials: Credential) => SecretResolver`                                       | Resolves through the control plane's credential store.                                                                                                                                                                                                              |
| `startFlow`        | `(flowId: FlowId) => (event: ExternalEvent) => Effect<InboundResult, InvalidInput>` | A route that starts `flowId` with the event as its input.                                                                                                                                                                                                           |
| `signalRun`        | `(runId: RunId) => (event: ExternalEvent) => Effect<InboundResult, InvalidInput>`   | A route that signals `runId` with the event's signal name and payload.                                                                                                                                                                                              |
| `fromSource`       | `(config: SourceConfig) => SourceDoor`                                              | Builds the control-plane door for one polling source. Its channel refuses every delivery that did not come through the door's own `ingest` as `Unauthorized`; see [Polling source](./guides/polling-source.md).                                                     |
| `signedBodyKey`    | `(body: Uint8Array) => Effect<string>`                                              | The idempotency key for a signed webhook delivery: the SHA-256 of the signed body. Never key on a delivery id header: it is not signed, so a captured delivery resent under a new id would run twice.                                                               |

`Config` fields: `name` (the name `Channels.register` and `Channels.ingest`
address the channel by), `credential` (the journal-safe `CredentialRef`),
`secret` (a `SecretResolver`), optional `fingerprintHeaders` (non-secret
headers whose values affect the decoded event), `verify`, `decode`, `route`,
and an optional `project` that defaults to a no-op projection posting
nothing. `verify` is `(raw, secret) => boolean | Effect<boolean, unknown>`,
so it can return `Core.Signature.verifySignature(...)` directly. Only `true`
verifies; a throw, a failure or a defect refuses the delivery.

`SecretResolver` is
`(credential: Redacted<CredentialRef>) => Effect<Redacted<string>, Unauthorized>`.

`SourceConfig` fields: `name`, `route`, and an optional `project` that
defaults to the same no-op projection. `SourceDoor` has three members.
`channel` is what `Channels.register` takes, once, at host startup.
`ingest(event)` is `Effect<Receipt, IntegrationError, Channels>`: it routes one
`Core.ExternalEvent` through `Channels.ingest` under the event's `dedupeKey`,
with `receivedAtMs` left out of the delivered bytes, so an event polled again
answers `AlreadyApplied`. `handle(events)` is
`Effect<void, IntegrationError, Channels>`, the `onBatch` of
`Core.Source.runWithCursor`: it routes the batch in order and fails
`delivery-failed` at the first `Parked` or `Conflict` receipt.

### Core.ExternalEvent

The normalized event every source produces. Fields: `source` (the channel
or polling source id, defaulting to the provider name), `eventName`
(refined to a name `SignalName.eventName` could build), `correlationId`
(string or `null`), `payload` (JSON), `dedupeKey`, and `receivedAtMs`.

| Export          | Signature                                   | Notes                                                                                                                   |
| --------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `ExternalEvent` | `Schema.Struct<...>`                        | The schema and its inferred type.                                                                                       |
| `decode`        | `(value: unknown) => Effect<ExternalEvent>` | Decodes an unknown value; fails with a schema issue. Sources run their own output through this at the ingress boundary. |

### Core.SignalName

The reserved `integration:` namespace and the mapping onto control-plane
signals and notifications.

| Export                      | Signature                                                              | Notes                                                                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventName`                 | `(service: string, event: string) => string`                           | Builds `integration:<service>:<event>`. The event segment may contain dots (`pull_request.opened`); neither segment may contain `:`. Both are trimmed. Throws `SmithersError` `INVALID_INPUT` for an empty or colon-bearing segment.                |
| `parse`                     | `(name: string) => { service: string; event: string } \| null`         | Splits a name back into its parts. A name `eventName` could not have produced parses as `null`.                                                                                                                                                     |
| `receivedBy`                | `(service: string) => string`                                          | The attribution stamped on a delivered signal: `integration:<service>`. Throws `INVALID_INPUT` for an empty or colon-bearing service.                                                                                                               |
| `toSignalPayload`           | `(event: ExternalEvent) => SignalPayload`                              | The control-plane signal: name plus payload.                                                                                                                                                                                                        |
| `toNotification`            | `(event: ExternalEvent, options: NotificationOptions) => Notification` | A queued `system-event` that coalesces on `<eventName>:<correlationId>` when a correlation ID exists. Uncorrelated events have no coalescing key. `options.id` defaults to the event's dedupe key; `targetLineageId` and `provenance` are required. |
| `isSegment`                 | `(value: unknown) => value is string`                                  | The one refinement constructor and parser agree on.                                                                                                                                                                                                 |
| `isEventName`               | `(value: unknown) => value is string`                                  | Whether `parse` accepts the value.                                                                                                                                                                                                                  |
| `isIntegrationSignalName`   | `(name: unknown) => name is string`                                    | Whether the name carries the reserved prefix.                                                                                                                                                                                                       |
| `INTEGRATION_SIGNAL_PREFIX` | `"integration:"`                                                       | A workflow's own signals must not use it.                                                                                                                                                                                                           |

### Core.CursorStore

Durable cursor persistence for polling sources, deliberately limited to `get`
and `set`. The contract is ordering: a proposed cursor is committed after the
batch it acknowledges has been handled.

| Export        | Signature                               | Notes                                                                                                                      |
| ------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `CursorStore` | service tag and interface               | `get(sourceId): Effect<string \| null, IntegrationError>`; `set(sourceId, cursor): Effect<void, IntegrationError>`.        |
| `makeMemory`  | `Effect<CursorStore>`                   | Cursors live as long as the process.                                                                                       |
| `layerMemory` | `Layer<CursorStore>`                    | The in-memory store as a layer.                                                                                            |
| `makeSql`     | `Effect<CursorStore, never, SqlClient>` | Over the control database's `smithers_integration_cursors` table. Requires the migration in `Core.Migrations` to have run. |
| `layerSql`    | `Layer<CursorStore, never, SqlClient>`  | The SQL store as a layer.                                                                                                  |

### Core.Migrations

The integration tables' schema migrations: the polling cursor table, then the
source record store's tables. They run through
[the database API](../../../flows/database/docs/api.md)'s migration ladder in block `8000`, after
control (`6000`) and memory (`7000`). Compose `Core.Migrations.set` with the
other sets installed in a shared control database, or use it on its own for
a separate cursor database. The same composition can reopen the database
without resetting its cursor.

| Export  | Signature           | Notes                                                                                                                                               |
| ------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set`   | `MigrationSet`      | Namespace `integrations`: `0001_integration_cursors`, `0002_integration_records`, `0003_integration_records_swept`, `0004_integration_checkpoints`. |
| `run`   | `Effect<void, ...>` | Applies the set.                                                                                                                                    |
| `layer` | `Layer<never, ...>` | Runs `run` once as a layer.                                                                                                                         |

### Core.IntegrationError

The normalized provider-error vocabulary. Details are provider-safe by
construction: no constructor in this package puts a token, an API key, or a
webhook secret into `details`.

`new IntegrationError(reason, message, details?, { cause? }?)` extends
`SmithersError` with code `INTEGRATION_ERROR` and carries the
machine-readable `reason`.

| Reason                | Raised when                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid-config`      | A declaration, option, or stored cursor is unusable.                                                                                                                                                                                 |
| `invalid-signature`   | A webhook signature did not verify.                                                                                                                                                                                                  |
| `decode-failed`       | A payload or response could not be read as expected.                                                                                                                                                                                 |
| `poll-failed`         | A polling source's request failed.                                                                                                                                                                                                   |
| `delivery-failed`     | An API call failed. `details.retryable` says whether another attempt is worth making, `details.retryAfterMillis` how long the server asked to wait first, and `details.outcomeUnknown` that the write may already have been applied. |
| `credentials-missing` | A required credential was not configured.                                                                                                                                                                                            |
| `permission-denied`   | The credential lacks the scope the operation needs.                                                                                                                                                                                  |
| `listener-conflict`   | An unowned hook holds a declared callback URL, or a reconcile apply lock is held.                                                                                                                                                    |
| `rate-limited`        | A rate limiter refused to wait for the budget. Nothing was sent; `details.retryAt` is the instant to retry.                                                                                                                          |

| Export               | Signature                                       | Notes                                                                           |
| -------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `reasons`            | `readonly Reason[]`                             | Every classification, in one runtime list.                                      |
| `isReason`           | `(value: unknown) => value is Reason`           | Whether a value is a classification this build can encode.                      |
| `isIntegrationError` | `(error: unknown) => error is IntegrationError` | Guarded against cross-instance forgeries and throwing getters.                  |
| `isRetryable`        | `(error: unknown) => boolean`                   | True when the error is an `IntegrationError` with `details.retryable === true`. |
| `toUnauthorized`     | `(error: IntegrationError) => Unauthorized`     | Maps onto the control plane's `Unauthorized`. Only the summary crosses.         |
| `toInvalidInput`     | `(error: IntegrationError) => InvalidInput`     | Maps onto the control plane's `InvalidInput`.                                   |

### Core.ActionFailure

The failure a durable action journals: the schema form of `IntegrationError`.
[Durable actions](./concepts/durable-actions.md) explains why a schema and
not the class, and why it comes in two tags.

| Export                        | Signature                                                             | Notes                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Failure`                     | schema, `IntegrationFailure \| RetryableIntegrationFailure`           | What an integration action declares as its `error`.                                                                                                                                                                                                                                                                                                                                                       |
| `IntegrationFailure`          | `Schema.TaggedError`, tag `/integrations/IntegrationFailure`          | A failure another attempt cannot clear. Fields: `reason`, `message`, `retryable`, optional `outcomeUnknown`, optional `deliveredMessageIds`, optional `retryAfterMillis`.                                                                                                                                                                                                                                 |
| `RetryableIntegrationFailure` | `Schema.TaggedError`, tag `/integrations/RetryableIntegrationFailure` | A failure another attempt may clear, with the same fields. `retryAfterMillis` is the server's wait, which the engine's `RetryPolicy.decide` reads instead of the policy's backoff.                                                                                                                                                                                                                        |
| `retryPolicy`                 | `RetryPolicy`                                                         | The retry for a step that calls this package's clients: at most three attempts, 0.5 s then 1 s apart or the server's `retryAfterMillis` up to a minute, never an `IntegrationFailure`. The clients never retry, so this is the only retry.                                                                                                                                                                |
| `integrationFailureTag`       | `"/integrations/IntegrationFailure"`                                  | The tag `retryPolicy` lists as non-retryable.                                                                                                                                                                                                                                                                                                                                                             |
| `fromIntegrationError`        | `(error: unknown, options?: ConversionOptions) => Failure`            | A retryable error becomes a `RetryableIntegrationFailure`; anything else an `IntegrationFailure`. With `reconciles: true`, for a step that reads before it writes, a lost write is retryable too. Total: anything that is not a well-formed `IntegrationError` converts to a non-retryable `delivery-failed` instead of throwing inside `Effect.mapError`. The message is capped at `MAX_MESSAGE_LENGTH`. |
| `toIntegrationError`          | `(failure: Failure) => IntegrationError`                              | Converts back to the class, preserving `retryable`, `outcomeUnknown`, `deliveredMessageIds`, and `retryAfterMillis` in `details`.                                                                                                                                                                                                                                                                         |
| `Reason`                      | schema                                                                | The classification as a schema, built from `IntegrationError.reasons`.                                                                                                                                                                                                                                                                                                                                    |
| `MessageId`                   | schema                                                                | A provider message id: a positive integer within the safe range.                                                                                                                                                                                                                                                                                                                                          |
| `isMessageId`                 | `(value: unknown) => value is number`                                 | The refinement `MessageId` applies.                                                                                                                                                                                                                                                                                                                                                                       |
| `RetryAfterMillis`            | schema                                                                | A server-named wait: a non-negative safe integer of milliseconds.                                                                                                                                                                                                                                                                                                                                         |
| `isRetryAfterMillis`          | `(value: unknown) => value is number`                                 | The refinement `RetryAfterMillis` applies.                                                                                                                                                                                                                                                                                                                                                                |
| `MAX_MESSAGE_LENGTH`          | `512`                                                                 | The longest provider text a failure persists.                                                                                                                                                                                                                                                                                                                                                             |

### Core.Pkce

RFC 7636 PKCE parameters for the GitHub OAuth apps, drawn and hashed with
WebCrypto. All three helpers return lazy Effects. Invalid arguments fail with
`TypeError` or `RangeError` during execution, so callers can recover through
Effect. Randomness is drawn afresh on each execution.

| Export                | Signature                                                            | Notes                                                                                          |
| --------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `createPkcePair`      | `(byteLength?: number) => Effect<PkcePair, TypeError \| RangeError>` | A fresh verifier with its S256 challenge, drawn each time the Effect runs.                     |
| `createCodeVerifier`  | `(byteLength?: number) => Effect<string, TypeError \| RangeError>`   | 32 to 96 bytes of entropy, producing the 43 to 128 characters RFC 7636 allows. Defaults to 32. |
| `deriveCodeChallenge` | `(codeVerifier: string) => Effect<string, TypeError \| RangeError>`  | Base64url of the verifier's SHA-256, unpadded.                                                 |

`PkcePair` fields: `codeVerifier`, `codeChallenge`, and
`codeChallengeMethod: "S256"`.

### Core.AuthorizationUrl

The RFC 6749 authorization-code request URL, with PKCE.

| Export                  | Signature                                   | Notes                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildAuthorizationUrl` | `(request: AuthorizationRequest) => string` | Throws `TypeError` for a non-HTTPS endpoint (except HTTP loopback), an empty required field, or an `extraParams` key in `RESERVED_PARAMS`. `response_type` stays overridable through `extraParams`. |
| `RESERVED_PARAMS`       | `readonly string[]`                         | `client_id`, `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`: the CSRF and PKCE bindings the builder validates.                                                                  |

`AuthorizationRequest` fields: `authorizationEndpoint` (absolute HTTPS URL, allowing HTTP only for
`localhost`, IPv4 loopback and `[::1]`; its own query parameters survive), `clientId`, `redirectUri`,
`state`, `codeChallenge`, optional `scope` (a string, or scopes to
space-join; omitted when empty), optional `codeChallengeMethod` (defaults to
`S256`), and optional `extraParams` applied after the standard parameters.

### Core.JsonPath

Dot-path reads over decoded provider payloads, used by the decoders instead
of type assertions.

| Export         | Signature                                                | Notes                                                                                                        |
| -------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `readJsonPath` | `(value: unknown, path?: string \| null) => unknown`     | Only own properties are read; arrays count as non-objects; an empty or absent path returns the value itself. |
| `readString`   | `(value: unknown, path: string) => string \| undefined`  | The value when it is a non-empty string.                                                                     |
| `readInteger`  | `(value: unknown, path: string) => number \| undefined`  | The value when it is an integer.                                                                             |
| `readHeader`   | `(raw: HasHeaders, name: string) => string \| undefined` | Case-insensitive header lookup over a transport-neutral record.                                              |

`HasHeaders` is anything with `headers` in the `RawInbound` shape.

### Core.AccessToken

Where a client gets its bearer token. `AccessTokenSource` has `token`
(`Effect<Redacted<string>, IntegrationError>`) and `invalidate`, which drops a
cached token after the provider refused it. `fixed(token)` always answers the
same token.

### Core.OAuthToken

Short-lived OAuth access tokens minted from a stored refresh token, behind an
`AccessTokenSource`. `tokenUrl` requires HTTPS, except on loopback; non-loopback HTTP fails `invalid-config`
before any credentials are sent. `make(options)` is an
`Effect<AccessTokenSource, IntegrationError, HttpClient>` that fails
`invalid-config` or `credentials-missing` for a bad endpoint or bound. The
source caches a token until `skew` before it expires and refreshes on demand;
a rotated refresh token is written back through the `RefreshTokenStore`
(`memoryStore`, or `credentialStore(credentials, reference)` over the control
plane's credential boundary with a compare-and-set). A write that fails or
is interrupted keeps the rotation and the minted access token: the call fails
with the store's error, and every later `token` writes the rotation first, so
the retired refresh token is never presented again. `exchangeCode` completes
an authorization-code grant as an `Effect<Grant, IntegrationError, HttpClient>`.
`exchangeRefreshToken` presents one refresh token once and returns the whole
`Grant`, rotation included, for a host that stores refresh tokens itself, such
as one per signed-in person; a lost answer reports `outcomeUnknown`, because
GitHub's refresh tokens are single-use. No token request is ever repeated: a
429, and a 5xx or lost connection on a refresh that may be presented again,
fail `retryable` with the server's `Retry-After` as `retryAfterMillis`, for the
retry policy of the step that asked. When another source sharing the stored
refresh token rotated it first, the refused source fails `retryable`
`permission-denied`, with `retryAfterMillis: 0` when the stored token has
already changed and `ROTATION_SETTLE_MS` (500) when it may still be
persisting; the next attempt presents the stored token. A redirect from the token endpoint fails with
its status and the form never leaves for its `Location`. An OAuth error body is
a refusal whatever the status, since GitHub answers one with `200 OK`.
`reasonForOAuthError` maps an OAuth error code, GitHub's
`bad_verification_code`, `bad_refresh_token`, `incorrect_client_credentials`
and `redirect_uri_mismatch` included, to an `IntegrationError` reason.

### Core.Connection

A configured provider connection as journal-safe data: `id`, `provider`,
`label`, `credential` (a `CredentialReference`, never the secret), the granted
`scopes`, `personal`, `containers`, and an optional `apiBaseUrl`.

| Export              | Signature                                                                                           | Notes                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `Connection`        | schema                                                                                              | `decode` decodes an unknown value.                                                                                                 |
| `ANY_CONTAINER`     | `"*"`                                                                                               | Allows every container. An empty list allows none.                                                                                 |
| `containersAllowed` | `(connection, container: string) => boolean`                                                        | Whether the connection lists the container or `*`.                                                                                 |
| `personalPolicy`    | `({ personalPrincipals, shared? }) => Authorize`                                                    | Fail-closed host policy: a personal connection only for the named principals.                                                      |
| `resolveSecret`     | `({ credentials, connection, principal, authorize }) => Effect<Redacted<string>, IntegrationError>` | Asks `authorize` first, then the broker. A refusal is `permission-denied`; missing or unopenable storage is `credentials-missing`. |

### Core.SourceRecord, Core.SourceStore, Core.Source, Core.Sync

Retrieved provider objects as versioned, access-scoped records, and the
driver that keeps them current.

- `SourceRecord`: the record schema (identity, `access` scope and containers,
  `thread`, author, text, payload, version, deletion) with `compare`,
  `supersedes`, `tombstone`, and `reference`.
- `SourceStore`: `layerMemory` and `layerSql` (requires `Core.Migrations`).
  `commit` applies a page and advances its cursor atomically. Both built-in
  stores implement `Core.SourceStore.CheckpointedSourceStore`. When calling
  `commit` directly, pass the result of `checkpoint(connectionId, stream)`
  from before the fetch as `expected` to reject a delayed page.
  Sync cursors now live on stream rows. Migration 8004
  moves matching legacy keys to their registered streams. If two
  adapters already shared a key, verify both positions before resuming
  because only the last value survived.
  The store tracks the latest observation separately so seeing identical
  content again preserves existing references. Deletion and revocation
  purge content. `retrieve` enforces grants and `validate` checks references.
- `Sync.runSync({ adapter, maxPages })` refuses revoked connections. A
  completed `reset` listing tombstones omitted records.
  GitHub sync restarts a numbered boundary if the page size changes or the
  preceding page moves.
  - **Existing custom stores** can keep implementing `SourceStore` without
    `checkpoint`. The driver reads `cursor(connectionId, stream)` once per run
    and commits the original page shape without an `expected` field. Serialize
    writers for each connection and stream across all processes. Overlapping
    runs can move the cursor backwards or sweep records from a newer listing.
  - **To support concurrent syncs**, implement `checkpoint` to read the cursor
    and revision together. The driver reads it once per run and supplies
    `expected` on every page. In the same transaction as the page, reject a
    mismatch in either field before making any changes and increment the
    revision by one on every successful commit. A null page cursor keeps the
    prior cursor. Even an unchanged cursor needs a new revision. Checkpoint
    and commit failures propagate without a fallback to unchecked writes.
- `Channel.fromSource` sorts nested payload keys and keeps array order. A
  replay in the original order can match an older receipt. If the original
  order is lost, the stored fingerprint alone cannot establish equality.
- `Source.runWithCursor(sourceId, poll, onBatch, options)`: runs inside a flow
  implementation with `RunContext`. It journals poll results, handler receipts
  and cursor commits separately, committing only after the handler succeeds.
  `options.intervalMs` defaults to 250 and uses the durable clock;
  `options.maxTurns` optionally bounds the run. The former `schedule` option
  and `DEFAULT_SCHEDULE` are removed. Callbacks fail with `IntegrationError`,
  encoded by `ActionFailure.Failure`; arbitrary unencodable errors are not a
  durable contract. Use a persistent cursor store and durable host in production,
  with one active driver per source and one call per source per execution.
  An enclosing orchestration action must be keyed for recovery. Handlers are
  unkeyed irreversible actions: an unfinished handler is not automatically
  retried, while a completed handler replays its receipt.
- `SourceRecord.compareVersion`: missing tokens sort first, then decimals by
  exact numeric value (code-unit spelling breaks numeric ties), then opaque
  tokens by code unit. This is transitive across mixed token classes.

## Environment

`@smthrs/integrations/Environment`: explicit access to the host's process
environment, the one place the package spells that decision.

| Export               | Signature                                             | Notes                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ambientEnvironment` | `() => Readonly<Record<string, string \| undefined>>` | Reads the ambient process environment, or `{}` on a host without one, such as a browser or a Worker without `nodejs_compat`. Callers that require account isolation pass an environment record explicitly instead. |

## GitHub

The GitHub surface, exported as `GitHub` or from `@smthrs/integrations/github`.

### GitHub.Config

Credential and endpoint resolution. Explicit configuration wins; what it
omits falls back to `env`, which defaults to the ambient environment.

`GitHubConfig` fields: `token` (falls back to `SMITHERS_GITHUB_TOKEN`, then
`GITHUB_TOKEN` only when omitted; an explicitly blank token suppresses
token authentication), `apiBaseUrl` (falls back to `SMITHERS_GITHUB_API_BASE_URL`,
default `https://api.github.com`; HTTPS is required except on loopback), and `requestTimeout` (defaults to 30
seconds). There is no retry budget: the client never repeats a request, and the
retry policy of the durable step that calls it is the only retry.

`requestTimeout` is the deadline for one request, covering the response
headers and the body read. A retry policy sees only attempts that end, so
without it a peer that answers and then trickles the body forever holds the
call open. It must be a finite, positive `Duration.Input`.

| Export                    | Signature                                               | Notes                                                        |
| ------------------------- | ------------------------------------------------------- | ------------------------------------------------------------ |
| `resolve`                 | `(config?: GitHubConfig, env?) => ResolvedGitHubConfig` | Explicit token wins, including blank; fallbacks are trimmed. |
| `DEFAULT_API_BASE_URL`    | `"https://api.github.com"`                              | The public REST endpoint.                                    |
| `DEFAULT_REQUEST_TIMEOUT` | `Duration.seconds(30)`                                  | The default per-request deadline.                            |

### GitHub.GitHubClient

The REST client. Retry classification, bounded pagination, and token hygiene:
the token reaches the `Authorization` header and nothing else, and every
request URL, including a `rel="next"` target, is pinned to the configured API
origin. A 3xx is not followed: it fails `delivery-failed` with its status, so
the token never reaches a `Location` host. Provider and transport errors redact the token and Authorization
header value from summaries, details, and retained cause messages before
construction. Raw upstream stacks and nested causes are discarded.

Service interface:

| Method     | Signature                                                                                                                                                                                                                                              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`  | `(method: RequestMethod, path: string, body?: unknown, options?: RequestOptions) => Effect<unknown, IntegrationError>`, or `<A>(method: RequestMethod, path: string, body: unknown, options: DecodedRequestOptions<A>) => Effect<A, IntegrationError>` | One REST call. Without a schema the result is the parsed JSON as `unknown`; a `schema` decodes it, fixes the result type, and fails `decode-failed` when the body does not match. A rate limit (a 429, or the 403 forms GitHub uses for a secondary limit) is never repeated: it fails `retryable` for every method, with the server's `Retry-After` or `x-ratelimit-reset`, capped at one minute, as `details.retryAfterMillis`. A 5xx or transport failure is `retryable` only for a read, with a 5xx's `Retry-After`; on a write it always reports `outcomeUnknown`; `retryUnsafeWrites` additionally permits retrying. The retry policy of the step that made the call decides whether there is another attempt. An unserializable body or an unparseable path fails `invalid-config` before any request. Interrupting the fiber aborts the request in flight. Each request also carries the configured `requestTimeout`; expiring aborts the exchange and fails `delivery-failed` with `timedOut: true`, and on a write with `outcomeUnknown: true`. |
| `paginate` | `(path: string, options?: { perPage?: number; maxPages?: number; withNext?: boolean; requireArray?: boolean }) => Effect<Page, IntegrationError>`                                                                                                      | Follows `Link: rel="next"` within the page budget. `requireArray` checks each page before flattening. `perPage` defaults to 100 and accepts 1 to 100; `maxPages` defaults to 10 and accepts 1 to 1000. A bound outside its range fails `invalid-config` before the first request. Running out of budget with a next link outstanding is reported as `truncated: true`, never as a short but complete answer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `count`    | `(path: string, options?: RequestOptions) => Effect<Count, IntegrationError>`                                                                                                                                                                          | One request for pages of one item (`per_page=1`): `total` is the `rel="last"` link's page, so a repository's branches, tags, commits or contributors are counted without walking them, and `first` is the first item as parsed JSON (`undefined` for an empty list). A successor without a numeric last page fails with `incomplete: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

| Export                | Signature                                                                             | Notes                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GitHubClient`        | service tag and interface                                                             |                                                                                                                                                                                                                                |
| `make`                | `(config?: GitHubConfig, env?) => Effect<GitHubClient, IntegrationError, HttpClient>` | Builds the client over the `HttpClient` in context. Fails `invalid-config` for an `apiBaseUrl` that is not a valid HTTPS URL (HTTP is allowed only on loopback) or a `requestTimeout` that is not a finite, positive duration. |
| `layer`               | `(config?: GitHubConfig, env?) => Layer<GitHubClient, IntegrationError, HttpClient>`  | The client as a layer. An invalid config fails the build with `invalid-config`.                                                                                                                                                |
| `isRateLimitResponse` | `(status: number, headers: Headers, body: unknown, path?: string) => boolean`         | Whether a response is GitHub telling the client to slow down.                                                                                                                                                                  |
| `retryAfterMs`        | `(headers: Headers, nowMs?: number) => number \| null`                                | The wait a rate limit asked for, from `Retry-After` or `x-ratelimit-reset`, capped at one minute.                                                                                                                              |
| `nextPageUrl`         | `(linkHeader: string \| null) => string \| null`                                      | The `rel="next"` URL in an RFC 5988 `Link` header.                                                                                                                                                                             |
| `lastPageNumber`      | `(linkHeader: string \| null) => number \| null`                                      | The `page` of the `rel="last"` URL in an RFC 5988 `Link` header; `null` without one or for a page that isn't a whole number.                                                                                                   |
| `UNSAFE_METHODS`      | `readonly RequestMethod[]`                                                            | `POST`, `PATCH`, `PUT`, `DELETE`: the verbs whose effect the server may already have applied when the answer is lost.                                                                                                          |
| `MAX_PER_PAGE`        | `100`                                                                                 | The largest `per_page` GitHub accepts.                                                                                                                                                                                         |
| `DEFAULT_MAX_PAGES`   | `10`                                                                                  | The default page budget.                                                                                                                                                                                                       |
| `MAX_PAGES_LIMIT`     | `1000`                                                                                | The largest accepted page budget.                                                                                                                                                                                              |
| `PROXY_RETRY_AT`      | `"x-smithers-retry-at"`                                                               | The header in which the GitHub proxy names when a refused request may be retried.                                                                                                                                              |
| `PROXY_REASON`        | `"x-smithers-rate-limit-reason"`                                                      | The header in which the GitHub proxy names why it refused.                                                                                                                                                                     |

A `429` that carries `PROXY_RETRY_AT` comes from the [GitHub proxy](#githubproxy),
which never sent the request to GitHub. The client fails `rate-limited` at once
with `details.retryAt` and does not repeat the call, because a retry before
that instant only waits again.

`RequestOptions` fields: `query` and `retryUnsafeWrites`.
`DecodedRequestOptions<A>` adds the required `schema`, whose type is the
request's result type: a caller cannot name a response type the client never
decoded. `Page` fields: `items` and `truncated`. `RequestMethod` is
`"GET" | "POST" | "PATCH" | "PUT" | "DELETE"`.

GraphQL rate-limit errors returned with HTTP 200 or 403 are classified before
schema decoding, retaining `Retry-After` and reset timing. A response carrying
partial mutation data is left to the action to reconcile. `/graphql` uses
`/api/graphql` for Enterprise REST bases ending in `/api/v3`.

### GitHub.AppAuth

A GitHub App's own authentication: the RS256 JWT and installation tokens,
through WebCrypto. The private key may be PKCS#1 PEM, as GitHub downloads it,
or PKCS#8 PEM, with newlines optionally escaped as `\n`. Every call goes
through a `GitHubClient` built with the JWT and an empty environment. Neither
the key, the JWT, nor a minted token appears in an error or a span attribute.

| Export                      | Signature                                                                        | Notes                                                                                                                                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `make`                      | `(credentials: AppCredentials) => Effect<AppAuth, IntegrationError, HttpClient>` | `AppCredentials`: `appId`, `privateKey: Redacted<string>`, `apiBaseUrl?`, `requestTimeout?`. A key that does not parse or import, or a bad `appId`, fails `invalid-config`.                                        |
| `layer`                     | `(credentials: AppCredentials) => Layer<AppAuth, IntegrationError, HttpClient>`  | Service tag `AppAuth` (`@smthrs/integrations/AppAuth`).                                                                                                                                                            |
| `AppAuth.jwt`               | `Effect<Redacted<string>, IntegrationError>`                                     | RS256; `iat` 60 s back, `exp` 9 minutes ahead, `iss` the app ID; time from the `Clock` service.                                                                                                                    |
| `AppAuth.installation`      | `(owner, repo) => Effect<{ id: number }, IntegrationError>`                      | `GET /repos/{owner}/{repo}/installation`. Not installed fails `delivery-failed`, `details.status` 404, not retryable.                                                                                              |
| `AppAuth.installationToken` | `(options) => Effect<InstallationToken, IntegrationError>`                       | `POST /app/installations/{id}/access_tokens`, narrowed by `repositories`, `repositoryIds` and `permissions`. `InstallationToken`: `token: Redacted<string>`, `expiresAt` (epoch ms). A lost answer is `retryable`. |
| `importPrivateKey`          | `(pem: Redacted<string>) => Effect<CryptoKey, IntegrationError>`                 | PKCS#1 or PKCS#8 PEM to a non-extractable RS256 signing key.                                                                                                                                                       |
| `JWT_BACKDATE_SECONDS`      | `60`                                                                             | How far back `iat` is set.                                                                                                                                                                                         |
| `JWT_LIFETIME_SECONDS`      | `540`                                                                            | How far ahead `exp` is set.                                                                                                                                                                                        |

### GitHub.RateLimit

The limiter the [GitHub proxy](#githubproxy) runs for each principal, so a
machine stays inside GitHub's documented limits. Before a request it waits for
a write slot (`POST`, `PATCH`, `PUT`, `DELETE`: 1 s apart, at most 80 a minute
and 500 an hour), a concurrency permit (50), the pause a limit response
imposed, and the primary budget of the request's resource. This uses the
lowest `x-ratelimit-remaining` in the window less in-flight reservations. A
request GitHub does not charge (a `304`, or one that never got a response)
does not drain it. A `403` or `429` limit response pauses
every caller: for `retry-after`, until `x-ratelimit-reset` when the budget is
spent, or for at least a minute, doubling while limits persist. A wait longer
than `maxWait` fails `rate-limited` without running the request.

| Export             | Signature                                                                             | Notes                                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make`             | `(options?: { limits?: Limits; maxWait?: Duration }) => Effect<RateLimiter>`          | A limiter with its own state.                                                                                                                                                                                     |
| `RateLimiter`      | `{ limit(method, path, attempt, observe), earliestStart(writes, path) }`              | `limit` runs `attempt` once the budget allows and folds `observe(exit)` into it; `earliestStart` books nothing.                                                                                                   |
| `Observation`      | `{ headers?: Headers; limited: boolean }`                                             | What one finished attempt tells the limiter.                                                                                                                                                                      |
| `resolveLimits`    | `(explicit?: Partial<Limits>, env?) => Limits`                                        | Explicit values, then `SMITHERS_GITHUB_MAX_CONCURRENT`, `_WRITE_SPACING_MS`, `_WRITES_PER_MINUTE`, `_WRITES_PER_HOUR`, `_MIN_PAUSE_MS`, `_MAX_PAUSE_MS`, then the defaults. Throws for a value below its minimum. |
| `DEFAULT_LIMITS`   | `Limits`                                                                              | 50 concurrent, 1000 ms spacing, 80 per minute, 500 per hour, 60 s minimum pause, 1 h maximum pause.                                                                                                               |
| `DEFAULT_MAX_WAIT` | `Duration.minutes(1)`                                                                 | The longest one request waits.                                                                                                                                                                                    |
| `rateLimited`      | `(retryAt: number, reason: string, method: string, path: string) => IntegrationError` | The `rate-limited` failure: `details` carries `retryAt`, `reason`, `method`, `path`, `rateLimited: true`, `retryable: false`.                                                                                     |
| `waits`, `pauses`  | `Metric` counters                                                                     | `smithers_github_rate_limit_waits` by `reason` (`spacing`, `paused`, `budget`) and `smithers_github_rate_limit_pauses`.                                                                                           |

### GitHub.Proxy

The machine's one GitHub client: a reverse proxy that every other GitHub
client on the machine calls instead of `api.github.com`. It owns one
`RateLimit` limiter per principal and the credential: it drops any
`Authorization` a caller sends and injects the principal's token. A request
the limiter will not wait for is answered `429` with `retry-after`,
`PROXY_RETRY_AT`, and `PROXY_REASON`. Everything else is forwarded once with
GitHub's status, headers, and body; a `rel="next"` link is rewritten to the
proxy. A redirect from GitHub is answered to the caller, never followed with
the injected token. A transport failure is `502` and a deadline `504`; the
proxy never repeats a request.

People approve and merge; agents never do. The proxy answers `403` with
`reason: "people-only"`, before it asks for a credential or calls GitHub, for
a request that merges a pull request (`PUT …/pulls/{n}/merge`) or a branch
(`POST …/merges`), creates or submits a review whose `event` is not
`COMMENT`, dismisses a review, or does any of these through GraphQL
(`mergePullRequest`, `enablePullRequestAutoMerge`, `enqueuePullRequest`,
`mergeBranch`, `dismissPullRequestReview`, and `addPullRequestReview` or
`submitPullRequestReview` with another event). The path is judged
percent-decoded and in lower case. `forwardPeopleActions: true` lifts this for
a proxy that serves a person's own actions and that no agent can reach.

A request body past `maxBodyBytes` is answered `413` and one the caller never
finished `400`. A request whose `Host` is not a host name and port is answered
`400` unless `publicOrigin` is set. The `/repos/` prefix matches in any case
and is forwarded in lower case. The [GitHub guide](./guides/github.md#stay-inside-githubs-rate-limits)
shows how to run it.

| Export                   | Signature                                                                                                                         | Notes                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make`                   | `(options: ProxyOptions) => Effect<Effect<HttpServerResponse, never, HttpServerRequest>, never, HttpClient>`                      | The proxy as an HTTP application, calling GitHub through the `HttpClient` in context.                                                                                                                                                                                                                                                                                     |
| `layer`                  | `(options: ProxyOptions) => Layer<never, never, HttpServer \| HttpClient>`                                                        | Serves it on the `HttpServer` in context, such as `NodeHttpServer.layer`, and calls GitHub through the `HttpClient` in context, such as `FetchHttpClient.layer`.                                                                                                                                                                                                          |
| `ProxyOptions`           | `{ credential, upstream?, capability?, limits?, maxWait?, requestTimeout?, maxBodyBytes?, publicOrigin?, forwardPeopleActions? }` | `credential(repository)` answers `{ token, principal }` for a request on `owner/name` or on no repository. `capability`, when set, is required from every caller as `Authorization: Bearer` or `token`. `publicOrigin` is the origin pagination `Link` headers name, such as the HTTPS origin of a TLS frontend; without it they name `http://` and the request's `Host`. |
| `PEOPLE_ONLY`            | `"people-only"`                                                                                                                   | The `reason` of the `403` for a merge, an approval, a change request, or a dismissal.                                                                                                                                                                                                                                                                                     |
| `DEFAULT_MAX_BODY_BYTES` | `33554432`                                                                                                                        | The largest request body the proxy reads unless `maxBodyBytes` says otherwise: 32 MiB.                                                                                                                                                                                                                                                                                    |
| `Credential`             | `{ token: string; principal: string }`                                                                                            | Credentials with one `principal` share one budget.                                                                                                                                                                                                                                                                                                                        |
| `repositoryOf`           | `(path: string) => string \| undefined`                                                                                           | The `owner/name` a REST path addresses.                                                                                                                                                                                                                                                                                                                                   |
| `CONTROL_PREFIX`         | `"/_smithers/"`                                                                                                                   | `GET /_smithers/health` answers `{ ok: true }`. `GET /_smithers/admission?repo=owner/name&writes=n` answers `{ principal, startsAt, deferred }` without booking anything.                                                                                                                                                                                                 |

### GitHub.Repository

Repository coordinates, validated before they become a request path. Encoding
is not enough: `encodeURIComponent("..")` is `".."`, and the URL parser
removes dot segments afterwards, so an unvalidated repository string walks a
token-bearing request to a different GitHub endpoint on the same origin.
Every path this package builds from an owner and a repository goes through
`repositoryPath`.

| Export                  | Signature                                                           | Notes                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `repositoryPath`        | `(owner: string, repo: string) => string`                           | Validated, then encoded. Throws an `IntegrationError` `invalid-config` when either half is not a name GitHub could have issued.                 |
| `fullNamePath`          | `(fullName: string) => string`                                      | The same, for the `owner/repository` spelling a listener declaration uses.                                                                      |
| `requireRepositoryPath` | `(owner: string, repo: string) => Effect<string, IntegrationError>` | `repositoryPath` in the Effect channel.                                                                                                         |
| `requireFullNamePath`   | `(fullName: string) => Effect<string, IntegrationError>`            | `fullNamePath` in the Effect channel.                                                                                                           |
| `isOwner` / `isRepo`    | `(value: unknown) => value is string`                               | Refinements over `OWNER_PATTERN` and `REPO_PATTERN`.                                                                                            |
| `Owner` / `Repo`        | schemas                                                             | The same rules as schemas an action payload can demand.                                                                                         |
| `IssueNumber`           | schema                                                              | An integer of at least 1.                                                                                                                       |
| `OWNER_PATTERN`         | regex                                                               | 1 to 39 characters, alphanumerics and hyphens, not starting with a hyphen, with one underscore allowed as an Enterprise Managed User separator. |
| `REPO_PATTERN`          | regex                                                               | 1 to 100 characters of alphanumerics, dots, underscores, and hyphens, excluding `.` and `..`.                                                   |

### GitHub.Payload

Schemas for the webhook payloads this package types: `User`, `Repository`,
`PullRequest`, `Issue`, `Comment`, `PullRequestEvent`, `IssuesEvent`,
`IssueCommentEvent`, and `PushEvent`. Every schema validates the fields a
caller is likely to read and passes everything else through untouched.

| Export        | Signature                                               | Notes                                                                                                                                                                                                                                                                                                |
| ------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pushSource`  | `(payload: unknown) => Result<PushSource, PushRefusal>` | The source a `push` delivery names. Every host that starts work on a push admits it through this function. Never throws.                                                                                                                                                                             |
| `PushSource`  | type                                                    | `{ kind: "commit", ref, branch, tag, before, after }` for the commit a ref now points at (exactly one of `branch` and `tag` is set; `before` is forty zeros for a created ref), or `{ kind: "deleted", ref }`.                                                                                       |
| `PushRefusal` | `"malformed" \| "deleted_identity" \| "no_candidate"`   | `malformed`: `ref` is not under `refs/heads/` or `refs/tags/`, or `before` or `after` is not a 40-hex commit id. `deleted_identity`: `deleted` is set but `after` is not forty zeros, or `before` is. `no_candidate`: `after` is forty zeros with nothing deleted, or `before` is without `created`. |

### GitHub.Actions

The durable GitHub actions. [Durable actions](./concepts/durable-actions.md)
explains the pattern.

| Export                                                                          | Signature                                                     | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CommentOnIssue`                                                                | `Action`, tag `integrations/github/comment-on-issue`          | Posts a comment on an issue or pull request. Tier `irreversible`, never retried. Error schema `Failure`; a rate limit fails `RetryableIntegrationFailure` with `retryAfterMillis`, and nothing was posted.                                                                                                                                                                                                                                                                                  |
| `CommentOnIssuePayload`                                                         | schema                                                        | `owner`, `repo`, `issueNumber`, `body`. The coordinates demand the `Owner` and `Repo` shapes, so a payload built from a webhook body or a model's output fails to decode rather than reaching the API.                                                                                                                                                                                                                                                                                      |
| `Comment`                                                                       | schema                                                        | The comment GitHub created: `id` and `url`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `layerCommentOnIssue`                                                           | `Layer<Requirement<...>, never, GitHubClient \| FlowRuntime>` | Implements the action over the client in context.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `retryPolicy`                                                                   | `RetryPolicy`                                                 | `Core.ActionFailure.retryPolicy`, for the keyed write-back actions below: at most three attempts, waiting the server's `retryAfterMillis` when it named one, and never an `IntegrationFailure`. A lost write is retryable here, because each attempt reads before it writes. Error schema `Failure`.                                                                                                                                                                                        |
| `AddLabels`                                                                     | `Action`, tag `integrations/github/add-labels`                | Adds the labels in `labels` the issue lacks, compared without case. Keyed; reads the labels first. Success: `added`, `labels`.                                                                                                                                                                                                                                                                                                                                                              |
| `UpsertComment`                                                                 | `Action`, tag `integrations/github/upsert-comment`            | Requires `author: { login }` for user tokens or `author: { appId }` for installation tokens. Adopts only that author’s comment whose first line is `stickyMarker(key)` (Apps also require `user.type: Bot`). Without `key`, the comment is the running execution’s (`runKey`): one per run, never another run’s. Pass `key` only for a domain key recorded before the write. Keyed. A truncated search can update a match but cannot create a new comment. Success: `id`, `url`, `outcome`. |
| `stickyMarker`                                                                  | `(key: string) => string`                                     | `<!-- smithers:key=KEY -->`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `runKey`                                                                        | `(action: string) => Effect<string>`                          | `run:` and 32 hex of SHA-256 over the running execution’s id: the key `UpsertComment` and `CheckRun` use when the payload names none. Dies with `Action.EffectKeyUnavailable` outside a flow execution.                                                                                                                                                                                                                                                                                     |
| `CheckRun`                                                                      | `Action`, tag `integrations/github/check-run`                 | Requires the authenticated App’s numeric `appId`. Creates or updates that App’s check run whose `external_id` is `key` on `headSha`; without `key`, the running execution’s (`runKey`), one per run and name. Keyed. Needs a GitHub App installation token. Success: `id`, `url`, `status`, `conclusion`, `created`.                                                                                                                                                                        |
| `LinkPullRequest`                                                               | `Action`, tag `integrations/github/link-pr`                   | Adds a closing link through `addCloseIssueReferences`, preserving the description. Existing keywords or manual links are unchanged; unsupported servers fail without editing the body. Keyed. Success: `pullNumber`, `url`, `reference`, `updated`.                                                                                                                                                                                                                                         |
| `layerAddLabels`, `layerUpsertComment`, `layerCheckRun`, `layerLinkPullRequest` | same as `layerCommentOnIssue`                                 | Implement each action over the client in context.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `layer`                                                                         | same                                                          | Every GitHub action's implementation in one layer.                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Reconciliation of labels, sticky comments and check runs fails `decode-failed`
before writing when any listed record cannot be decoded.

### GitHub.Issues

Issue and issue-comment operations over the `GitHubClient` in context, plus
the hidden write marker a step adopts its own earlier write by. A step POSTs
once; on a retry after `outcomeUnknown` it calls the finder first, adopts what
it finds, and writes only after a complete search finds no match. Both
finders accept `author` to match the writer's login without regard to case.
Coordinates and label names are validated before a request.

Label writes are idempotent. A lost response sets both `retryable: true`
and `outcomeUnknown: true` in `details`. Repeating the request is safe
even if GitHub already applied the change.

| Export                                             | Signature                                                                                                                           | Notes                                                                                                                                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getIssue`                                         | `(owner, repo, number) => Effect<Issue, IntegrationError, GitHubClient>`                                                            | `GET /repos/{owner}/{repo}/issues/{number}`.                                                                                                                                                                                |
| `listComments`                                     | `(owner, repo, number, options?) => Effect<{ items, truncated }, IntegrationError, GitHubClient>`                                   | Oldest first; `options.since` (ISO 8601) and `options.maxPages` (default 10).                                                                                                                                               |
| `createIssue`                                      | `(owner, repo, { title, body }) => Effect<Issue, IntegrationError, GitHubClient>`                                                   | `POST /repos/{owner}/{repo}/issues`. A lost answer fails `outcomeUnknown`.                                                                                                                                                  |
| `createComment`                                    | `(owner, repo, number, body) => Effect<IssueComment, IntegrationError, GitHubClient>`                                               | `POST /repos/{owner}/{repo}/issues/{number}/comments`. A lost answer fails `outcomeUnknown`.                                                                                                                                |
| `findIssueByWrite`                                 | `(owner, repo, { writeId, since, author? }) => Effect<Option<Issue>, IntegrationError, GitHubClient>`                               | Issues updated since `since`, newest created first, at most `Actions.RECONCILE_PAGES` pages; pull requests skipped. The earliest-created match wins. A truncated issue listing fails `poll-failed` with `incomplete: true`. |
| `findCommentByWrite`                               | `(owner, repo, number, { writeId, since?, author? }) => Effect<Option<IssueComment>, IntegrationError, GitHubClient>`               | Oldest first. Omit `since` to start at the beginning. A truncated thread yields the first match if found, otherwise `poll-failed` with `incomplete: true`.                                                                  |
| `addLabels`                                        | `(owner, repo, number, names: readonly [string, ...string[]]) => Effect<ReadonlyArray<IssueLabel>, IntegrationError, GitHubClient>` | `POST /repos/{owner}/{repo}/issues/{number}/labels`; answers every label the issue carries after. Each name is 1 to 50 characters.                                                                                          |
| `removeLabel`                                      | `(owner, repo, number, name) => Effect<boolean, IntegrationError, GitHubClient>`                                                    | `DELETE /repos/{owner}/{repo}/issues/{number}/labels/{name}`. `true` when removed; `false` on a 404, which GitHub also answers for an issue it does not show the token. `.` and `..` are refused.                           |
| `createLabel`                                      | `(owner, repo, { name, color, description? }) => Effect<boolean, IntegrationError, GitHubClient>`                                   | `POST /repos/{owner}/{repo}/labels`. `true` when created; `false` on a 422, the label exists. `color` is six hex digits without `#`.                                                                                        |
| `writeMarker`                                      | `(writeId: string) => string`                                                                                                       | `<!-- smithers:write=ID -->`; `ID` is 1 to 100 letters, digits and hyphens, else throws `invalid-config`.                                                                                                                   |
| `withWriteMarker`                                  | `(body: string, writeId: string) => string`                                                                                         | `body`, a blank line, then the marker.                                                                                                                                                                                      |
| `writeIdOf`                                        | `(body: string \| null \| undefined) => string \| undefined`                                                                        | The last marker's write id; whitespace tolerated.                                                                                                                                                                           |
| `withoutWriteMarker`                               | `(body: string) => string`                                                                                                          | The body with every marker, and the blank line before it, removed.                                                                                                                                                          |
| `Issue`, `IssueComment`, `IssueUser`, `IssueLabel` | schemas                                                                                                                             | GitHub's JSON narrowed to the fields Smithers reads; a label to its `name`. A missing `state_reason` decodes as `null` and missing `labels` as `[]`; `pull_request` is present on a pull request.                           |
| `WRITE_ID_PATTERN`                                 | regex                                                                                                                               | The write id rule.                                                                                                                                                                                                          |
| `LABEL_COLOR_PATTERN`                              | regex                                                                                                                               | Six hex digits.                                                                                                                                                                                                             |
| `MAX_LABEL_DESCRIPTION`                            | `100`                                                                                                                               | The longest label description GitHub accepts.                                                                                                                                                                               |

### GitHub.Contents

A repository file's text over the `GitHubClient` in context. The path and ref
are validated before they become a request, and the base64 GitHub answers is
decoded with `atob` and `TextDecoder`, so it runs in a browser and a Worker.

| Export           | Signature                                                                                             | Notes                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getText`        | `(owner, repo, path, options?: { ref? }) => Effect<Option<TextFile>, IntegrationError, GitHubClient>` | `GET /repos/{owner}/{repo}/contents/{path}?ref=REF`; `Option.none()` on a 404. `path` is relative, with non-empty segments, no `.` or `..` segment, no backslash and no control character; each segment is encoded. Fails `decode-failed` on a directory, symlink, submodule, a file over GitHub's 1 MB contents limit, or bytes that are not UTF-8. |
| `TextFile`       | `{ sha: string; text: string }`                                                                       | The blob SHA and the decoded text.                                                                                                                                                                                                                                                                                                                   |
| `MAX_REF_LENGTH` | `255`                                                                                                 | The longest `ref`; a ref has no spaces or control characters.                                                                                                                                                                                                                                                                                        |

### GitHub.Collaborators

| Export          | Signature                                                                            | Notes                                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permission`    | `(owner, repo, login) => Effect<Option<Permission>, IntegrationError, GitHubClient>` | `GET /repos/{owner}/{repo}/collaborators/{login}/permission`; `Option.none()` on a 404, which GitHub answers for an account that does not exist or a repository the token cannot see.                                                                                      |
| `Permission`    | `{ permission: string; roleName: string; userId?: number }`                          | `permission` is the base role (`admin`, `write`, `read`, `none`); `roleName` may be `maintain`, `triage` or a custom role; `userId` is the account GitHub answered for, when it names one. A login can change hands after a rename; compare `userId` with the id you know. |
| `LOGIN_PATTERN` | regex                                                                                | `Repository.OWNER_PATTERN`'s account name, optionally followed by `[bot]`.                                                                                                                                                                                                 |

### GitHub.Pulls

Pull request operations over the `GitHubClient` in context. Opening a pull
request and submitting a review are not idempotent: mark the body with
`Issues.withWriteMarker`, and after `outcomeUnknown` look first with
`findPullByHead` or `findReviewByWrite`. A merge is fenced by the head SHA the
person saw; a step that may run again merges through `GitHub.Once.merge`, which finds its merge by the key in the
commit message. Updating a pull request's branch is fenced the same way, by the head the caller saw. Closing is
idempotent.

| Export                                                       | Signature                                                                                                                | Notes                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPull`                                                    | `(owner, repo, number) => Effect<PullRequest, IntegrationError, GitHubClient>`                                           | `GET /repos/{owner}/{repo}/pulls/{number}`, with merge state and size.                                                                                                                                                                                                                                                                                                                                        |
| `listPulls`                                                  | `(owner, repo, options?: { state?, head?, maxPages? }) => Effect<{ items, truncated }, IntegrationError, GitHubClient>`  | Most recently updated first; `state` defaults to `all`; `head` is a branch of the repository itself, or a fork's `owner:branch`.                                                                                                                                                                                                                                                                              |
| `findPullByHead`                                             | `(owner, repo, { head, writeId? }) => Effect<Option<PullRequest>, IntegrationError, GitHubClient>`                       | The earliest-opened pull request from `head`, carrying `writeId`'s marker when given. Every truncated pull listing fails `poll-failed` with `incomplete: true`.                                                                                                                                                                                                                                               |
| `createPull`                                                 | `(owner, repo, { head, base, title, body, draft? }) => Effect<PullRequest, IntegrationError, GitHubClient>`              | `POST /repos/{owner}/{repo}/pulls`. 422 for no commits, a duplicate or a refused draft. A lost answer fails `outcomeUnknown`.                                                                                                                                                                                                                                                                                 |
| `closePull`                                                  | `(owner, repo, number) => Effect<PullRequest, IntegrationError, GitHubClient>`                                           | `PATCH` with `state: closed`; a lost answer fails `retryable`.                                                                                                                                                                                                                                                                                                                                                |
| `setBase`                                                    | `(owner, repo, number, base) => Effect<PullRequest, IntegrationError, GitHubClient>`                                     | `PATCH` with `base`: a stacked pull request moves onto the default branch once the one below merged. Idempotent; a lost answer fails `retryable`; 422 for a missing base or a closed pull request.                                                                                                                                                                                                            |
| `markReady`                                                  | `(owner, repo, nodeId) => Effect<void, IntegrationError, GitHubClient>`                                                  | GraphQL `markPullRequestReadyForReview` on the pull request's `node_id` (REST can't take a pull request out of draft). A lost answer fails `retryable`; a GraphQL error fails `status: 422`.                                                                                                                                                                                                                  |
| `updateBranch`                                               | `(owner, repo, { pullNodeId, expectedHeadOid, method }) => Effect<{ headSha }, IntegrationError, GitHubClient>`          | GraphQL `updatePullRequestBranch` on the pull request's `node_id`: brings its branch up to date with its base, fenced by `expectedHeadOid` so a commit pushed since is never lost. `merge` adds a merge commit; `rebase` rewrites the branch with new SHAs. Any GraphQL error, a stale head among them, fails `status: 422` with the error's `type`, never its message. A lost answer fails `outcomeUnknown`. |
| `mergePull`                                                  | `(owner, repo, number, { sha, method, commitTitle?, commitMessage? }) => Effect<Merged, IntegrationError, GitHubClient>` | `PUT /repos/{owner}/{repo}/pulls/{number}/merge` at exactly `sha`. 409 when the head moved, 405 when not mergeable, 422 for a disallowed method. A lost answer fails `outcomeUnknown`; a step that may run again merges through `GitHub.Once.merge`.                                                                                                                                                          |
| `listCommits`, `listReviews`                                 | `(owner, repo, number, options?: { maxPages? }) => Effect<{ items, truncated }, IntegrationError, GitHubClient>`         | Oldest first; at most 3 pages unless `maxPages` says otherwise.                                                                                                                                                                                                                                                                                                                                               |
| `createReview`                                               | `(owner, repo, number, { commitId, event, body }) => Effect<Review, IntegrationError, GitHubClient>`                     | `POST .../reviews` against head `commitId`. `event` is `COMMENT`, `APPROVE` or `REQUEST_CHANGES`; `COMMENT` needs a body. A lost answer fails `outcomeUnknown`.                                                                                                                                                                                                                                               |
| `findReviewByWrite`                                          | `(owner, repo, number, { writeId }) => Effect<Option<Review>, IntegrationError, GitHubClient>`                           | The review whose body carries the marker. A listing that runs out of pages without a match fails `poll-failed` with `incomplete: true`.                                                                                                                                                                                                                                                                       |
| `PullRequest`, `PullEnd`, `PullBase`, `PullCommit`, `Review` | schemas                                                                                                                  | GitHub's JSON narrowed to the fields Smithers reads. A listing's missing merge and size fields decode as `false`, `null` or `0`.                                                                                                                                                                                                                                                                              |
| `MergeMethod`, `UpdateMethod`, `ReviewEvent`, `Merged`       | types                                                                                                                    | `squash`, `merge`, `rebase`; `merge`, `rebase`; the review events; `{ sha, merged }`.                                                                                                                                                                                                                                                                                                                         |

### GitHub.GitDatabase

A GitHub repository as `@smthrs/jj`'s `Repository` service: objects through the
Git database REST API, refs through GraphQL.

| Export  | Signature                                                                        | Notes                                                                                                                                                                                                                                                                                                 |
| ------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make`  | `(owner, repo) => Effect<Repository.Repository, IntegrationError, GitHubClient>` | `POST`/`GET /repos/{owner}/{repo}/git/blobs`, `git/trees`, `git/commits`. Each write's id is hashed locally first and GitHub's answer must match (`invalid` otherwise); dates are sent in UTC, so GitHub stores the commit hashed and does not sign it. The empty tree is answered without a request. |
| `layer` | `(owner, repo) => Layer<Repository.Repository, IntegrationError, GitHubClient>`  | `make` as a layer.                                                                                                                                                                                                                                                                                    |

`readRefs` is one GraphQL query. `updateRefs` is GraphQL's `updateRefs`
mutation, which GitHub applies atomically and only when every ref holds its
`beforeOid`; each update is sent with `force: true`, because the old value is the
fence. GitHub answers a stale `beforeOid` with a generic error, so after any
failure the refs are read back: a ref off its old value is `conflict`, every ref
at its new value is success, every ref unmoved is `unavailable` and safe to
retry. A GitHub without the mutation fails `unsupported`. A short revision
resolves through GraphQL `object(expression:)`. 404 maps to `not_found`, 422 to
`invalid`, anything else to `unavailable`. A rate limit (a 429, or a 403 for the
primary or secondary limit) is `unavailable` with GitHub's wait as
`retryAfterMillis`: its `Retry-After` in full, else the client's capped
`x-ratelimit-reset`. That is the name `@smthrs/flow`'s retry policy reads, so a
step that writes through the adapter waits at least that long before it tries
again.

### GitHub.Refs

Branch refs. Nothing here moves an existing ref, so nothing can force one.

| Export                        | Signature                                                                                                        | Notes                                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getBranch`                   | `(owner, repo, name) => Effect<Option<Branch>, IntegrationError, GitHubClient>`                                  | `GET /repos/{owner}/{repo}/git/ref/heads/{name}`; `Option.none()` on a 404.                                                                                                    |
| `listBranches`                | `(owner, repo, prefix, options?: { maxPages? }) => Effect<{ items, truncated }, IntegrationError, GitHubClient>` | `GET /repos/{owner}/{repo}/git/matching-refs/heads/{prefix}`, at most 10 pages unless `maxPages` says otherwise. `prefix` follows the branch rules but may end in `-` or `/`.  |
| `createBranch`                | `(owner, repo, { name, sha }) => Effect<Branch, IntegrationError, GitHubClient>`                                 | `POST /repos/{owner}/{repo}/git/refs`. 422 when the branch exists. A lost answer fails `outcomeUnknown`; a step that may run again makes its branch with `GitHub.Once.branch`. |
| `isBranch`, `requireBranch`   | `(name) => boolean`, `(name) => Effect<string, IntegrationError>`                                                | 1 to 200 characters of letters, digits, `.`, `_`, `-` and `/`, in segments that are not empty, don't start with `.` and don't end with `.lock`, with no `..`.                  |
| `Branch`, `MAX_BRANCH_LENGTH` | `{ name, sha }`, `200`                                                                                           |                                                                                                                                                                                |

### GitHub.Commits

| Export                                                                                   | Signature                                                                                                                             | Notes                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createOnBranch`                                                                         | `(owner, repo, { branch, expectedHeadOid, headline, body?, additions, deletions }) => Effect<string, IntegrationError, GitHubClient>` | GraphQL `createCommitOnBranch` (`POST /graphql`), fenced by `expectedHeadOid`; answers the new SHA. Each addition is a whole file, base64; 1 to 1,000 changes. A moved branch fails `status: 409, stale: true`, any other GraphQL error `status: 422`, neither retryable. A lost answer fails `outcomeUnknown`; a step that may run again writes through `GitHub.Once.commitOnBranch`. |
| `mergeInto`                                                                              | `(owner, repo, { base, head, commitMessage? }) => Effect<MergedInto, IntegrationError, GitHubClient>`                                 | `POST /repos/{owner}/{repo}/merges`: merges branch or SHA `head` into branch `base`, never a rebase, so nothing is forced. Answers `{ kind: "merged", sha }`, or `{ kind: "upToDate" }` when `base` already holds `head` (204), so a lost answer fails `retryable`. 409 for a conflict, 404 for a missing branch or head, neither retryable.                                           |
| `getCommit`                                                                              | `(owner, repo, sha) => Effect<GitCommit, IntegrationError, GitHubClient>`                                                             | `GET /repos/{owner}/{repo}/git/commits/{sha}`: tree, parents and message.                                                                                                                                                                                                                                                                                                              |
| `compare`                                                                                | `(owner, repo, base, head) => Effect<Comparison, IntegrationError, GitHubClient>`                                                     | `GET /repos/{owner}/{repo}/compare/{base}...{head}` with two SHAs, so the answer never changes. `truncated` when GitHub listed `MAX_COMPARE_FILES` (300) files. `commits` lists what `head` has that `base` lacks, oldest first, as `{ sha, headline, authorLogin, authoredAt }`; GitHub lists at most 250, and `commitsTruncated` says it counted more.                               |
| `FileAddition`, `GitCommit`, `ChangedFile`, `ComparedCommit`, `Comparison`, `MergedInto` | types and schemas                                                                                                                     | A changed file's `patch` is absent for a binary or very large file. A compared commit's `authorLogin` is `null` when GitHub links it to no account.                                                                                                                                                                                                                                    |

### GitHub.Once

GitHub writes a durable step makes once and finds again by its key, for
`Action.once` from `@smthrs/flow`. Each is an `Action.Keyed`: `perform(key)`
writes the step's key onto the object in the request that creates it, and
`find(key)` finds the object by that key alone, never by its title, message,
name, parent or age. For issues and comments, supply `author` to limit
matches to the writer's login. A lookup that cannot resolve the write within
its page budget fails `poll-failed` with `incomplete: true`.

```ts
const sha = yield * Action.once("commit", GitHub.Once.commitOnBranch(owner, repo, change))
```

| Export                                                                      | Signature                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branch`                                                                    | `(owner, repo, { prefix, label, at }) => Keyed<Branch, IntegrationError \| E, GitHubClient \| R>`                                    | Named `prefix`, `label`, `-`, then the key's first 12 hex digits; found among the branches under `prefix` by that suffix, whatever the label. `at: Effect<string, E, R>` is read only when the branch is made.                                                                                                                                                                                                   |
| `commitOnBranch`                                                            | `(owner, repo, { branch, expectedHeadOid, headline, body?, additions, deletions }) => Keyed<string, IntegrationError, GitHubClient>` | The message ends with `Smithers-Write: <key>`. Found as the branch head carrying that trailer; a branch at `expectedHeadOid` holds none, and any other head fails `status: 409, stale: true`.                                                                                                                                                                                                                    |
| `pull`                                                                      | `(owner, repo, { head, base, title, body, draft? }) => Keyed<PullRequest, IntegrationError, GitHubClient>`                           | The body carries the write marker; found among every pull request from `head`.                                                                                                                                                                                                                                                                                                                                   |
| `issue`                                                                     | `(owner, repo, { title, body, since, author? }) => Keyed<Issue, IntegrationError, GitHubClient>`                                     | Found among the issues updated since `since`, a time before the first attempt that every attempt agrees on.                                                                                                                                                                                                                                                                                                      |
| `comment`                                                                   | `(owner, repo, number, body, options?: { author? }) => Keyed<IssueComment, IntegrationError, GitHubClient>`                          | Found in the whole thread.                                                                                                                                                                                                                                                                                                                                                                                       |
| `review`                                                                    | `(owner, repo, number, { commitId, event, body }) => Keyed<Review, IntegrationError, GitHubClient>`                                  | Found among every review.                                                                                                                                                                                                                                                                                                                                                                                        |
| `merge`                                                                     | `(owner, repo, number, { sha, method, commitTitle?, commitMessage? }) => Keyed<Merged, IntegrationError, GitHubClient>`              | Merges at head `sha` with `Smithers-Write: <key>` at the end of the commit message. Found as the pull request's merge commit carrying that trailer; a merge without it is someone else's. A rebase writes no message to carry the key, so a rebase merge is never found: a lost answer reads as a pull request someone merged.                                                                                   |
| `mergeInto`                                                                 | `(owner, repo, { base, head, commitMessage? }) => Keyed<MergedInto, IntegrationError, GitHubClient>`                                 | Merges branch or SHA `head` into branch `base` through `Commits.mergeInto`, with `Smithers-Write: <key>` at the end of the message (the trailer alone without `commitMessage`), and answers its `merged` or `upToDate` unchanged. Found as `base`'s head carrying that trailer; any other head is someone else's and answers none. A commit pushed on top hides the merge, and merging again answers `upToDate`. |
| `withTrailer`, `trailerKeyOf`, `branchName`, `TRAILER`, `BRANCH_KEY_LENGTH` | helpers                                                                                                                              | The trailer and the branch name the adapters write.                                                                                                                                                                                                                                                                                                                                                              |

### GitHub.Statuses

Write-only commit statuses over the `GitHubClient` in context: a check's state
on one exact commit, which branch protection can require by its context. An
App's installation token needs `statuses: write`. Repeating a status changes
nothing anyone reads, so a lost answer fails `retryable`, never
`outcomeUnknown`.

| Export                               | Signature                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                             | `(owner, repo, sha, { state, context, description?, targetUrl? }) => Effect<Status, IntegrationError, GitHubClient>` | `POST /repos/{owner}/{repo}/statuses/{sha}`. `sha` is 40 or 64 lowercase hex digits; a longer description is cut to `MAX_DESCRIPTION`; `targetUrl` is an absolute `https:` URL. 403 or 404 for a token without the permission or a repository it can't see, 422 for a commit GitHub doesn't have: passed through, unretried. |
| `STATES`, `State`                    | `["pending", "success", "failure", "error"]`                                                                         |                                                                                                                                                                                                                                                                                                                              |
| `CONTEXT_PATTERN`, `MAX_DESCRIPTION` | regex, `140`                                                                                                         | 1 to 255 printable characters, without leading or trailing space.                                                                                                                                                                                                                                                            |
| `Status`, `Input`                    | schema, type                                                                                                         | GitHub's answer narrowed to `id`, `state`, `context`, `description`, `target_url` and `created_at`.                                                                                                                                                                                                                          |

### GitHub.Sync

`make(options)` is a `Core.Sync` adapter over one repository's issues, pull
requests, and issue comments, paged by change time so an item edited during a
walk is met again. External ids use the numeric repository id
(`repo:<id>:issue:<number>`, `repo:<id>:comment:<id>`); `issueId` and
`commentId` build them. Public repositories give `public` records, private
ones `container`-scoped records. Deletions are not listed by GitHub; run a
`fullListing` adapter periodically or map the deletion webhooks to
tombstones. A rate limit or a transient read failure fails the run once,
`retryable`; run the sync as a durable step whose retry policy repeats it, and
the repeat resumes from the committed cursor.

## Telegram

Receiving only: a `getUpdates` long-poll source and the schemas of what it
delivers. Sending is `Channels` in `@smthrs/notifications`. See
[the Telegram guide](./guides/telegram.md).

### Telegram.Source

| Export                                         | Signature                                                                                     | Notes                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `make`                                         | `(options: Options, env?) => Effect<Source, IntegrationError, HttpClient>`                    | A core `Source.Source` over `getUpdates`. Fails `invalid-config` for bad options and `credentials-missing` for no well-formed token.     |
| `Options`                                      | `{ allowedChatIds, botToken?, sourceId?, pollTimeoutSeconds?, requestTimeout?, apiBaseUrl? }` | `allowedChatIds` is required and non-empty. The token falls back to `SMITHERS_TELEGRAM_BOT_TOKEN` in `env`.                              |
| `Source`                                       | `Core.Source.Source`                                                                          | `poll` is one request and commits nothing; `run` is `Core.Source.runWithCursor`, committing `update_id + 1` after the batch was handled. |
| `updateToEvents`                               | `(source, update, receivedAtMs) => ReadonlyArray<ExternalEvent>`                              | A `message` or `edited_message` becomes one event, or two in a thread. Anything else, or a message with no chat, becomes none.           |
| `chatCorrelationId`, `threadCorrelationId`     | `(chatId) => string`, `(chatId, threadId) => string`                                          | `chat:<id>` and `chat:<id>:thread:<id>`.                                                                                                 |
| `MESSAGE_EVENT`, `EDITED_MESSAGE_EVENT`        | `string`                                                                                      | `integration:telegram:message` and `integration:telegram:edited_message`.                                                                |
| `SERVICE`, `DEFAULT_API_BASE_URL`, `TOKEN_ENV` | `string`                                                                                      | `telegram`, `https://api.telegram.org`, `SMITHERS_TELEGRAM_BOT_TOKEN`.                                                                   |

`poll` fails `poll-failed` with `details.retryable` true for a transport
failure, a timeout, 408, 429 and 5xx, and false for every other status. A 429
carries Telegram's `retry_after` as `details.retryAfterMillis`, capped at one
minute. An answer with no update array, or an update with no `update_id`,
fails `decode-failed`. A stored cursor that is not an update offset fails
`invalid-config` before any request. No failure holds the token.

### Telegram.Payload

`Chat`, `User` and `Message` are open schemas: the common Bot API fields are
typed and every other field passes through. `Message` is the payload of both
Telegram signal names.
