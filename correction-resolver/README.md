# Correction resolver pilot

Two Smithers flows. `correction-resolver` takes dated records and a question, finds the best matching section, and
follows its corrections to the decision in force. `correction-resolver-pilot` compares that with four baselines on 60
invented questions. Nothing here reads files, calls a model or uses the network, except `census.ts`, which reads a
checkout you name.

## Status: blocked on the frozen count

The wiki frozen at `36c1677` was not reachable: that revision is not in the public repository. Its supersessions have
**not** been counted, so the pilot reports `blocked` even though the synthetic benchmark passes. Someone with access
counts them and runs:

    node --import vibelang/register main.ts --frozen-supersessions <count>

## Results

| Method                   | Superseded, of 30 | Control, of 30 | False warnings | Wrong with no warning |
| ------------------------ | ----------------- | -------------- | -------------- | --------------------- |
| **Resolver**             | **28**            | 28             | 2              | 2                     |
| Newest of the close hits | 20                | 24             | 0              | 10                    |
| Banner, link opened once | 17                | 28             | 2              | 8                     |
| Banner, warning only     | 0                 | 30             | 8              | 8                     |
| Plain search             | 0                 | 30             | 0              | 30                    |

Go needs 27 superseded cases, 6 more than the best baseline, and at most 2 false warnings. The pilot is killed by fewer
than 10 genuine supersessions or a baseline at 25. These thresholds are imagined.

**The margin depends on the case mix, which the author chose.** Newest-wins fails only on the 10 topics that have a
later note deciding nothing. Remove those notes and it scores 30, which triggers the kill rule; a test pins this. The
resolver's own four errors are also a chosen share: two replacements nobody linked and two links with no scope. One
more unscoped link among the controls would break the false-warning limit. Measure these rates on real records before
trusting the result.

## What public records show

`public-census.json` lists 12 supersessions read by hand from the public decision records. It is a proxy, not the frozen
wiki, and not exhaustive. The old record names its successor in 9, only the successor names it in 2, and 1 has no link.
All 12 replace part of a record, so a link needs a section. In these records the scope is prose, not data. No chain of
corrections to the same section was found, so the chain cases have no public example here. Check the quotes with:

    node --import vibelang/register census.ts <smithers checkout>

## Rules

- A link may be written on either record and may name a section on each side.
- A successor counts only if it exists, is accepted and is not older than the record it replaces.
- Two unrelated successors give `conflict`; a loop gives `cycle`. Neither returns a decision.
- A missing link cannot be detected. The old answer is returned with no warning.

## Tests

Copy this directory into `.smithers/flows/` of an installed Smithers checkout, then from there:

    node --import vibelang/register --test correction-resolver/flow.test.ts
