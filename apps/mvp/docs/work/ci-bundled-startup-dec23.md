---
title: Reuse the installed build bundle across replay commits
status: done
area: build
owner: ci-tenfold-uGEKoB
updated: 2026-12-23
links: []
---

An isolated install containing the fast build bundle could pass coordinator eligibility and then start a new process for each commit because it lacked the unbundled build session. Use the same build session in the installed bundle. Keep checkout loading, declaration checks, isolated execution and the coordinator opt-out intact.

Compare matching first-parent histories with the same replay command and original checks. Measure startup and the entire workflow separately. Reusing a process does not make a cache miss a hit.

The coordinator and worker suites passed 30 tests. All 21 bundle tests passed, including two requests with changed input followed by a one-shot cache hit. A bundle too old to expose the session uses the one-shot path to keep its cache keys consistent. Startup progress reports the boot time and any fallback.

On ten measured commits of microsoft/vscode-extension-samples, a warm replay spent 0.032 seconds starting commands. Ordinary execution took 31.238 seconds and Smithers took 34.191 seconds. In a separate run with the coordinator and compile cache off, ordinary execution took 33.075 seconds and Smithers took 45.818 seconds. All jobs passed with no mismatches. Neither mode reused any of the 20 steps. The warm replay improvement applies only to eligible persistent workers. It does not establish a speedup for ordinary CI.
