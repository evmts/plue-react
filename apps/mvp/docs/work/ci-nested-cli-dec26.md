---
title: Keep the CLI available to nested Linux replays
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/ci/test/cli/replayHome.ts
  - packages/ci/test/cli/leftRunning.test.ts
  - packages/ci/vitest.part-cli.config.ts
---

With the checkout under /home/runner and the test account under /smthrs/home,
a nested replay hid the CLI alongside other users' files. The CLI test part
now creates a temporary home in its private workspace layer when both the
account and HOME match the confined layout. The normal replay rules still
apply. The fixture removes the directory on teardown.

The two Python servers use only the standard library. Run them with -S so
the machine's sitecustomize link into /etc cannot change their observed
inputs between runs. Keep the assertions on startup, reuse and cleanup.

On Linux the original layout failed both replay cases. Moving HOME alone
fixed failedSteps and exposed the Python dependency in leftRunning. After
both changes the two cases passed with the original system mounts. Comparing
Smithers plans found all 65 original files plus the new regression file once
each in 12 groups, with the same coverage merge.

The repository drift gate caught the missing replayHome.ts file entry
in the generated index. Regenerated it with the targetIndex writer.
The original gate failed and the updated index passed all 59 targets,
including 57 reused results. No other index entries changed.

Native and replay tests also start nested repository checks. Both parts
now use the CLI part's Linux replay home. In a confined Linux checkout
under /home/runner with HOME set to /smthrs/home, the same four focused
cases that lost their launcher passed twice with the original mounts.

The planner reads the shared Vitest configuration even for the remaining
part. Declare replayHome.ts as a file in the shared inputs so it can
trace setup without combining an entire suite. Comparing the four plans
preserved all 356 files, 101 test groups and four coverage merges.
