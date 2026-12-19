---
title: Personal agent sessions and Flows handoff
owner: Codex
status: done
updated: 2026-12-18
area: sh
links: [../features/cloud-agents.md, ../../../sh/e2e/agents.spec.ts]
---

Uses the catalog's agent loop and the existing personal model ledger for
a text-only task. No shell, repository or shared model is available. Flows
receives a plan only when the person explicitly chooses to send it.

The scripted provider in AgentSession.test.ts exercises the actual engine
and checks the profile the model receives. The browser test drives the
two separate origins with a simulated session and provider. Hosted rollout
and verification require the execution host and both API deployments first.

The PostgreSQL regression test runs the durable host in a fresh engine schema,
reads back the answer through the API and checks that another account with the
same request ID sees no answer. The stored flow identifier is the registered
tag, personal/Session. All six session tests and the targeted worker type
check passed with an isolated local database and a scripted model.
