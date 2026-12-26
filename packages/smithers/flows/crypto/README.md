# `@smthrs/crypto`

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

The `effect` peer range is `^4.1.1`. This workspace tests `4.1.1`.
Use one copy of `effect` across the application so services share a runtime.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/crypto/docs

Strict SHA-256 hashing for TypeScript. The package accepts well-formed
JavaScript text or a `Uint8Array`, hashes a byte snapshot, and returns one
branded wire form: 64 lowercase hexadecimal characters.

## Install

```bash
npm install @smthrs/crypto@next effect
```

`effect` is the only runtime dependency.
`digest` additionally needs an Effect `Crypto` service. `WebCrypto.layer` from
this package provides one on any host with the global WebCrypto, and
`@effect/platform-node`, `@effect/platform-bun`, and `@effect/platform-browser`
each provide one as a layer. The package requires Node.js 22.19.0 or later, and it
imports no `node:` built-in, so it also runs under Bun and in a browser.

## Example

```typescript
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { digest, digestSync } from "@smthrs/crypto"
import { Effect } from "effect"

const injected = await Effect.runPromise(
  digest("hello").pipe(Effect.provide(NodeCrypto.layer))
)
const synchronous = digestSync("hello")

// Both are:
// 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
```

## Public API

- `digest(input)` is the normal operational API. It requires an Effect
  `EffectDigest.Digest` service and fails with `Sha256Error`.
- `digestSync(input)` is the explicit synchronous API for pure plan and
  identity construction. It uses the package-owned FIPS 180-4 implementation.
- `Digest` validates an existing digest without hashing it.
- `Sha256` is the one-way schema adapter. `Sha256.Digest`, `Sha256.digest`, and
  `Sha256.digestSync` remain attached for compatibility.
- `syncCrypto` adapts the synchronous implementation to Effect `Digest`. It
  exposes only `digest` and `digestHex`, accepting only `EffectDigest.sha256`.
  Randomness belongs to the separate `SecureRandom` service.
- `WebCrypto.layer` and `WebCrypto.make()` provide Effect `Crypto` over the
  global WebCrypto in Node, Bun, a browser, or a Cloudflare Worker. Randomness
  is filled in chunks of at most 65,536 bytes and read only on demand.

## What SHA-256 gives you here, and what it does not

SHA-256 is a collision-resistant hash function. It is not a message
authentication code, not a key derivation function, and not a password hash.
This package adds no key, no salt, and no iteration count, so it defends
against nothing that SHA-256 alone does not: not length extension, not
brute-force recovery of a low-entropy input, and not a `Crypto` service that
returns bytes of its own choosing. The full statement, with the guarantees the
package does make, is at https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/crypto/docs/contract.md.

## Input contract

Strings are rejected if they contain an unpaired UTF-16 surrogate, then encoded
as UTF-8 with the host's standard `TextEncoder`. Supported Node, Bun, and modern
browser targets provide that global; compatible worker and edge runtimes
generally do too. It remains an explicit runtime prerequisite rather than an
injected service.

No Unicode normalization is performed. Canonically equivalent NFC and NFD text
can therefore have different digests. Normalize before calling this package if
your protocol requires normalization.

`digest` copies a `Uint8Array` when its Effect begins, before the injected host
is called; `digestSync` copies during the call. Mutating the caller's array
during asynchronous hashing cannot change that operation. Host output is also
copied and must contain exactly 32 bytes. `Buffer` works because it is a
`Uint8Array`; `ArrayBuffer`, `DataView`, other typed arrays, iterables, and
streams are rejected.

This is intentionally a one-shot, whole-buffer API. It does not provide
incremental or streaming hashing, so callers must hold the complete input and
the snapshot in memory.

## Failure contract

`Sha256Error.code` is stable:

| Code                   | Meaning                                                     |
| ---------------------- | ----------------------------------------------------------- |
| `invalid_input`        | The direct API received an unsupported or uncopyable input. |
| `invalid_text`         | Text contains an unpaired surrogate.                        |
| `text_encoding_failed` | `TextEncoder` threw.                                        |
| `digest_failed`        | The provided host failed or threw.                          |
| `invalid_digest`       | The host result is not a copyable 32-byte array.            |

`digest` fails in the Effect error channel; `digestSync` throws the same typed
error, and only the first three codes, because it consults no host. Invalid
values passed to `Digest` and unsupported values passed through the `Sha256`
input schema are ordinary `SchemaError` validation failures. Operational
failures preserve their original `cause`, use input-safe messages, and do not
attach the value being hashed to schema diagnostics. A missing `Crypto` service
is an unsatisfied Effect requirement and therefore a configuration defect, not a
`Sha256Error`. Encoding `Sha256` in reverse fails with
`A digest cannot be converted back into its source bytes`.

Canonical value serialization belongs to
[`@smthrs/canonical`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/canonical/docs). Domain-specific key
formats belong to [`@smthrs/keys`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/keys/docs). All three are
part of the Smithers durable flow engine, which
[`@smthrs/flows`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/docs) re-exports as one dependency, so
a program that already depends on flows reaches this module as
`Crypto.digestSync` with nothing further to install. Full API documentation is
at https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/crypto/docs/api.md.
