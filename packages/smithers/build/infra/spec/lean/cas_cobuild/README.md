# Build Infra CAS & Cobuild Leases Formal Specification (Lean 4)

Formalizes the hosted build cache's content-addressed artifact store (`worker/R2ContentStore.ts`,
`/cas/*` in `worker/protocol.ts`), distributed cobuild lease coordinator (`worker/D1CobuildStore.ts`),
fenced first-writer-wins action-cache publications (`worker/D1ActionCache.ts`), and expired-lease
retention sweeps (`worker/RetentionSweep.ts`).

## Verification

With Lean 4.32.0 installed:

```bash
cd packages/smithers/build/infra/spec/lean/cas_cobuild
lake build
node check.mjs
```

`check.mjs` compiles every module with `-DwarningAsError=true`, rejects any `sorry`, `admit`,
`axiom`, or `native_decide`, audits every proof with `#print axioms` (permitting only `propext`,
`Classical.choice`, and `Quot.sound`), and verifies the SHA-256 reference vector fixture at
`packages/smithers/build/infra/worker/test/fixtures/cas-cobuild.json`.

To regenerate the fixture after an intentional spec change:

```bash
node packages/smithers/build/infra/spec/lean/cas_cobuild/check.mjs --write
```

| Model | Verified safety properties |
| --- | --- |
| `CasStore` | No partial-write visibility (`Content-Range` rejected), media-type/size/SHA-256 admission, immutable valid objects (no overwrite), broken-bucket shape refusal without overwrite, deterministic repair of unverified checksums, read/probe soundness (`r2Get`/`r2Has`/`findMissing`), content-address integrity preservation, and cross-digest isolation. |
| `CobuildLease` | Single-active-lease mutual exclusion, monotonic fencing-token generations (strictly increasing on fresh acquire and expired takeover), stale same-owner rejection, bounded `retryAfterMs`, renewal exclusivity & monotone expiry, idempotent `finish`/`fail` completion and terminal blocking, atomic stale-owner fencing of `PUT /ac`, first-writer-wins `/ac` immutability, cleanup/retention safety (active/unexpired rows and grace window preserved), cross-key isolation, and multi-step trace invariance. |
