---
"@smthrs/model": patch
---

The Chat Completions adapter now joins argument fragments that omit the index, ID and name when a single tool call is open. A fragment with multiple possible destinations still fails, so parallel calls keep separate arguments.
