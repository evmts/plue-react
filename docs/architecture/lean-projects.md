---
lifecycle: evergreen
owner: Will
verified: 2026-12-25
---

# Lean models and implementation tests

If you change a rule such as how the journal counts bytes, check it in two places.
A Lean theorem states a property of the model under its hypotheses. A comparison
test runs the model and the implementation on the same inputs. The test can find
a disagreement even when every theorem builds. Agreement on the tested inputs
still leaves other inputs unchecked.

## Try a journal entry

Start at the repository root with Lake on your path. The projects pin Lean 4.32.0
in their own `lean-toolchain` files. Run Lake in the selected project so Elan
can pick up its pin.

```sh
cd packages/smithers/flows/journal/spec/lean/journal
lake build --wfail
printf '%s\n' '{"op":"entryBytes","payload":[65]}' '{"op":"entryBytes","payload":[]}' | lake exe journal-spec
```

The [driver](../../packages/smithers/flows/journal/spec/lean/journal/Main.lean)
reads one request per line. Look for these two responses in order.

```jsonl
{"ok":7}
{"ok":6}
```

The first payload contains the UTF-16 code unit for `A`. The second is empty.
[The byte calculation](../../packages/smithers/flows/journal/spec/lean/journal/JournalSpec/Basic.lean)
counts the two JSON quotes and four bytes for `null` metadata in both cases.
The letter adds one UTF-8 byte.

To compare the model with the SQL journal, start again at the repository root
in an installed workspace with the Node SQLite driver available.

```sh
cd packages/smithers/flows/journal
pnpm exec vitest run test/Journal.lean-diff.test.ts
```

Check that the tests actually ran. If both Lake and the built executable are
missing, the journal suite skips the comparison. On a disagreement, keep the
failing input, compare the driver’s decoding with the test’s encoding, and
check the intended rule before changing either side.

## Audit a reference fixture

Six models also ship JSON tables for implementation tests. A proof-only edit
can leave the table values unchanged and still invalidate the fixture. Its
digest covers the model files, `Main.lean`, `lean-toolchain`, `lakefile.toml`,
`check.mjs` and the table data.

For example, start at the repository root with Node and the pinned Lean
toolchain available. Run the billing check in a subshell so Elan picks up
the local pin and the parent shell stays at the repository root.

```sh
(cd apps/mvp/spec/lean/billing && node check.mjs)
```

A successful run reports the number of proofs and reference tables. The
checker verifies the digest, compiles the models with warnings treated as
errors, audits the axioms used by each theorem and compares newly computed
tables with the stored fixture. Read each theorem's hypotheses when applying
it. For example, `checkout_single_settlement` in
[BillingLedger.lean](../../apps/mvp/spec/lean/billing/BillingLedger.lean)
assumes an applied credit with a checkout session ID. Its conclusion concerns
a second settlement for that same session.

The table pairs each checker with the fixture it owns. Run `node check.mjs`
in the directory containing the checker.

| Model | Checker | Fixture |
| --- | --- | --- |
| Billing | [billing/check.mjs](../../apps/mvp/spec/lean/billing/check.mjs) | [billing.json](../../apps/mvp/tests/fixtures/billing.json) |
| Cloud gifts | [cloud_gifts/check.mjs](../../apps/sh/spec/lean/cloud_gifts/check.mjs) | [cloud_gifts.json](../../apps/sh/test/fixtures/cloud_gifts.json) |
| Cloud sessions | [cloud_sessions/check.mjs](../../apps/sh/spec/lean/cloud_sessions/check.mjs) | [cloud_sessions.json](../../apps/sh/test/fixtures/cloud_sessions.json) |
| Worker lifecycle | [lifecycle/check.mjs](../../packages/ci/spec/lean/lifecycle/check.mjs) | [lifecycle.json](../../packages/ci/test/fixtures/lifecycle.json) |
| Remote cache | [remote_cache/check.mjs](../../packages/smithers/build/build-cli/spec/lean/remote_cache/check.mjs) | [remote_cache.json](../../packages/smithers/build/build-cli/test/fixtures/remote_cache.json) |
| CAS and cobuild | [cas_cobuild/check.mjs](../../packages/smithers/build/infra/spec/lean/cas_cobuild/check.mjs) | [cas-cobuild.json](../../packages/smithers/build/infra/worker/test/fixtures/cas-cobuild.json) |

If the digest is stale, inspect the input changes first. For an intentional
update, run `node check.mjs --write` in that model directory, review the
fixture diff and run `node check.mjs` again. A digest-only change is different
from a change in the expected table values. Run the linked implementation
test below to check the behavior on the other side of the comparison.

The `--test` mode can report fixture integrity only when `lean` is missing
and `LEAN` is unset. It still rejects stale inputs. Use the command without
`--test` when you need to confirm that Lean ran.

## Find a model

Open the Lake configuration to locate the project directory and executable.
Run `lake build --wfail` there. Each proof link points to the file containing
the named declaration. The test link shows how the implementation is compared
with that project. The listed theorem is one example of what the model proves.

