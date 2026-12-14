# 0180. Run free CI on the existing target graph

Accepted 2026-12-13 for the Smithers CI comparison.

A developer can benchmark locally, inspect paired results, then have an agent
propose a small workflow change. Workspaces keep their existing target files.
The CLI and MCP server use the same execution boundary. The hosted app does
not need a second graph or a new plugin to run local checks.

Fast mode uses recent failures to prioritize ready work. It cannot declare a
check unnecessary. Dependencies, exclusive targets and final verification
stay with the build engine. A cache hit does not count as another observation.
A cold runner starts in the original order. Predictive skipping would require
a separate decision and evidence about misses.

Free use includes local isolated views and pull request reports. A team may
select an already configured pool. Paid capacity is an invitation-only,
manually onboarded pilot. There is no automatic offload, billing or sign-up.
