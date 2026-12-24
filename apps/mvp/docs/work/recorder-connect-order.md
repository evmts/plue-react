---
title: Explain a connection that starts before its listener
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/build/build-cli/src/internal/ObservedReads.ts
  - ../../../../packages/smithers/build/build-cli/test/ObservedReadsTraceEdges.test.ts
---

A native trace can list a successful connection before the bind that may
have answered it. Preserve the refusal and the outside flag while explaining
the ambiguity. Test the same ordering in both trace formats.

The native recorder keeps the order at entry and can fill in a successful
result after another thread binds the socket. The reader used to name an
outside program as the only possible peer. It now reports both possibilities
for a successful native connection with a later bind at that path. The
absolute order of completed strace calls still matters. Failed binds,
datagrams, abstract sockets and unrelated paths keep their old behavior.

A sealed trace reproduced the diagnostic before the change. The regression
checks both the refusal and the outside flag. The Linux thread race still
needs confirmation in hosted CI.
