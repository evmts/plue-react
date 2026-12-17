# Consulting and forward-deployed engineering

Teams can use **Work with us** on the Smithers CI landing page to request a
pipeline review or an engineer to work alongside their team. The form collects
their name, reply address, choice of service and project description.

The [CI site Worker](../../../ci-site/README.md#consulting-inquiries) accepts
up to five valid submissions per minute per IP at each Cloudflare location.
It confirms delivery only after a private KV write. A retry with the same
fields and submission ID writes the same key. The application logs only the
result status. Operators review the entries in Cloudflare for up to 90 days.
