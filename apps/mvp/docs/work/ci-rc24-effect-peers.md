---
title: Validate Effect dependencies for the CI rc.24 candidate
status: blocked
area: sdk
owner: Codex (rc24-peers)
updated: 2026-12-15
links: [https://github.com/smithersai/smithers/actions/runs/49433093804, vibelang-package-migration.md]
---

The workspace now pins the three Effect model adapters to 4.1.1 in both
planners. Bun's lock also follows the declared VibeLang runtime 0.0.16.
Both frozen lock checks pass. Those overrides apply only to this workspace.

The installed release fails outside the workspace. In an empty directory
with this package.json, run `pnpm install --lockfile-only --strict-peer-dependencies`
or `npm install --package-lock-only --strict-peer-deps`.

```json
{"private":true,"dependencies":{"effect":"4.1.1","vibelang-runtime":"0.0.16"}}
```

The runtime requires three 4.1.6 model adapters whose Effect peers exclude
4.1.1. npm also resolves the runtime's optional SQL peer to 4.2.1 in the
gateway consumer. Rolling back the runtime to 0.0.14 passes all 16 pinned
CLI and library install profiles, but rejects the four Node and CLI
profiles on Effect 4.2.1 across npm and pnpm.

The VibeLang maintenance release needs compatible model adapters and optional
platform and SQL peers declared through peerDependenciesMeta alone. Check
that release against both consumer cohorts, then repeat the packed smoke.
