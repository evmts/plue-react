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
passes 92 summaries through production reduction and JSON decoding with both
successful and failed job results. No runtime behavior changes.
