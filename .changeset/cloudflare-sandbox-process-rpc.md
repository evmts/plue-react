---
"@smthrs/sandbox": patch
---

Keep cancellation local when starting Cloudflare processes so Worker RPC can serialize the request. Fit long repository and session names within the SDK's 63-character limit while retaining existing valid machine names.
