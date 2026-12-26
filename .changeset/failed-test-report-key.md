---
"@smthrs/build-cli": patch
"@smthrs/targets": patch
"smithers-ci": patch
---

Build and CI reports can carry an optional `failedTestKey`. Readers can still
consume older reports that omit the field.
