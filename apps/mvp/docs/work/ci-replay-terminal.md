---
title: "Smithers CI replay feedback"
status: done
area: ci
owner: codex-terminal
updated: 2026-12-13
links:
  - "../../../../packages/ci/docs/reference/cli.md"
---

Smithers CI compares paired passing commits in text, HTML and JSON. A
mismatch or an interrupted sample suppresses the median. Progress updates
stay on standard error.

The executable uses a private @smthrs/flow journal and atomic checkpoints per
background attempt. A resumed attempt revalidates its revision and runner,
then repeats the full plan. Partial timing samples stay in their original
attempt because replay cleanup discards the cache they depended on.
