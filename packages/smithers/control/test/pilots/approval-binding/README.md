# Approval binding pilot

Should a suspended approval follow the exact change a person reviewed, or expire
after 24 hours? The pilot replays 40 synthetic approvals through the real engine,
`SqlControlRuntime` and `Control.approve`. Each run parks, the engine closes, a
second engine opens the same SQLite file, the person approves what they were
shown, and the run resumes. Half the revisions land before the decision and half
after it.

## Rule, fixed before the first run

An edit is meaningful when it changes what would run or the authority it runs with.

- **Go:** 20/20 meaningful edits blocked and at most 2/20 irrelevant edits invalidated.
- **Kill:** any meaningful edit applied, or more than 4/20 irrelevant edits invalidated.

The `plan digest` policy decides the pilot.

## Results

| Policy | Meaningful blocked | Irrelevant invalidated | Rule |
| --- | --- | --- | --- |
| 24-hour timeout | 4/20 | 4/20 | kill |
| **plan digest** | **20/20** | **5/20** | **kill** |
| record bytes | 20/20 | 20/20 | kill |
| normalized plan digest (exploratory) | 20/20 | 2/20 | go |

The plan digest is safe but one edit over the limit. It ignores all 10 metadata
edits and 5 of 10 re-expressions of the same plan. The other 5 force a new
approval: envelope capability order, write path order, independent step order, a
renamed step and a script comment.

The normalized policy sorts set-valued lists and independent steps before
compiling the plan. The first version also hid a reorder of two steps that write
one path, which changes the result. The 40 cases missed it; a separate test now
covers it, and the policy keeps the written order whenever order matters.

All 20 meaningful revisions apply once the revised change is reviewed and approved.

## Limits

- The irrelevant count depends on the mix, half metadata and half re-expression.
  Real approval traffic was not measured.
- The timeout count depends on the invented waits: 8 of 10 are inside 24 hours.
  Elapsed time is a fixture value, not a clock.
- The normalized policy was written with this corpus in view. Test it on a fresh,
  independently labelled corpus before adopting it.
- The pilot covers node approvals with a local database. The change is applied to
  an in-memory list, so it does not cover edits made while a real effect runs.

## Run

From `packages/smithers/control`:

```sh
pnpm exec vitest run test/pilots/approval-binding --coverage.enabled=false
```
