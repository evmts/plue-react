// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { mountCloud } from "../src/ui/CloudPage.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  history.replaceState({}, "", "/")
})

it("explains pending shutdown without offering a stopped terminal", async () => {
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({ sessions: [{ id: "cloud-test", phase: "closing", until: null }] })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [{ id: "cloud-test", branch: "work", status: "stopping" }] })
    if (path !== "/api/billing/account") throw Error(path)
    return Response.json({ balanceMicroUsd: 0, packs: [], ledger: [] })
  })
  const root = document.createElement("div")
  await mountCloud(root)
  expect(root.textContent).toContain("The timer has stopped")
  expect(root.textContent).toContain("Refresh session status")
  expect(root.textContent).not.toContain("Open terminal")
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
  await mountCloud(root, true)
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
  await mountCloud(root, true)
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
  await mountCloud(root, true)
  expect(root.textContent).toContain("Gift redeemed · Clock pending")
  expect(root.textContent).toContain("30-day clock starts once local agent checks and hosted GitHub checks both work.")
  expect(root.textContent).toContain("Local agent checksWorking")
  expect(root.textContent).toContain("Hosted GitHub checksPending")
  const labels = Array.from(root.querySelectorAll("button")).map(b => b.textContent)
  expect(labels).toContain("Start 15 min · Sponsored")
  expect(labels).toContain("Confirm hosted GitHub checks work")
  expect(labels).not.toContain("Confirm local agent checks work")
})

it.each([true,false])("binds checkout retries to one order and requires a ready workspace, ready=%s", async ready => {
  history.replaceState({}, "", "/cloud?source=example&billing=success&order=" + crypto.randomUUID())
  const attempts: string[] = []
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/cloud") return Response.json({ sessions: [] })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: ready ? [
      { id: "example", branch: "main", status: "ready" },
    ] : [] })
    if (path === "/api/billing/checkout") {
      attempts.push(new Headers(init?.headers).get("idempotency-key")!)
      return Response.json({}, { status: 202 })
    }
    expect(path).toBe("/api/billing/account")
    expect(new Headers(init?.headers).get("x-smithers-order")).toBe(new URLSearchParams(location.search).get("order"))
    return Response.json({ balanceMicroUsd: 0, minAdmitMicroUsd: 90000, packs: [{ id: "pack_10", label: "$10" }],
      ledger: [], stripeConfigured: true })
  })
  const root = document.createElement("div")
  await mountCloud(root, true)
  expect(root.textContent).not.toContain("credited")
  const buy = [...root.querySelectorAll("button")].find(b => b.textContent === "Add $10")
  if (!ready) return expect(buy).toBeUndefined()
  buy!.click()
  await vi.waitFor(() => expect(buy!.textContent).toContain("Continue"))
  buy!.click()
  await vi.waitFor(() => expect(attempts).toHaveLength(2))
  expect(attempts[0]).toMatch(/^[a-f0-9-]{36}$/)
  expect(attempts[1]).toBe(attempts[0])
})

it("shows the private waitlist even with a ready workspace and a stale checkout link", async () => {
  history.replaceState({}, "", "/cloud?source=example&billing=success&order=example")
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/cloud") return Response.json({ sessions: [] })
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [{ id: "example", status: "ready" }] })
    if (path !== "/api/billing/account") throw Error(path)
    return Response.json({ balanceMicroUsd: 90000, packs: [{ id: "pack", label: "$10" }], ledger: [], stripeConfigured: true })
  })
  const root = document.createElement("div")
  await mountCloud(root)
  expect(root.querySelector('a[href="https://ci.smithers.sh/invite"]')?.textContent).toBe("Join the waitlist")
  expect(root.querySelector('a[href="/refunds/"]')).not.toBeNull()
  expect(root.textContent).not.toMatch(/\$\d|per minute|add credit|price|start 15 min/i)
  expect(root.querySelector("button")).toBeNull()
})
