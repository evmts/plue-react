# PORT-4397: decide a permission policy before the run

`Permission.evaluate` decides one operation you already hold. Nothing in
`@smthrs/capability` answers what a person asks before leaving a flow
unattended or merging a policy edit:

- Will this policy stop anything the flow declared? Which operation, and which rule?
- Which grants are missing, and where do they go so that no denial is lifted?
- What does this edit really change?

Today the answer to the first question arrives one failed run at a time. An
unattended host refuses the first operation no rule allows, the error names that
one operation, and the failed `executionId` replays its failure, so each fix
needs a new run (`packages/smithers/flows/docs/troubleshooting.md`,
`permission_required`).

This experiment answers all three without running the flow. It changes nothing
in the package and enforces nothing.

```ts
import { grants, preflight, renderReport } from "./src/index.ts"

const policy = { rulesets: [rules] } // what `HostOptions.rules` holds
console.log(renderReport(preflight(policy, ["fs:write:/w/site/**"])))
// STOPS      fs:write:/w/site/**
//            asks at fs:write:/w/site/a: no rule matches
//            denies at fs:write:/w/site/live/a: configured rule 2, deny fs:write:/w/site/live/**
grants(policy, ["fs:write:/w/site/**"]).at // 1: insert before the guard. Appending would lift it.
```

## How it works

An ordered policy is a product of glob automata. `src/explore.ts` walks that
product breadth first, so it meets the shortest operation for each outcome, and
an outcome it never meets is one no operation has. Every operation it reports is
decided again by the package's own `evaluate`; a disagreement throws.

The search covers the names the kernel's policy guide documents: canonical
absolute paths, a bare host for `net:get` and `net:post`, an origin for
`net:private`, any text for the rest. It stops at a work limit and then answers
`undecided`, never `clear`.

A flow's declaration is enforced as its ceiling, so `clear` means policy cannot
stop the run. A stop is an operation the declaration permits, which the run may
never reach, so a broad declaration such as `fs:write:**` is noisy.

## Run it

It needs `effect`, `vitest` and the workspace's `@smthrs/capability`, `kernel`,
`flows`, `plan` and `platform-node` to resolve from here.

```sh
cd experiments/PORT-4397
vitest run                              # ORACLE_CASES=2500 for the longer run
node bench/accuracy.ts                  # graded against enumeration
node bench/corpus.ts                    # this repository's own flow declarations
node bench/edits.ts                     # every one-step edit of one policy
node bench/scale.ts                     # cost, and an adverse pattern
node demo/nightly.ts /tmp/a-new-directory
```

## Three options, same input

1. **Today**: `subsumes` and `mayOverlap`, then run, fail, add a rule.
2. **Best improvement on the current design** (`bench/today.ts`): a better
   single-rule glob cover, a lint for names the kernel never uses, and sampled
   operations through `evaluate`. It clears only what one rule covers.
3. **This search.**

Measured on Node 22.24 (the repository asks for 26.15.1) with the published
`1.0.0-rc.29` packages, whose capability source is identical to main at
`e256d95933f794bc3b597c35ff82621d4b9afa05`.

| Question | Today | Improved | Search |
| --- | --- | --- | --- |
| Random policies: 4,558 questions, answered correctly | 2,708 | 4,208 | 4,558 |
| Wrong answers among them | 0 | 0 | 0 |
| 84 declarations of this repository's flows, under 4 policies: left unknown, of 336 | 8 | 0 | 0 |
| Of those, called clear though the kernel can match nothing | 108 | 0 | 0 |
| 88 one-step edits that change a decision: found | not offered | 77 | 88 |
| 45 one-step edits that change nothing: proven | not offered | 0 | 45 |

The first row leaves out 17 policies whose only stop is longer than the
enumeration reaches. The edited policy has 14 rules and was written for this
benchmark in the shapes the repository uses.

| Nightly flow on the real durable host | Failed runs | Message sent | Guard kept |
| --- | --- | --- | --- |
| Run, fail, add the rule the error names | 4 | 3 times | yes |
| Append the declaration as allow rules | 0 | once | **no** |
| Preflight, then insert its grants | 0 | once | yes |

Placing the pasted declaration before the guard would do as well here. The point
of `at` is knowing that.

Cost, median of nine on a loaded machine (load average 12 to 16 on 4 cores, so
read the state counts, not the milliseconds): with 1,024 rules a narrow
declaration takes 13 ms and 43 states, a broad one 302 ms and 5,657 states, one
edit 10 ms. The repository's declarations need at most 825 of the 500,000 work
units allowed.

## What it found in this repository

30 of the 84 distinct declarations permit nothing, whatever the policy says:

- **A host with a path.** The kernel names an https request by its bare host, so
  `net:get:registry.npmjs.org/**` never matches. With everything granted, the
  real HTTP client refuses the request `report-ci-bug` makes under the
  declaration it carries, `net:post:https://bugs.smithers.sh/api/bugs`, and
  sends it under `net:post:bugs.smithers.sh`. That flow reports any failure as
  `unconfirmed`. `flow/docs/api.md` recommends the form that never matches:
  `net:get:https://example.com/**`.
- **A relative path.** `resource-globs.md` says the host resolves a relative
  scope against the workspace root later. On the real durable host,
  `fs:*:.triage/**` was refused with "outside capability ceiling", and the
  absolute form ran.

A flow that works through scripts or `node:fs` never asks the kernel, so not all
30 are failures. The bug report request and the file write were run; the flows
themselves were not.
A lint finds these as well as the search does.

## Checks

- Every answer is compared with asking `evaluate` about every short resource, in
  three naming domains, for decision and for shortest length.
- Against the real unattended `GrantStore`, a cleared declaration is never
  refused and every reported stop is. Against the real HTTP client, a
  declaration called `nothing` sends nothing.
- Negative controls: reading rules in reverse, ignoring the configured veto and
  ignoring the ceiling must each be caught, and are. 15 faults put into copies of
  the source were each caught; the unchanged copy passed.

## Limits

- An adverse pattern such as `*a` and twelve `?` exhausts the default limit in
  about 0.7 s and is `undecided`.
- Only what the grant store receives is modelled: configured rules, later
  rulesets and one ceiling. Process confinement is not.
- `net:get:https://...` and other names a host builds itself need
  `{ naming: "text" }`.
- A flow that omits `capabilities` declares nothing to check.
- No user has tried it, and there is no command for it yet.

## Decision: EXPERIMENT

Nothing here argues for replacing `evaluate`. It is correct, and it is fast
enough that compiling policies would not be noticed: 1,000 decisions against
1,024 rules take about 0.13 s.

For checking a declaration, the evidence favours the **improved** option: on the
repository's own declarations it gave the search's answer all 336 times. The
search earns its place on edits, where sampling missed 11 of 88 changes and can
never prove there are none, and on placing grants.

Adopt the search if, over at least 50 policy edits taken from real history or
real users, sampling misses at least one change in twenty that the search finds,
with no replay disagreement and a 95th percentile under 100 ms. Otherwise build
the improved option and delete this.
