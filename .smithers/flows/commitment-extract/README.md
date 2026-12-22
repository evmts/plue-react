# Chat commitments

Use `commitment-extract` to record work promised in one message. Use
`commitment-verify` to review the list, attach evidence or resolve a dispute.
Each is an independent Smithers file flow. Both use the same local store.
Neither makes a model call or installs hooks.

## Review open work

From the root of a trusted Smithers checkout with workspace dependencies installed,
use the Node version in `.node-version` and the local CLI. The local host needs
write access to `.flows/` and the [native filesystem helper](../../../packages/smithers/docs/reference/cli/README.md#running-a-checkouts-flow).
Use a local environment with `SMITHERS_REMOTE` unset.

```sh
pnpm exec smthrs flow start commitment-verify --root "$PWD" --data '{"evidence":[]}' --wait --json
```

Look for a completed run. After each command, use the run ID from its receipt
to read the result. For example, for a receipt with ID `run-1`, run
`pnpm exec smthrs runs output run-1 --root "$PWD" --json`.

- **My work** appears in `userOutstanding`. **Agent work** appears in `agentOutstanding`.
- **Needs review** appears in `disputed`. These items remain in the owner's
  outstanding list. Inspect the evidence, reason and context before deciding.
- Use `effectiveStatus` to include human decisions. An empty store returns empty lists.

## Try one request

Use a synthetic message in a fresh checkout. The first run should return one ID
in `added`. A replay should leave one record. Use the returned commitment ID
in place of `c-XXXX` below.

```sh
pnpm exec smthrs flow start commitment-extract --root "$PWD" --wait --json \
  --data '{"message":{"role":"user","text":"Please fix the parser.","messageId":"msg-1","timestamp":"2026-12-21T00:00:00Z","context":"demo/parser"}}'
```

An agent's claim requires review. The next result should show one disputed
agent item with its evidence.

```sh
pnpm exec smthrs flow start commitment-verify --root "$PWD" --wait --json \
  --data '{"evidence":[{"id":"ev-1","commitmentId":"c-XXXX","type":"claim","ref":"run-123","detail":"Agent reports parser fixed","timestamp":"2026-12-21T01:00:00Z"}],"agentRunSettled":"completed","runId":"run-123","commitmentIds":["c-XXXX"]}'
```

After checking the work, confirm it with `accomplished` or reopen it with
`open`. Reopening permits fresh evidence. A confirmed item moves to
`accomplished` and leaves the open lists. Run the review command again to check persistence.

```sh
pnpm exec smthrs flow start commitment-verify --root "$PWD" --wait --json \
  --data '{"evidence":[],"overrides":[{"commitmentId":"c-XXXX","verdict":"accomplished","timestamp":"2026-12-21T02:00:00Z"}]}'
```

## Connect a local host

The adapters are opt-in. Starting a flow does not subscribe the host to future
messages. Both flows set `modelInvocable: false`. Keep the launch callback
and the human review channel under host control.

1. Import `ingestMessage` from [flow.ts](flow.ts). On message admission, call
   `ingestMessage(message, launchExtract)` once with the new message. Have
   `launchExtract` submit its payload to `commitment-extract` in the background.
   Supply a stable message ID, sender role, timestamp and project/thread context.
   Keep the original IDs associated with the agent run when a later acknowledgment
   is deduplicated.
2. Import `onRunSettled` from [the verifier](../commitment-verify/flow.ts).
   Bind the expected agent run ID and the commitment IDs it owns. Call
   `onRunSettled(event, expectedRunId, commitmentIds, evidence, launchVerify)`
   from a local [control event](../../../packages/smithers/control/src/ControlSchema.ts)
   consumer. Have `launchVerify` submit the payload to `commitment-verify`.
   Only `control.run.completed`, `control.run.failed` and `control.run.cancelled`
   for that run trigger verification. Event payloads cannot supply overrides.
   Exclude the tracker's own runs.
3. Map trusted checks to evidence with a stable ID, commitment ID, timestamp,
   reference and short detail. The verifier evaluates supplied records. It
   does not fetch a reference or run tests itself. Keep agent reports as
   `claim` and accept `overrides` only from the person reviewing the work.

| Observation                                                                               | Result                |
| ----------------------------------------------------------------------------------------- | --------------------- |
| New request, or a failed check without contradictory evidence                             | Open                  |
| Partial evidence, or a scoped stop without evidence for open agent work                   | Uncertain             |
| Agent claim, agent pass submitted at stop, explicit dispute, or conflicting pass and fail | Disputed until review |
| Independent passing evidence without conflict or a human confirmation                     | Accomplished          |

## Scope and privacy

Extraction recognizes common English requests and first-person commitments.
It skips fenced code, quoted lines and delegation wrappers. A normalized action,
owner and context identify the item. `Fix the parser` and `Repair the parser`
can match. Use distinct contexts for repeated tasks in different projects or
iterations. Ambiguous phrasing can produce missed or merged items. Use
`Cancel update the config` for a unique target or a correction such as
`Actually, I'll update the auth system with new tokens` to replace earlier work.

Keep inputs small. Supply only the current message and relevant evidence.
The local Smithers journal may retain flow inputs and results, including
message text. Shell commands can also appear in history. Use synthetic data
for examples, redact sensitive content before launch and avoid remote hosts.
The default store is the gitignored `.flows/commitments.json` in the working
directory. A trusted host can set `COMMITMENT_STORE` to a private path shared
by both flows. Use one store per person.

## Limits, recovery and upgrades

Version 1 supports 500 commitments, 50 evidence entries per item and messages
up to 16,384 JavaScript string units. The recent message ledger is bounded.
Back up the file privately before an upgrade. Preserve the version 1 file
across compatible upgrades. An unreadable or incompatible file stops the run.
Restore a known good copy before retrying. Both `commitment/ExtractFailed`
and `commitment/VerifyFailed` request operator help. These errors can cover
input limits, store capacity or a file problem. Inspect the failure and correct
its cause before replaying the action.

The writer creates a private temporary file and renames it under an exclusive
lock. If the lock is busy, wait for the active writer before retrying.
Only remove a stale `.flows/commitments.json.lock` after confirming the writer
has stopped. To reset a disposable demo, remove its store after all writers
exit. This leaves the Smithers run journal intact.

The flows use `@smthrs/flow` for declarations and actions, `@smthrs/plan`
for captured callbacks and Effect Schema for validation. Run the fixtures with
`node --import vibelang/register --test .smithers/flows/commitment-extract/flow.test.ts`.
