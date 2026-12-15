---
"smithers-ci": minor
---

Use `smithers-ci check --shadow` to prioritize likely failures while keeping
all required checks. The new `predict` commands train and evaluate a local
model. TypeScript consumers can use the `Predictive` namespace alongside the
existing `check` function. The preview reports hypothetical omissions and
does not enable automatic skipping.
