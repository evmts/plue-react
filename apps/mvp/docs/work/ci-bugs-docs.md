---
title: Report a Smithers CI issue from any guide or an agent
status: done
area: ci
owner: Codex (ci-bugs-docs)
updated: 2026-12-17
links: [../features/ci.md, https://ci.smithers.sh/docs/getting-started/quickstart#report-a-smithers-ci-bug]
---

The docs previously gave agents a JSON example on one page. Readers had
no issue form and the article had no direct support or consulting links.
Use the existing bug intake and its receipt, with the Effect UI renderer,
Smithers Flow and HumanTask, and the host Effect HTTP client from the library
catalog. The operator can distinguish an agent report from a reader's
without inspecting its text.

The [CI guide](../features/ci.md#report-a-smithers-ci-issue) describes
the reader form, the human approval step and local test commands.
The new browser and agent evals require a visible receipt or final state
within two seconds locally. Validation covered 256 mutated problem names,
declines, delayed and malformed replies, replay, unavailable intake, drafts
and keyboard access. No test sent a production report.

The site, deployment, funnel, flow discovery, report and docs checks passed,
including `pnpm docs:sync` and `pnpm docs:check`. The new flow and test
pass strict typechecking. The wider flows check reported the same eleven
unrelated errors with both new files excluded.
