# Unlanded branches, sorted

Snapshot 2026-12-25: `main` at `5e88e7594b4948416e1e8f4fc92a957bc972fb60`, 2,280 other
branches, 1,872 distinct tips. Read-only; no branch was changed or deleted.
The full list is [branches.tsv](branches.tsv).

| Group | Branches | Distinct tips | What to do |
| --- | ---: | ---: | --- |
| `contained` | 697 | 548 | Nothing. Main has the changes |
| `retest` | 17 | 16 | Apply to main and rerun the tests below |
| `decide` | 1,566 | 1,308 | Answer the questions below |

By commit subject, 1,367 branches look unlanded. For 297 of those, main already has
the content under another subject. The reverse also happens: 509 branches whose
subjects all appear on main still hold different content and need a decision.

## Decisions

| Reason | Branches | Question |
| --- | ---: | --- |
| `removed` | 812 | Everything left edits files or folders main deleted. Discard all of these at once? In 577, every open file is in the old app, server, backend or machine daemon, which AGENTS.md calls prior art (SCOPE-3) |
| `conflict` | 602 | Main changed the same lines. Is main's version the intended one? In 75, main has at least 90% of the added lines in the conflicting files: start there |
| `unresolved` | 54 | The tip is a jj commit with conflicts still in it. Resolve or drop? |
| `partly-removed` | 47 | Part applies, part edits deleted files. Is the live part still wanted? |
| `scratch-only` | 28 | Only root-level run output or `node_modules`. Drop? |
| `line-only` | 19 | Main has the branch's own work, but not the shared line under it. Settled with that line |
| `no-base` | 3 | `changeset-release/main`, `imasnake`, `smithers-legacy` share no history with main. Archive? |
| `reverted` | 1 | `fr-unlanded/fr4b-t-doc-01`: main took two help files, then undid them. Intended? |

## Tests to rerun

"Applies cleanly" is about text, not behavior. None of these tests were run here.

| Branch | Left to land | Check |
| --- | --- | --- |
| `review/tui-dynamic-loader-63346174` | Lazy import discovery, a vibelang patch | `apps/tui/test/cli.test.ts`, after a reinstall so the patch takes effect |
| `wip/mini-20261020/uncovered-xuszywrn-8b977053` | One fixture line | Likely drop: main already sets `workspaceId` there, so merging adds a duplicate key |
| `wip/mini-20261020/clone-sweep-smithers-uncovered-ooluqnrl-1db6b7b8` | Two `console.log` calls | Likely drop: debugging |
| `wip/mini-20261020/clone-bb-claw-repro-repo-regression` | `issue-4248.test.mjs` | Run that file |
| `pr-770-landing` | A landing page app, 105 files | Its build; first ask whether it is still wanted |
| `smithers/t2-…`, `t3-…` (same tip), two `t4-…`, two `t5-…` | One changeset, edits to `dogfood-loop.md` | Docs and changeset checks; the `t5` pair repeats the `t4` edits |
| `smithers/deploy-5449084e…` | `.smithers/deployment.json` | Release checks; probably a leftover marker |
| `…/loose-kusvwvmz-7ec18d`, `…/clone-smithers-lanes-tl-laneB-iso-loose-xovnnpwq-ac8575` | The same mock fixture | `.specs/design/mock` fixture checks |
| `…/backup-inventory`, `…/clone-smithers-issue-1650-default`, `…/spec0-doc` | Dated records and one design doc | Docs checks |

## How a branch is judged

Each file the branch changed since it left main is compared with main. Main "has" a
change when the content is identical now, when main gained that exact content after
the branch began (even if it was later edited, moved or deleted), or when a
three-way merge changes nothing. A branch is `contained` only if every file passes.

- A line of commits shared by 10 or more branches is judged once; `shared_line` names it.
  247 branches sit on such a line.
- Lockfiles and `.smithers/target-index.json` never decide a group. Five
  `contained` branches differ only there (`generated-only`).
- `open_files` counts files main lacks. `same_tip_as` marks duplicates.

## Checks

- 26 offline tests pass.
- Two runs over the same cache gave identical results.
- GNU `patch` with no fuzz applied 15 of the 16 distinct `retest` tips to the main
  archive. The other is the duplicate-key fixture above.
- In 60 random `contained` tips, 10,400 of 11,233 added lines are still in main's
  surviving files. Later edits on main can explain the rest; they were not each traced.

## Limits

- `contained` means main received the content, not that main still behaves that way.
- A file main renamed counts as `removed` unless its exact content moved.
- Nothing here reads pull request state or says whether anyone still wants a branch.
- Main moves. Rerun before acting, and compare `tip` before deleting anything.

## Rerun

Needs Python 3.9+, GNU `diff3`, Linux or macOS with `fork`, and about 3 GB of disk.
It took 34 to 56 seconds on 4 cores with the history already downloaded.
Use a new cache folder for a fresh snapshot.

```sh
python3 triage.py https://github.com/smithersai/smithers.git --cache CACHE --out OUT
python3 -m unittest -v
```

`OUT/branches.json` also lists each open file and why it is open.
`gitread.py` reads public history over HTTPS, so no version control tool is needed;
it has no code that can write to a remote.
