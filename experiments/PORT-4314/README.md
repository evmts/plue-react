# PORT-4314: a review exam set on your own code

An experiment beside `.smithers/flows/review/seeded-bugs`. Point it at a folder of TypeScript. It seeds ordinary
functional defects into that code, keeps only those it can prove by running the code, adds look-alike edits that change
nothing, and grades a reviewer by executing what the reviewer says. It calls no model and uses no network.

```bash
node experiments/PORT-4314/demo.ts                       # the bundled sample
node experiments/PORT-4314/demo.ts path/to/src --seed 9  # your code; a new seed draws a new exam
node experiments/PORT-4314/demo.ts --export /tmp/exam    # base/, head/, label.json, as the corpus has them
node experiments/PORT-4314/compare.ts [folder ...]       # today's scorer against this one
node --test experiments/PORT-4314/test/exam.test.ts
```

It needs Node 22.18 or later and `typescript`. The code under exam runs in this process with the same rights as its own
tests, so use it only on code whose tests you would run.

## Why

Today a finding is correct when it lands within three lines of a planted bug, over 12 bugs and 4 controls. On the 14
functional fixtures, a reviewer that says "Consider whether this is correct." about every change scores F1 83.3%, above
the 53.3% of the package's offline seat. A correct fix anchored four lines away scores zero.

## How it decides

- **A bug** has a counterexample: a call whose result, outgoing calls, settling order, open timers or open handles
  differ from base, on fresh copies, twice. The edit must also pass the type checker. Edits with no counterexample are
  dropped and counted, not guessed.
- **A control** matches base on every probed input, in a top-level statement where the same inputs did expose a seeded
  bug.
- **A finding** counts when its `suggestionCode` restores base behaviour on every probed input, or when its replayable
  claim gives exactly the results it stated. Position is reported but earns nothing.
- **Skill** is proven recall minus the false-alarm rate on controls, with a 95% interval. Flagging everything and
  flagging nothing both score zero or less, whatever the mix of bugs and controls.

## Limits

- Only exported functions whose arguments can be built from their types are examined. Classes, `any`, DOM values and
  imports from outside the folder are listed as uncallable.
- "Bug" means "behaves differently from base". A deliberate behaviour change looks the same, so the `differential`
  reviewer flags the committed `clean-error-message` control.
- Seeded single edits are not a sample of real defects. No real model has sat this exam yet.
- The existing suite still does a job this does not: it drives the real review flow and catches pipeline changes.
