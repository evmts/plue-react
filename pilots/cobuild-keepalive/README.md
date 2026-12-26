# Keep a shared build alive when its starter is cancelled

A standalone pilot against Smithers' cooperative builds (Cobuild). It changes no
Smithers source. It bundles the checkout's unmodified Cobuild session, lease and
local store, then compares today's behavior with a detached build owner.

## Result

After the one allowed fix, the pilot met every gate in [PROTOCOL.md](PROTOCOL.md).
It did not meet the literal p95 reading, which counts killed builders against
undisturbed solo builds.

| Seed 44, 200 trials | Gate | Run 1 | Run 2, after the fix |
| --- | --- | --- | --- |
| Wrong-key results | 0 | 0 | 0 |
| Stranded or misinformed branches | 0 | 0 | 0 |
| Duplicates, today / candidate | | 145 / 26 | 145 / 26 |
| Fewer duplicates | at least 80% | 82.1% | 82.1% |
| p95 to solo, same builder crashes | at most 1.10 | 1.069 | 1.014 |
| p95 to solo, no builder crashes | at most 1.10 | **1.145** | 1.000 |
| p95 of all trials to undisturbed solo | reported | 1.522 | 1.460 |

Of the 26 duplicates left, 25 restart a killed builder. The other is a branch that
joined after the last subscriber left. The fix starts one idle owner process with
each branch, so a build no longer waits for a process to start. That moves the
cost to branch start-up, which these times exclude.

## What happens today

The branch that acquires the lease also runs the build. When it is cancelled,
`PackageRunner` stops the build and `Lease.abandon` releases the local lease. A
waiting branch then takes over and starts again from zero. After a crash, peers
first wait for the lease to expire. `CobuildExecution.test.ts` covers this
takeover, so it is intended behavior.

## The candidate

- The starter acquires the lease and passes its owner nonce to a detached keeper,
  which runs the build and renews the lease.
- Every branch, the starter included, holds one local socket to the keeper. A
  cancelled or killed branch closes its socket.
- The keeper stops the build 100 ms after the last socket closes.
- The keeper compares the full key before it accepts a branch, and a branch
  checks the key and digest of the result it reads.
- If the keeper dies, the sockets close. After a refused reconnect, a branch
  releases the lease with the dead owner's nonce and one branch starts again.

## Run it

Linux, Node 22.19 or later, and a Smithers source tree:

```sh
npm install --ignore-scripts
SMITHERS_SOURCE=/path/to/smithers npm run bundle
npm test
npm run trials -- --seed 44 --out results/new.jsonl   # about 27 minutes
```

`TMPDIR` must be short: Unix socket paths are limited to about 100 bytes.

## Limits

- The build is a 1.5 s stand-in. Lease and poll times are scaled down from
  30 s / 10 s / 500 ms for both arms, so today's crash delay is not a product
  measurement.
- The 82.1% follows from the scripted mix. More builder crashes would lower it.
- Trials cover one machine and the local store. The remote coordinator, separate
  hosts, Windows and macOS were not tested.
- The `current` arm uses the real session but not the whole `PackageRunner`.
- The stand-in exits when its owner dies. Real compilers may not, so a product
  version must contain the process tree.
- The keeper keeps the starter's environment after the starter is cancelled. A
  product version must decide which credentials it may hold, how the build is
  shown and stopped, and whether cancelled work may still publish.
- Cobuild has no way to transfer a lease. The pilot reuses the owner nonce.
