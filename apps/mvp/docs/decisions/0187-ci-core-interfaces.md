# Share the build engine with CI

A host can plan and run targets through a session. Each request reads the
current workspace and owns its timing, environment and cancellation. A saved
plan explains a decision. Execution always resolves the workspace again.

Keep portable execution records, dependency evidence and shard placement
in the targets library. Snapshot analysis can help prioritize checks. Only
complete dependency evidence can support reuse. Time estimates may change
work placement. They cannot remove a prerequisite.

The Node host provides process observation and trusted local Git workspaces.
The caller decides how to handle a stall. The Git host requires explicit
trust and copy-on-write support. CI owns replay isolation, model thresholds,
reruns and reporting. Existing CI worktrees retain their catalog and paths.
