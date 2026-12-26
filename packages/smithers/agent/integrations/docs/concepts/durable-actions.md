---
title: "Durable actions"
description: "What makes a client call a journaled flow step: plan nodes, implementation layers, the irreversible tier, and the IntegrationFailure schema."
sidebar:
  order: 3
---

An action makes a client call a step in a flow. Once a step's result is
recorded, the engine can replay it for the same execution. The
[quickstart](../quickstart.md) builds a fresh `FlowEngine.layerMemory` each
time, so running it again can post a second comment. For replay after a
restart, reopen the [same persistent store](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine-store/docs/quickstart.md)
with the same execution ID and inputs.

GitHub can accept a write before the engine records the result. In that
case check GitHub before repeating an unkeyed write, even with a persistent
store. See [flows and actions](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/concepts/flows-and-actions.md)
and [the flow API](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/api.md).

## Declaration, call, layer

Each provider declares its actions with `Action.make`: its tag, its payload
schema, its success schema, and `Core.ActionFailure.Failure` as its error
schema.

| Action                           | Tag                                    |
| -------------------------------- | -------------------------------------- |
| `GitHub.Actions.CommentOnIssue`  | `integrations/github/comment-on-issue` |
| `GitHub.Actions.AddLabels`       | `integrations/github/add-labels`       |
| `GitHub.Actions.UpsertComment`   | `integrations/github/upsert-comment`   |
| `GitHub.Actions.CheckRun`        | `integrations/github/check-run`        |
| `GitHub.Actions.LinkPullRequest` | `integrations/github/link-pr`          |

A flow body calls `CommentOnIssue.call(payload)`, which records a plan node
and runs nothing. The node demands a requirement that only the matching
implementation layer answers, so a composition that forgot the layer fails to
compile rather than at run time. `GitHub.Actions.layer` implements the actions
over the provider's client in context; the client is supplied separately,
through its own `layer`.

## The irreversible tier

Every action is `tier: "irreversible"`. The remote side has acted by
the time the call returns: the comment is visible, the issue notifies its
team, the message may already have been read. Deleting the evidence
afterwards is a different call with a different outcome, so the engine never
retries an unkeyed one on its own.

## The engine is the only retry

The clients never repeat a request. Every retry is the flow engine's: the
`retryPolicy` of the step that made the call decides whether there is another
attempt. A persistent engine records the attempt count so a restart can
resume the retry schedule. The client classifies the failure for that policy.

- A rate limit is `retryable` for every method. A refused request was not
  performed, so repeating it is safe. The server's `Retry-After`, or for an
  exhausted budget its `x-ratelimit-reset`, capped at one minute, becomes
  `retryAfterMillis`, and the engine waits that instead of its backoff.
- A 5xx or a dropped connection on a read is `retryable`, with a 5xx's
  `Retry-After`.
- A 5xx or a dropped connection on a write (a POST, PATCH, PUT, DELETE, or a
  GraphQL mutation) is not. The provider may have committed it and lost the
  answer, so the failure reports `outcomeUnknown` rather than posting the
  comment twice. A caller that knows its endpoint is idempotent opts in with
  `retryUnsafeWrites` on `GitHubClient.request`.

`CommentOnIssue` declares no retry policy, so a rate-limited comment fails
with the server's `retryAfterMillis` and a flow may call again once it has
passed.

## Keyed write-back

The GitHub write-back actions
read before they write, which makes a repeat safe. They declare an
`idempotencyKey` and `Core.ActionFailure.retryPolicy`, so the engine repeats
one after a rate limit, a lost answer, or a process that died mid-step. One
write reaches GitHub at most three times:

- `AddLabels` adds only the labels the issue lacks.
- `UpsertComment` matches both the hidden first line `<!-- smithers:key=... -->`
  and the author. Pass `author: { login }` for a user token or
  `author: { appId }` for an installation token. Omit `key` to keep one
  progress comment per execution. To share one across runs, supply a stable
  key recorded before the write.
- `CheckRun` requires the authenticated App’s numeric `appId`, finds its run
  by that App and `external_id`, and updates it; without a `key`,
  the running execution's run of that name. Writing check runs needs a GitHub
  App installation token.
- `LinkPullRequest` uses GitHub’s `addCloseIssueReferences` mutation, preserving
  the description. Existing closing keywords and manual links are left alone.
  Servers without this mutation fail without a description edit.

A listed record that cannot be decoded fails reconciliation before any write;
it is never silently discarded as evidence that a previous write is absent.

GitHub does not enforce the comment marker or `external_id` as unique, so a
write still in flight when the repeat reads can land after it and leave two.
The retry backoff narrows that window; it does not close it.

## The journaled failure

`IntegrationError` is a class, and a class cannot cross the journal. A
durable action has to write its failure down and read it back after a
restart, so the action boundary uses a schema instead:
`Core.ActionFailure.Failure`, two tagged errors with the same fields.

The engine decides retries from a failure's tag, against the policy's
`nonRetryable` list, so the classification crosses as the tag.
`RetryableIntegrationFailure` is a failure another attempt may clear: a rate
limit, a 5xx or lost connection on a repeatable request, or a lost write in a
step that reads before it writes. `IntegrationFailure` is every other failure,
and `retryPolicy` lists its tag as non-retryable, so the engine reports it at
once. The client decides which, once; nothing else re-decides.

The fields are the ones an operator reads after a restart:

| Field                 | Meaning                                                                     |
| --------------------- | --------------------------------------------------------------------------- |
| `reason`              | The machine-readable classification, from the `IntegrationError` list.      |
| `message`             | Provider text already safe to persist, capped at 512 characters.            |
| `retryable`           | Whether another attempt could clear it.                                     |
| `outcomeUnknown`      | The write may already have been applied. Absent when it definitely was not. |
| `deliveredMessageIds` | Ids a partially completed external delivery already produced.               |
| `retryAfterMillis`    | How long the server asked to wait before another attempt.                   |

`outcomeUnknown` is the difference between "this did not happen" and "nobody
knows", and an operator deciding whether to run the step again needs it, so
it crosses the journal rather than living only on the client error.

`retryAfterMillis` crosses the journal under the name the engine's
`RetryPolicy.decide` reads, so a resumed run still waits what the server asked.

The conversion into the schema is total. `fromIntegrationError` reports any
failure that is not a well-formed `IntegrationError` (a forged name, a reason
this build cannot encode, a value that cannot even be stringified) as a
non-retryable `delivery-failed` rather than throwing inside
`Effect.mapError`, where a throw would become a defect. The persisted text is
the error's `summary` rather than its `message`, so one provider's failures
do not carry a documentation URL the others' do not. `toIntegrationError`
converts back to the class, for a caller that wants `isRetryable` or the
control-plane mappings.

## Write your own action

An application that needs an endpoint these actions do not cover writes its
own `Action.make` over the same client, with `error: Core.ActionFailure.Failure`,
`retryPolicy: Core.ActionFailure.retryPolicy`, and its client errors mapped
with `fromIntegrationError`. Pass `{ reconciles: true }` only when the step
reads before it writes, so a lost write is safe to repeat. That is the intended extension point, not
a gap: the client is the reusable part, and the action is a thin declaration
plus a `toLayer` implementation. The [API reference](../api.md) lists the
client methods available to build on.
