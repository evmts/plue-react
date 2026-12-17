---
"smithers-ci": patch
---

Save temporary disk space when replaying a single standalone job. Skip the cache backup when excluding that job would end replay, and stop if the selection changes unexpectedly.
