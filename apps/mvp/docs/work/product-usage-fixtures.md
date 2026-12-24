---
title: Exercise both supported README quickstarts independently
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../.github/product_test.rb
  - ../../../../.github/workflows/product.yml
---

The product workflow accepts a Quickstart section or a guided introduction in
the CI README. Exercise each path without letting the other satisfy a broken case.

Reproduced the broken anchor case before the change. The Ruby policy suite
and generated project copy check passed afterward. The suite checks the live
README first and rejects an unchanged negative fixture.
