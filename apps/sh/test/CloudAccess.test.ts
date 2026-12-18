import { expect, it } from "vitest"
import { handleSiteRequest } from "../worker/index.ts"
import { blocksCloudPurchase } from "../src/protocol/CloudAccess.ts"

it.each([{}, { SH_CLOUD_SALES: "" }, { SH_CLOUD_SALES: "true" }, { SH_CLOUD_SALES: "waitlist" }])(
  "requires exact server opt-in before forwarding paid requests with %j", async policy => {
    const never = { async fetch(): Promise<Response> { throw Error("unexpected upstream request") } }
    for (const path of ["/api/billing/checkout", "/api/cloud"]) {
      const request = new Request("https://smithers.sh" + path + "?sales=enabled", {
        method: "POST", headers: { "x-smithers-sales": "enabled" }, body: "{}",
      })
      const blocked = await handleSiteRequest(request, { ...policy, ASSETS: never, SH_API: never })
      expect(blocked.status).toBe(403)
      expect(blocked.headers.get("cache-control")).toBe("no-store")
      expect(await blocked.json()).toEqual({ code: "waitlist_only", waitlist: "https://ci.smithers.sh/invite" })
      expect(blocksCloudPurchase(request, "enabled")).toBe(false)
    }
  },
)

it("keeps reads, invited gifts, webhooks, refunds and cancellation outside the sales gate", () => {
  for (const [path, method] of [
    ["/api/cloud", "GET"], ["/api/billing/account", "GET"], ["/api/cloud/gift/fork", "POST"],
    ["/api/billing/webhook", "POST"], ["/api/billing/cancel", "POST"], ["/api/billing/refund", "POST"],
    ["/api/sandboxes/example/stop", "POST"],
  ] as const) {
    expect(blocksCloudPurchase(new Request("https://smithers.sh" + path, { method }), undefined)).toBe(false)
  }
})
