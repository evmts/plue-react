---
"@smthrs/build-cli": patch
---

Stop parsing source files for environment variables once a recorded step depends on every candidate. Smithers still hashes each file and checks for changes before reuse.
