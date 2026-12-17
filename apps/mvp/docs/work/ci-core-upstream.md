---
title: Share execution, analysis and host capabilities with Smithers CI
status: done
area: sdk
owner: Codex ci-core-upstream
updated: 2026-12-17
links: [../decisions/0187-ci-core-interfaces.md, ../features/ci-local-views.md]
---

The build session and CLI use the same planner, execution policy and
receipt projection. A dedicated command adapter serves the replay worker.
Each dispatch has its own timing origin and approval lookup. The worker
keeps its protocol, isolation and cold-start fallback.

The targets package owns execution schemas, declaration eligibility,
dependency evidence, impact analysis and shard placement. CI reads old
receipts and preserves cancellations. The sandbox service describes named
workspaces. Node supplies trusted Git views and process observation.

## Reproduce

- Under the targets package, run the scheduler, execution and analysis tests.
- Under build-cli, run FailFast, Parts, CiRemote, CiShard and Shards. Compare
  the plan for two remote machines with the CLI output.
- Under the CLI package, run BuildSession, TargetApprovals and Readme.
- In CI, exercise the coordinator, worker lifecycle, replay, live checks,
  worktrees, progress detection and TypeScript decomposition. Tiny replay
  fixtures supply disk capacity independently of host free space. The macOS
  progress fixture leaves isolation to the target because Seatbelt refuses
  a second sandbox.
- Check published and development exports with
  `node --test packages/repo-targets/contracts/public-export-maps.test.mjs`.
