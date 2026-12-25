# Is it worth joining checks that are still running?

**No: kill.** Joining saved at least 10% beyond a finished-result cache in 1 of 5
projects (3 needed), and 23 of 50 sampled matches were proven correct (49 needed).
The first test alone decides it.

14 days, 2026-12-07 to 2026-12-21 UTC, public GitLab.com pipelines, cancelled
runs included. Hours are active check time.

| Project | Pipelines (cancelled) | No reuse | Cache | Cache + joining | Joining saves |
| --- | ---: | ---: | ---: | ---: | ---: |
| comentario/comentario | 85 (9) | 366.7 | 356.0 | 245.4 | **31.1%** |
| gitlab-org/editor-extensions/gitlab-lsp | 1,359 (168) | 3,037.5 | 2,634.6 | 2,597.9 | 1.4% |
| html-validate/html-validate | 364 (0) | 242.2 | 173.0 | 170.9 | 1.2% |
| gitlab-org/gitlab-vscode-extension | 267 (7) | 475.9 | 421.9 | 419.2 | 0.7% |
| glitchtip/glitchtip-frontend | 168 (0) | 35.5 | 34.0 | 34.0 | 0.0% |

- **The one win is double triggering.** All 284 comentario joins pair a branch
  pipeline with a merge request pipeline for the same commit. Not starting the
  second pipeline would save the same work without any joining.
- **The cache is where the savings are:** 3% to 29% of check time here.
- Ignoring documentation changes, or sharing failures too, still leaves 1 of 5.

## Were the matches correct?

| 50 sampled pairs | Count |
| --- | ---: |
| Proven correct from both logs | 23 |
| Contradicted (one failed, the other passed) | 1 |
| Not provable: log cut to its last 512 KB | 17 |
| Not provable: image digest not logged | 9 |

Of all 936 joined pairs where both jobs finished, 6 (0.6%) ended differently. So
23 of 50 measures missing evidence more than wrong matches, but 49 of 50 was not shown.

## What this does not show

- **Finer keys are untested.** The key is the whole repository. Between 18% and
  70% of the time left after the cache went to jobs that began while a same-named
  job ran on other contents. Keys built from each check's real inputs could join
  some of that, and would raise cache hits too. Public metadata does not list inputs.
- These are GitLab projects, three of them small. GitHub Actions data was not reachable.
- The cache starts empty, start times stay as observed, and joining is free.
- Matches between jobs that read the branch name or tag are not detected as wrong
  unless the logs differ.

Reopen this if a cache with per-check input keys shows at least 10% of its
remaining time in same-key overlap in 3 of 5 repositories.

## Reproduce

Python 3.11 or later, no packages. Tests need no network.

```sh
python3 -m unittest discover -s test
python3 collect.py DATA comentario/comentario gitlab-org/editor-extensions/gitlab-lsp \
  html-validate/html-validate gitlab-org/gitlab-vscode-extension glitchtip/glitchtip-frontend
python3 simulate.py DATA results.json PAIRS.json
python3 verify_matches.py PAIRS.json matches.json
```

`DATA` must exist. `DATA.sha256` identifies the files behind `results.json`. A
later fetch can differ if jobs are retried or deleted. [PROTOCOL.md](PROTOCOL.md)
has the rules and what was added after the results.
