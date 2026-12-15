---
"@smthrs/build-cli": patch
---

Import closures parse uncached modules in bounded batches. Identical source bytes
in different grammars such as TypeScript and TSX now use distinct cache entries.
Smithers still resolves each import against its own directory and the current
workspace, including newly added files.
