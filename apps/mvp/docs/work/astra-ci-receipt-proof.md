---
title: Verify CI receipt reduction through GitHub reporting
status: done
area: ci
owner: codex-astra-formal
updated: 2026-12-18
links: []
---

The live verifier and GitHub writer had separate proofs. The handoff between
them lacked a proof that reducing individual target results into counts
preserves the conditions for success.

`Summary.counts` accounts for every result. `Summary.green_iff` connects the
live verdict to the writer for a decoded receipt. The model abstracts away
schema decoding, transport, timing and diagnostics. The differential test
checks 98 summaries against the production reducer and writer with both
successful and failed job results. Six cases exercise absent plans, a
mismatched head, empty input and the 8192-unit size boundary. No runtime
behavior changes.
