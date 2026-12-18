---
title: Five-minute Smithers Cloud CI health review
status: done
area: app
owner: Codex (ci-health-loop)
updated: 2026-12-17
links: [../features/ci-monitoring.md]
---

Check Cloud independently of the scheduled observer. Keep deployment history,
recent changes and telemetry available even during a provider outage.

The external operator reads the existing catalog @smthrs/flow observer and
runs an independent read-only check. SQLite keeps a week of aggregate
evidence. No new model calls, scheduled jobs or credentials in the app.
A missing hosted result remains unknown. Exercise duplicate ticks, stale
evidence, incident recovery, deployment changes, privacy and retention with
`node --test apps/ci-site/ops/cloud-health.test.mjs`.
