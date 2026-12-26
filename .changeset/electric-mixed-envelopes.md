---
"@smthrs/effect-electric": patch
---

Reject mixed change, control and event messages before the client advances its offset. Progressive snapshots also reject rows with control or event headers. Unrelated metadata remains valid.
