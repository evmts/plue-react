---
title: Repair alpha installation, replay and release verification
status: blocked
area: sdk
owner: Codex (alpha remediation)
updated: 2026-12-17
links:
  - ci-release.md
  - ci-replay-repair.md
  - ../features/ci-monitoring.md
  - ../../../../.smithers/flows/release/release-resume.md
---

The December 17 audit compared the published RC23 packages, a packed RC24 rehearsal and main at
`acbe10d1ab3a`. The work uses the build CLI, Smithers CI, agent, engine store, Cloudflare host, sandbox,
sync and CLI packages from the library catalog.

## What changed

- Pin the public install paths to the verified RC23 packages. The new CI launcher reports its own
  package version before loading the application. Keep the homepage pin, default executable and
  coordinated preview executables as three independent availability checks.
- Read each npm promotion back before advancing the receipt. Compare all default tags with their
  pre-upload values after a prerelease. A failed promotion stops the train and leaves a resumable receipt.
- Preserve just the packaged recorder as a read-only mount when a job's private temporary directory
  hides it. The validator uses the same mapping. Remember a missing guard by stage without exposing
  its path. Decline cache storage for an execution overlapping replacement of the executable.
- Ship zembed alongside the terminal bundle so its WASM resolves after relocation. Share the synchronous
  SharedText module between CommonJS and ESM so a mixed consumer loads one Yjs implementation.
- Route runner shutdown through the existing cancellable CLI boundary. Exercise actual SSH, daemon
  restart, human resumption, midnight budget accounting, settled-child recovery and stderr truncation.
  Verify the target index from `fd9fc89378ff` and test the guarded Deno setup paths.

## Verification and remaining release work

On Linux, a disposable eleven-commit repository with one unchanged and one changed Node check per
commit reproduced a missing guard under strace. Before the fix neither of two measured commits reused
a check. The fixed ten-commit replay reused the unchanged check ten times with zero mismatches.
Prepending an empty PATH directory also worked. The recorded path took longer on these short checks.
The test covers correctness.

Five installed launcher and replay checks passed against a local mix of rebuilt artifacts and archived
RC24 dependencies. Node and Bun both passed the mixed-loader identity and Yjs update check. The
twelve pinned public workflow samples still select nine of sixty-six jobs. Keep the original required
checks. Only a full comparison with matching verdicts qualifies for a performance claim.

The release suite passed 58 tests. Linux execution and recorder tests passed 205 with two skips.
Cloudflare passed 247 with 15 conditional skips and measured 100% coverage. The copied CLI now
uses the scoped test driver for command cleanup. Slow, cold CLI tests budget for each real child
process. Production deadlines are unchanged. The package-step case failed in a concurrent CI run
and passed both isolated reruns. Combined Linux and macOS coverage remains unverified.

Publication, live deployment, hosted account journeys, paid providers and delivery to a real inbox
remain separate checks. The strict installed CLI type check still exposes the unbound Incur generics
and the Scalar OpenAPI response index signature. Upgrading Incur alone reproduced all three diagnostics.
Use the release procedure for final-source review and a clean candidate, then verify preview tags and
repeat the external workflow against the published pins. Keep the default channel reserved for stable.
