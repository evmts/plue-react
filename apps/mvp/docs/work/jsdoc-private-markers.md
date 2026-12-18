---
title: Follow the private JSDoc convention in package sources
status: done
area: maintenance
owner: astra-coverage
updated: 2026-12-18
links:
  - ../../../../eslint.jsdoc.js
  - ../../../../.smithers/flows/release/fixtures/public-api-baseline.json
---

The updated JSDoc plugin applies the existing tag rule to module headers,
local helpers, class members and parameters. Use the repository's private
marker at the fourteen flagged sites. Keep the same exports, symbol keys,
constructor access and documented call signatures.

The release baseline includes declaration comments. Targeted declaration
emit matched the ten original public-package hashes. Only the marker changed
in the five internal module headers, the resolver factory and the sandbox
timeout parameter. Five local helper comments disappear during emit, and
the chain package is private. Consumer checks kept the constructor private,
the symbol keys distinct from strings and the two sandbox call forms valid.
