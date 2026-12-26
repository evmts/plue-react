---
"@smthrs/merge-queue": patch
---

`FileInbox` no longer loses a letter it read half written. A last line that is still being written stays after the
cursor until it is whole, where it was passed over as a bad line for good and the change never landed.
`FileInbox.append` refuses to split another writer’s unfinished line. Finish the line with a newline and retry.
