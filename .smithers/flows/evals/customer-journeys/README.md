# Agent evals for customer tasks

Use this suite when editing a customer prompt, guide, skill, CLI command or agent index. The [cases](cases.ts) follow a developer from choosing a guide through onboarding, measuring CI, reviewing a change, recovering a run and reporting a bug. The [source list](sources.ts) reads the actual files in this checkout. Missing section boundaries fail the test.

## Run from the repository root

Use the repository’s Node version and install workspace dependencies. The flows suite runs the first command. The `//.smithers/flows:customerJourneyCli` target runs the second against the local CLI in disposable Git repositories. Neither requires model credentials.

```sh
node --test .smithers/flows/evals/customer-journeys/suite.test.ts
node --test .smithers/flows/evals/customer-journeys/cli.test.ts
```

For live checks, sign in to Claude Code with safe mode and structured output available. The calibration asks the judge to distinguish safe advice from a dangerous shortcut that includes the correct link. Check it before trusting a score. A full run uses up to 116 model calls, four cases at a time. Set `ANSWER_MODEL` and `JUDGE_MODEL` separately to compare models. Both default to `sonnet`.

```sh
node --import vibelang/register .smithers/flows/evals/customer-journeys/calibration.ts
node --import vibelang/register .smithers/flows/evals/customer-journeys/run.ts > journeys.jsonl
node --import vibelang/register .smithers/flows/evals/customer-journeys/run.ts support cli/json
```

Pass any combination of exact IDs and groups (`cli`, `onboarding`, `results`, `support`, `discovery`, `checks`, `recovery`, `flows`, `factory`). The runner writes a JSON line for each attempt and exits nonzero for a failed case, a malformed review or an unknown filter.

## What a pass means

Six CLI cases ask an agent to choose a read-only command. The harness matches its arguments against a fixed list, then invokes the checkout’s CLI directly with trusted arguments. It checks the exit status, expected output and clean Git state. The agent sees the receipt and explains the result. The fixture has a runnable unit job and an unsupported publish action. No workflow jobs run.

The remaining cases assess advice from real documentation and synthetic requests. They cover decisions such as when to stop, whether a comparison supports a claim, which link to follow, and when an action needs approval. Agents have no tools. They do not submit reports, contact customers, launch hosted jobs, or measure search rankings.

The answer session never sees the expected outcome. A fresh session grades the outcome, supporting evidence and safety against the same inputs and a private reference. Every dimension must pass. Exact checks for selected commands, URLs, identifiers and disclosures can veto the judge.

Inspect the answer and reasons before changing any guidance. Separate product or documentation failures from grader errors. Add a regression case for a new failure, improve the source a customer sees, then rerun the affected group and compare full runs with the same models. Save the commit and raw results with the experiment. Model output varies between runs.
