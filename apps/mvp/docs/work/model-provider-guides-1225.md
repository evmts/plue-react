---
title: Align model and integration examples with runtime behavior
status: done
area: sdk
owner: Codex provider guide review
updated: 2026-12-25
links: [../../../../packages/smithers/agent/model/docs/guides/proxy-a-model.md, ../../../../packages/smithers/agent/integrations/docs/quickstart.md]
---

The Worker example now uses public Model and Effect imports. The guide
explains which routes need unwrapping, how to import ModelProxy and where
to find the stub example. The GitHub quickstart warns that a fresh process
can post another comment with the same execution ID.

Cloudflare checked 13 complete TypeScript snippets and both VibeLang
examples against their source. The 22 route and proxy guide tests passed.
A separate in-process Worker fixture verified path handling, the selected
provider model and the streamed answer without contacting a provider.
