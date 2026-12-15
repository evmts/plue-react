---
"smithers-ci": minor
---

Specify the number of machines in an existing remote pool with
`smithers-ci check --remote boxes --workers 8 --jobs 2`. Workers share
the pending checks. Each machine can run up to two concurrent targets.
