---
title: Validate Effect dependencies for the CI rc.24 candidate
status: done
area: sdk
owner: Codex (rc24-peers)
updated: 2026-12-16
links: [https://github.com/smithersai/smithers/actions/runs/49433093804, vibelang-package-migration.md]
---

The workspace now pins the three Effect model adapters to 4.1.1 in both
planners. Bun's lock also follows the declared VibeLang runtime 0.0.16.
Both frozen lock checks pass. Those overrides apply only to this workspace.

The original candidate failed outside the workspace. In an empty directory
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

The packer now stages the compiler runtime core with its license and shares
the consumer’s Effect instance. It leaves the model and database adapters
out of the published dependency tree. The workspace keeps the compiler and
its original runtime for development. Ten npm and pnpm installation profiles
passed and both unsupported Effect cases were rejected. The packed ESM and
CommonJS entries loaded for all 54 packages. The hosted release workflow
still needs to verify the final candidate.
