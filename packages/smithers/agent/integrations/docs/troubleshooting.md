---
title: "Troubleshooting"
description: "GitHub credentials, refusal, replay, and uncertain writes."
---

Missing GitHub credentials fail before any request. Configure
`SMITHERS_GITHUB_TOKEN` or `GITHUB_TOKEN` in the host. Explicit client
configuration and a supplied environment take precedence.

## A comment appeared twice

The [quickstart](./quickstart.md) builds a new in-memory engine on each run.
Reusing its `executionId` cannot recover the previous journal. To replay
recorded results after a restart, reconnect to the same
[persistent store](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine-store/docs/quickstart.md).

## A write failed

- With `outcomeUnknown: true`, GitHub may have applied the write. Check the
  issue or [look up the write marker](./guides/github.md#write-issues-and-comments-idempotently)
  before posting again. A retryable failure can still have an unknown outcome.
- When GitHub refuses a request due to a rate limit, honor
  `retryAfterMillis` if present. Only a step with a retry policy can retry
  automatically. `CommentOnIssue` leaves the decision to its caller.
- When the [GitHub proxy](./guides/github.md#stay-inside-githubs-rate-limits)
  refuses a call locally, wait until `details.retryAt`. The request never
  reached GitHub.

## Webhook redelivery

Shared webhook receivers must preserve signed bytes, reject oversized bodies
before ingestion, and key each delivery with `Core.Channel.signedBodyKey` for
replay protection, never with an unsigned delivery header.
