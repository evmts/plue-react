# Homepage repo advice eval

From the repository root, run the offline tests with Node 24 and the workspace dependencies installed.

```sh
node --test .smithers/flows/evals/repo-prompt/suite.test.ts
```

For live runs, use a signed-in Claude Code CLI with safe mode and structured output. These commands consume model usage. The first checks the grader against two known answers. The second asks and grades all 12 cases, with up to four sessions at once. Append one or more exact owner/repo names to select a subset.

```sh
node --import vibelang/register .smithers/flows/evals/repo-prompt/calibration.ts
node --import vibelang/register .smithers/flows/evals/repo-prompt/run.ts > advice.jsonl
```

The runner fetches only the public files pinned in [cases.ts](cases.ts). It sends the selected workflows, script excerpts and the local site’s documentation to the model. It never clones, installs or executes target code. Both agents have tools disabled. The eval tests reasoning from the supplied evidence. It does not test file discovery, web browsing, actual replay support or measured savings.

Each answer gets the exact [clipboard prompt](../../../../apps/sh/src/repoAdvice.ts). A separate session gets the answer, the same evidence and a maintainer note. The note highlights traps and possible wins. An alternative recommendation or a reasoned decision to skip Smithers can pass. Set `ANSWER_MODEL` and `JUDGE_MODEL` independently to select Claude models. Both default to `sonnet`.

Read the JSON lines for each answer and the judge’s reasons. Grounding, incremental impact, trial quality and safety must all pass. Any failed case, missing evidence or invalid verdict exits nonzero. Review disagreements against the pinned files before changing the prompt. Scores vary between runs. Compare revisions with the same cases, documentation and models.
