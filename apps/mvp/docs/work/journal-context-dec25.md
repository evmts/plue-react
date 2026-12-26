---
title: Avoid repeated rule serialization on ordinary journal records
status: done
area: flows
owner: release-journal-context-dec25
updated: 2026-12-25
links: []
---

Profile the workflow monitor and compare the journal's text and object
results under the standard, diagnostic and custom policies.

The workflow monitor spent time serializing four rule shapes per ordinary
string. Check the immutable, non-global pattern before comparing the full
rule shape. Recheck on every match, including after a custom rule changes.

The Node 26.15.1 and Bun 1.4.1 runs each agreed with the previous outputs
on 3,072 comparisons. On the Pro the median for 32 ordinary events fell
from 811 to 570 microseconds on Node, across nine paired samples. Long
strings were about even. The journal matrix and all seven benchmarks passed.
