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

it.each(["pending_activation", "active", "expired"])("keeps history and a separate paid choice for %s gifts", async state => {
  history.replaceState({}, "", "/cloud?source=example")
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({ sessions: [], gift: { state, repo: "example/sdk", canStart: state !== "expired" } })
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

it("renders pending_activation readiness and confirmation actions on the gift page", async () => {
  history.replaceState({}, "", "/cloud?gift=1")
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({
      sessions: [],
      gift: {
        team: "TinyCloud", repo: "example/sdk", state: "pending_activation",
        redeemBy: Date.UTC(2026, 11, 20), activateBy: null, activatedAt: null, expiresAt: null,
        checksReady: { localAgent: true, hostedGitHub: false },
        forks: 1, forkLimit: 5, canStart: true, checks: 1, checkLimit: 10, dueMicroUsd: 0,
      },
    })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [
      { id: "example", branch: "main", isMain: true, status: "ready", repo: { org: "example", repo: "sdk" } },
    ] })
    throw Error(path)
  })
  const root = document.createElement("div")
  await mountCloud(root)
  expect(root.textContent).toContain("Gift redeemed · Clock pending")
  expect(root.textContent).toContain("30-day clock starts once local agent checks and hosted GitHub checks both work.")
  expect(root.textContent).toContain("Local agent checksWorking")
  expect(root.textContent).toContain("Hosted GitHub checksPending")
  const labels = Array.from(root.querySelectorAll("button")).map(b => b.textContent)
  expect(labels).toContain("Start 15 min · $0")
  expect(labels).toContain("Confirm hosted GitHub checks work")
  expect(labels).not.toContain("Confirm local agent checks work")
})
