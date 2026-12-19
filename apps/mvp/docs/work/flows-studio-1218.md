---
title: Make Flows a hands-on library editor with code-mode MCP
owner: Codex
status: done
updated: 2026-12-18
area: patterns-site
links: [../../../patterns-site/mcp.mjs, ../features/patterns-studio.md]
---

The studio keeps its existing Worker, session namespace and client identifiers.
Enable FLOWS_STUDIO_ENABLED on the docs router after deploying the studio.
Verify the root with and without a query, all assets, a draft, MCP and a deep
docs URL before setting FLOWS_SITE_DOMAIN on the original Worker. Allow the
previous one-hour 301 to expire. Disable the legacy redirect first to roll back.

Cloudflare canonicalizes /recover.html to /recover. Keep both on the old
origin and verify the download with a sample draft in a fresh browser.

The shared worker now serves the studio. Its 48 route patterns matched the
declared list before adoption. All 47 hosts with DNS passed a live root check.
The Flows hostname served the editor and a headless author_flow request, so
the homepage can link there directly. Keep draft recovery on the old origin.
