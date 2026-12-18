/** Deployment policy. Unset, misspelled and stale values must never open sales. */
export const cloudSalesEnabled = (value: unknown) => value === "enabled"
export const cloudWaitlist = "https://ci.smithers.sh/invite"

/** Keep existing accounts, gift invitations, settlement and stop available. */
export const blocksCloudPurchase = (request: Request, policy: unknown) => {
  if (request.method !== "POST" || cloudSalesEnabled(policy)) return false
  const path = new URL(request.url).pathname
  return path === "/api/billing/checkout" || path === "/api/cloud"
}

export const waitlistResponse = () => Response.json(
  { code: "waitlist_only", waitlist: cloudWaitlist },
  { status: 403, headers: { "cache-control": "no-store" } },
)
