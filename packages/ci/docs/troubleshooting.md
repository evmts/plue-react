---
title: "Troubleshooting"
description: "Recover a missing CLI, check replay prerequisites and investigate mismatched results."
---

Start with a trusted checkout and history. Keep existing CI checks required while you diagnose a problem.

## npm cannot start the CLI

If npm reports `could not determine executable to run`, the package it selected may have no executable. Copy the exact [inventory command](getting-started/quickstart.md#run-it) with its version. If the repository requires pnpm, use the pnpm example on that page. Leave the project’s package manager settings intact.

## Replay stops before the first job

Use Linux with working bubblewrap. On macOS or Windows, use a Linux VM. Check [machine requirements](getting-started/quickstart.md#what-it-needs-on-your-machine) and available space on both the checkout and temporary volumes. If isolation fails, stop. Move the run to a suitable machine.

For an install failure, find the first failing step. If the planner exits 126, check executable permissions and whether the launcher points outside the replay checkout. For 127, check the interpreter and command on the replay PATH. See [exit codes](getting-started/quickstart.md#exit-codes).

## Jobs are missing or nothing was reused

Compare inventory with the original workflow, including services, prerequisites and matrix variants. A partial run can miss the slowest job. Check [why jobs ran again](getting-started/quickstart.md#why-were-there-zero-hits) and verify a warmup plus ten measured commits before reporting a speedup.

## A result differs from CI

Keep the original check required. Compare the same commit, toolchain and job inputs. Record which verdict changed. A failed check in both modes can produce zero mismatches. [Read the counts](getting-started/quickstart.md#read-the-counts) before interpreting a successful exit.

If a problem remains, [prepare a redacted report](getting-started/quickstart.md#report-a-smithers-ci-bug). Leave out code, logs, paths, private identifiers and credentials. Review the draft before sharing it.
