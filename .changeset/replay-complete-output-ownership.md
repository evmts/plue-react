---
"@smthrs/engine-store": patch
---

Replaying a cache hit that replaced a directory with an empty tree now keeps
earlier files absent. If an attempt store omits `listRun` or cannot list the
run, replay still returns recorded results and leaves missing files untouched.
The journal alone cannot establish which writer last owned a path.
