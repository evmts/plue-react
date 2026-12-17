// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { mountCloud } from "../src/ui/CloudPage.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  history.replaceState({}, "", "/")
})

it.each([true, false])("shows the quote and applies credit gates for sponsored=%s", async (sponsored) => {
  history.replaceState({}, "", "/cloud?source=example")
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({ sessions: [] })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [
      { id: "example", branch: "main", status: "ready" },
    ] })
    if (path !== "/api/billing/account") throw Error(path)
    return Response.json({
      balanceMicroUsd: 0, minAdmitMicroUsd: sponsored ? 0 : 90000, packs: [{ id: "ten", label: "$10" }],
      ledger: [{ amountMicroUsd: -90_000, description: "Reservation" }], sponsored, sponsoredUsageMicroUsd: 125000, stripeConfigured: true,
    })
  })
  const root = document.createElement("div")
  await mountCloud(root)
  expect(root.textContent).toContain("-$0.09")
  const buttons = Array.from(root.querySelectorAll("button"))
  const start = buttons.find(button => button.textContent?.includes("Start 15 min"))
  expect(start?.disabled).toBe(!sponsored)
  expect(start?.textContent).toContain(sponsored ? "$0 ($0.09 list)" : "$0.09 max")
  expect(buttons.some(button => button.textContent === "Add $10")).toBe(!sponsored)
  expect(root.textContent?.includes("Usage at list price $0.125 · Charged $0")).toBe(sponsored)
})

it.each(["active", "expired"])("keeps history and a separate paid choice for %s gifts", async state => {
  history.replaceState({}, "", "/cloud?source=example")
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({ sessions: [], gift: { state, repo: "example/sdk", canStart: state === "active" } })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [
      { id: "example", branch: "main", status: "ready", repo: { org: "example", repo: "sdk" } },
    ] })
    if (path !== "/api/billing/account") throw Error(path)
    return Response.json({ balanceMicroUsd: 90000, minAdmitMicroUsd: 90000, packs: [], ledger: [], stripeConfigured: true })
  })
  const root = document.createElement("div")
  await mountCloud(root)
  expect(root.textContent).toContain("Recent activity")
  expect(root.textContent).toContain("View gift for example/sdk")
  expect(root.textContent?.includes("Start 15 min · $0.09 max")).toBe(state === "expired")
})
