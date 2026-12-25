---
"@smthrs/database": patch
"@smthrs/platform-browser": patch
---

A statement failure on which SQLite ends the transaction itself, such as a full
disk, now reaches the caller as that failure on Bun and in the browser.

The two clients sent a `ROLLBACK` SQLite then refused, so
`DurableWriter.write` replayed the write up to `maxAttempts` times, about 22
seconds by default, and died. Both clients now report whether a transaction is
open, as the Node client does.