### Apps

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`billing-spec`](../../apps/mvp/spec/lean/billing/lakefile.toml) | Checkout accounting | [`completeCheckout_accounts`](../../apps/mvp/spec/lean/billing/BillingLedger.lean) | [Billing](../../apps/mvp/worker/billing/Billing.lean-diff.test.ts) |
| [`mcp-and-stack-spec`](../../apps/mvp/spec/lean/mcp_and_stack/lakefile.toml) | Distinct role ranks | [`rankOf_injective`](../../apps/mvp/spec/lean/mcp_and_stack/McpAndStackSpec/Theorems.lean) | [McpAndStack](../../apps/mvp/worker/McpAndStack.lean-diff.test.ts) |
| [`cloud-gifts-spec`](../../apps/sh/spec/lean/cloud_gifts/lakefile.toml) | Gift state transitions | [`step_preserves_invariant`](../../apps/sh/spec/lean/cloud_gifts/CloudGifts.lean) | [CloudGift](../../apps/sh/test/CloudGift.lean-diff.test.ts) |
| [`cloud-sessions-spec`](../../apps/sh/spec/lean/cloud_sessions/lakefile.toml) | Operations on a terminal hub | [`hub_terminal_absorbs_hub_ops`](../../apps/sh/spec/lean/cloud_sessions/HostedFencing.lean) | [CloudSessions](../../apps/sh/test/CloudSessions.lean-diff.test.ts) |
| [`wiki-spill-spec`](../../apps/vibelang/spec/lean/wiki_spill/lakefile.toml) | Wiki text round trips | [`unescape_escape`](../../apps/vibelang/spec/lean/wiki_spill/WikiSpillSpec/Theorems.lean) | [WikiSpill](../../apps/vibelang/test/WikiSpill.lean-diff.test.ts) |

### CI

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`decompose-spec`](../../packages/ci/spec/lean/decompose/lakefile.toml) | Nonempty shell quoting | [`quote_ne_nil`](../../packages/ci/spec/lean/decompose/DecomposeSpec/Theorems.lean) | [Decompose](../../packages/ci/test/decompose/Decompose.lean-diff.test.ts) |
| [`generate-apply-spec`](../../packages/ci/spec/lean/generate_apply/lakefile.toml) | Joining command fragments | [`joinWith_cons_cons`](../../packages/ci/spec/lean/generate_apply/GenerateApplySpec/Theorems.lean) | [GenerateApply](../../packages/ci/test/apply/GenerateApply.lean-diff.test.ts) |
| [`inventory-spec`](../../packages/ci/spec/lean/inventory/lakefile.toml) | Deterministic inventory evaluation | [`evaluate_deterministic`](../../packages/ci/spec/lean/inventory/InventorySpec/Theorems.lean) | [Inventory](../../packages/ci/test/inventory/Inventory.lean-diff.test.ts) |
| [`ci-lifecycle`](../../packages/ci/spec/lean/lifecycle/lakefile.toml) | Resetting worker activity | [`reset_erases_history`](../../packages/ci/spec/lean/lifecycle/Activity.lean) | [Lifecycle](../../packages/ci/test/Lifecycle.lean-diff.test.ts) |
| [`report-replay-spec`](../../packages/ci/spec/lean/report_replay/lakefile.toml) | Where parsing stops | [`takeWhile_append_stop`](../../packages/ci/spec/lean/report_replay/ReportReplaySpec/Theorems.lean) | [ReportReplay](../../packages/ci/test/report/ReportReplay.lean-diff.test.ts) |
| [`select-shard-spec`](../../packages/ci/spec/lean/select_shard/lakefile.toml) | Shard membership | [`chosenFrom_subset`](../../packages/ci/spec/lean/select_shard/SelectShardSpec/Theorems.lean) | [SelectShard](../../packages/ci/test/select/SelectShard.lean-diff.test.ts) |

### Agent workflows

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`chain-spec`](../../packages/smithers/agent/chain/spec/lean/chain/lakefile.toml) | Well-formed chain text | [`isWellFormed_iff`](../../packages/smithers/agent/chain/spec/lean/chain/ChainSpec/Theorems.lean) | [Chain](../../packages/smithers/agent/chain/test/Chain.lean-diff.test.ts) |
| [`cron-spec`](../../packages/smithers/agent/triggers/spec/lean/cron/lakefile.toml) | Finding the next matching time | [`firstFrom_some`](../../packages/smithers/agent/triggers/spec/lean/cron/CronSpec/Theorems.lean) | [Cron](../../packages/smithers/agent/triggers/test/Cron.lean-diff.test.ts) |

