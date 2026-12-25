---
"@smthrs/merge-queue": patch
---

`FileInbox` no longer loses a letter to an unfinished line. A line that is half written when the queue reads the file
is left for a later read, where it was passed over for good. `FileInbox.append` starts with a line break, so its letter
never joins a line that another writer left without one.
