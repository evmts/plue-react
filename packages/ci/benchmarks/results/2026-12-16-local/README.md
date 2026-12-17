# Local replay checks, December 16

This is a correctness fixture for the [development build](https://github.com/smithersai/smithers/commit/e27509a339ff564accf8532358491b3ee03b01ef) of smithers-ci 1.0.0-rc.24. [Package integrity](pack.json) identifies the locally packed CLI. Its dependencies came from local release tarballs, with Effect 4.1.1 and the matching CLI. A published build can have different bytes.

Run `bash exercise.sh /absolute/path/to/smithers-ci /path/to/new-directory` with Node, Git and working bubblewrap on Linux. The script creates two separate four-commit repositories, checks inventory and runs one three-commit replay per repository. It checks the jobs, verdicts, cache decisions and clean working trees. Commit hashes vary with the time you run it.

The shared Linux x86-64 machine used an AMD EPYC 7443P, Node 26.10.0, npm 11.19.1 and smthrs-observe. Other builds ran concurrently. Each fixture has one job with one command. The first revision warms the cache. The three measured revisions change the README, edit an input, then change the README again. The first and third reused the result, and the second reran the command. Every check passed, with full job coverage, no mismatches and no flakes.

| Job                                         | First baseline / cached (ms) | Three baseline / cached totals (ms) | Measured medians (ms) |
| ------------------------------------------- | ---------------------------: | ----------------------------------: | --------------------: |
| [grep](short-report.json)                   |                  244 / 2,122 |                         566 / 4,333 |           179 / 1,444 |
| [600 gzip round trips](compute-report.json) |                1,964 / 3,939 |                       6,809 / 6,763 |         2,368 / 1,414 |

Totals exclude the first revision and the final run with generated files. The raw JSON includes those times separately. The tiny job was slower with recording. On the compression job the input edit took 3,956 ms with recording versus 2,398 ms without it, offsetting most of the gains from two hits. One run of each artificial workload cannot predict savings for a real project.
