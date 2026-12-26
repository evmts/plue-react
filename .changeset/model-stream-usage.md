---
"@smthrs/model": patch
---

Chat Completions now preserves token counts, cached tokens and cost when a later chunk reports only some fields. Explicit corrections, including zero, still take effect.