### Builds

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`observed-reads-spec`](../../packages/smithers/build/build-cli/spec/lean/observed_reads/lakefile.toml) | Membership after deduplication | [`mem_dedup`](../../packages/smithers/build/build-cli/spec/lean/observed_reads/ObservedReadsSpec/Observe.lean) | [ObservedReads](../../packages/smithers/build/build-cli/test/ObservedReads.lean-diff.test.ts) |
| [`remote-cache-spec`](../../packages/smithers/build/build-cli/spec/lean/remote_cache/lakefile.toml) | Cache operation group transitions | [`step_preserves_wellFormed`](../../packages/smithers/build/build-cli/spec/lean/remote_cache/OperationGroup.lean) | [RemoteCache](../../packages/smithers/build/build-cli/test/RemoteCache.lean-diff.test.ts) |
| [`cas-cobuild-spec`](../../packages/smithers/build/infra/spec/lean/cas_cobuild/lakefile.toml) | Partial writes to the build cache | [`protocolPut_rejects_partial_write`](../../packages/smithers/build/infra/spec/lean/cas_cobuild/CasStore.lean) | [cas-cobuild](../../packages/smithers/build/infra/worker/test/cas-cobuild.lean-diff.test.ts) |

### Flows

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`canonical-spec`](../../packages/smithers/flows/canonical/spec/lean/canonical/lakefile.toml) | Asymmetry of canonical ordering | [`lt_asymm`](../../packages/smithers/flows/canonical/spec/lean/canonical/CanonicalSpec/Theorems.lean) | [Canonical](../../packages/smithers/flows/canonical/test/Canonical.lean-diff.test.ts) |
| [`capability-spec`](../../packages/smithers/flows/capability/spec/lean/capability/lakefile.toml) | Selector coverage | [`covers_refl`](../../packages/smithers/flows/capability/spec/lean/capability/CapabilitySpec/Theorems.lean) | [Capability](../../packages/smithers/flows/capability/test/Capability.lean-diff.test.ts) |
| [`flow-spec`](../../packages/smithers/flows/flow/spec/lean/flow/lakefile.toml) | Retry jitter cases | [`jitter_cases`](../../packages/smithers/flows/flow/spec/lean/flow/FlowSpec/Theorems.lean) | [Flow](../../packages/smithers/flows/flow/test/Flow.lean-diff.test.ts) |
| [`journal-spec`](../../packages/smithers/flows/journal/spec/lean/journal/lakefile.toml) | Sequence numbers of stored entries | [`lt_nextSeq`](../../packages/smithers/flows/journal/spec/lean/journal/JournalSpec/Theorems.lean) | [Journal](../../packages/smithers/flows/journal/test/Journal.lean-diff.test.ts) |
| [`keys-spec`](../../packages/smithers/flows/keys/spec/lean/keys/lakefile.toml) | Equality under key ordering | [`eq_of_not_lt`](../../packages/smithers/flows/keys/spec/lean/keys/KeysSpec/Theorems.lean) | [Keys](../../packages/smithers/flows/keys/test/Keys.lean-diff.test.ts) |
| [`reference`](../../packages/smithers/flows/merge-queue/lean/lakefile.toml) | Queued and terminal states | [`Status.queued_not_terminal`](../../packages/smithers/flows/merge-queue/lean/MergeQueue/Compact.lean) | [Reference](../../packages/smithers/flows/merge-queue/test/Reference.test.ts) |
| [`patterns-spec`](../../packages/smithers/flows/patterns/spec/lean/patterns/lakefile.toml) | Committed steps form a prefix | [`forward_committed_prefix`](../../packages/smithers/flows/patterns/spec/lean/patterns/PatternsSpec/Theorems.lean) | [Patterns](../../packages/smithers/flows/patterns/test/Patterns.lean-diff.test.ts) |
| [`time-travel-spec`](../../packages/smithers/flows/time-travel/spec/lean/time_travel/lakefile.toml) | Preserving visited IDs | [`visit_ids_mono`](../../packages/smithers/flows/time-travel/spec/lean/time_travel/TimeTravelSpec/Theorems.lean) | [TimeTravel](../../packages/smithers/flows/time-travel/test/TimeTravel.lean-diff.test.ts) |

### Protocols and clients

| Executable | Property | Example proof | Comparison |
| --- | --- | --- | --- |
| [`mcp-protocol-spec`](../../packages/smithers/mcp/spec/lean/mcp_protocol/lakefile.toml) | Item validation | [`checkItems_none_iff`](../../packages/smithers/mcp/spec/lean/mcp_protocol/McpProtocolSpec/Theorems.lean) | [McpProtocol](../../packages/smithers/mcp/test/McpProtocol.lean-diff.test.ts) |
| [`notifications-spec`](../../packages/smithers/notifications/spec/lean/notifications/lakefile.toml) | Rejected notifications leave state unchanged | [`admit_rejected_unchanged`](../../packages/smithers/notifications/spec/lean/notifications/NotificationsSpec/Theorems.lean) | [Notifications](../../packages/smithers/notifications/test/Notifications.lean-diff.test.ts) |
| [`repo-paths-spec`](../../packages/smithers/ui/repo-view/spec/lean/repo_paths/lakefile.toml) | Path splitting at a slash | [`splitSlash_append`](../../packages/smithers/ui/repo-view/spec/lean/repo_paths/RepoPathsSpec/Theorems.lean) | [RepoPaths](../../packages/smithers/ui/repo-view/test/RepoPaths.lean-diff.test.ts) |
