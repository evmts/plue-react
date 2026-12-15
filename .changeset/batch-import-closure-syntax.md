---
"@smthrs/build-cli": patch
---

Import closures parse uncached modules in bounded batches. Identical source bytes
in different grammars such as TypeScript and TSX now use distinct cache entries.
Smithers still resolves each import against its own directory and the current
workspace, including newly added files.

The resolver fingerprint advances from `smthrs-resolver/5` to
`smthrs-resolver/6`. Use the exported value when constructing cache keys.
Existing two-argument `rowCacheKey` calls use TypeScript syntax. Pass the
source path as the third argument when caching other grammars.
