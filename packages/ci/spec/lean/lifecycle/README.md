# CI lifecycle models

Run `pnpm run verify:lean` in `packages/ci` with Lean 4.32.0 installed. The command requires Lean, checks every
module with warnings as errors, audits each named theorem with `#print axioms`, and compares the generated tables
with `test/fixtures/lifecycle.json`. The only permitted axioms are `propext`, `Classical.choice` and `Quot.sound`.
Set `LEAN` to the path of the pinned executable if necessary.

After an intentional specification change, run `node spec/lean/lifecycle/check.mjs --write`. Review the affected
table and the corresponding production test together. The ordinary Vitest suite checks the source and fixture
digest and compares the tables with production even on machines without Lean. It also rechecks the proofs when
Lean is available. A fixture comparison alone cannot establish a theorem.

| Model       | Safety property                                                                                         | Production observations |
| ----------- | ------------------------------------------------------------------------------------------------------- | ----------------------: |
| Activity    | A new replay clears old jobs. Ending a pass hides progress.                                             |                     140 |
| Framing     | A rejected coordinator stream stays rejected. Every emitted payload fits its byte limit.                |                     648 |
| Live        | Green requires a fresh checkout and successful, unique results covering the plan.                       |                   2,920 |
| Mcp         | An oversized UTF-16 frame stays invalid through the next newline. The next frame starts clean.          |                     864 |
| Policy      | The requested stage cannot lower the detected stage. Shadow decisions cannot drop a live target.        |                     618 |
| Progress    | A repeated pass earns no extra credit. The first failure stops risk updates.                            |                      16 |
| Recovery    | Terminal receipts override liveness. Reportable runs cannot resume.                                     |                     324 |
| Reporting   | GitHub success requires matching job, revision and complete receipt.                                    |                   1,000 |
| Retries     | Mixed attempts are flaky. Merging shards preserves a failure.                                           |                     593 |
| SavedWorker | A verified report is required for success. The controller starts only readable attempt numbers.         |                     106 |
| Stall       | Work or output resets the quiet window. Missing readings cannot establish a stall.                      |                   1,600 |
| Summary     | Counts cover all rows. A green report requires live success on the same revision and a successful job.  |                      98 |
| Worker      | Only an accepted handshake can enqueue work. Cancellation preserves order and shutdown seals the queue. |                       7 |
| Worktree    | Edits, ignored files, sessions, another HEAD or hidden index flags prevent cleanup.                     |                     432 |

For Recovery, the owner input represents worker liveness. After a stale heartbeat and a stop request, the
controller checks the SQLite lease. A released lease supplies a dead owner even if the PID has been reused.
The receipt still wins if the worker finished while the controller checked the lease.

Theorems quantify over the inputs specified in each module. The executable examples cover finite domains,
including boundary values and reachable success and failure cases. They test the connection to TypeScript and
VibeLang. They do not prove that all possible executions of the implementation match the models. In particular,
the models abstract away process scheduling, filesystem atomicity, model training and transport delivery.
