---
"@smthrs/flow": minor
"@smthrs/agent": patch
"@smthrs/sandbox": patch
"@smthrs/cli": patch
---

`ExternalJob.BoundaryFlow` preserves the typed child call after `annotate` or
`annotateMerge`. TypeScript now rejects invalid payloads on annotated jobs
imported through the agent, sandbox and runner packages.
