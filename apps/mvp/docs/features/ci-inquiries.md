# Smithers Cloud invitations and consulting inquiries

Anyone can [benchmark a trusted TypeScript project locally](https://ci.smithers.sh/docs/getting-started/quickstart)
without signing up. [Request an invite](https://ci.smithers.sh/invite) is
for the separate Smithers Cloud private alpha. Enter an email and a public
GitHub repository URL such as `https://github.com/owner/repo`. For a private
repository, [contact us about consulting or forward-deployed engineering](https://ci.smithers.sh/contact).
The receipt confirms that the request was saved. It grants no access.
Operators can identify these records by the `cloud-alpha` service value.

Teams can use **Work with us** on the Smithers CI landing page to request a
pipeline review or an engineer to work alongside their team. The form collects
their name, reply address, choice of service and project description.

The [CI site Worker](../../../ci-site/README.md#consulting-inquiries) accepts
up to five valid submissions per minute per IP at each Cloudflare location.
It confirms delivery only after a private KV write. A retry with the same
fields and submission ID writes the same key. Application logs contain only
the route and result status. Operators review entries in Cloudflare for up
to 90 days.
