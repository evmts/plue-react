---
"@smthrs/build-cli": patch
---

Write up to eight independent TypeScript parser cache entries concurrently.
Finish the current batch before returning a storage error so the caller can
close the cache safely.
