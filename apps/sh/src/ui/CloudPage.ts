import { CLOUD_FORK_HOURLY_MICRO_USD, CLOUD_FORK_INSTANCE, CLOUD_FORK_RATE_HEADER, cloudForkChargeMicroUsd, type BillingAccountState } from "@smthrs/mvp/contracts/billing"
import { isRepositoryOwnerRoute } from "../protocol/Repository.ts"
import type { Sandbox } from "../protocol/Schemas.ts"
import { money, sessionMinutes } from "./CloudPricing.ts"
import "./cloud.css"

type Session = { id: string; phase: string; source: string; until: number | null }
const workspace = (sandbox: Sandbox) => {
  if (!sandbox.repo) return "/app/" + sandbox.id
  const { org, repo } = sandbox.repo
  return (isRepositoryOwnerRoute(org) ? "/" : "/app/repos/") + org + "/" + repo + "/" + sandbox.id
}

export async function mountCloud(root: HTMLElement) {
  document.title = "Smithers Cloud"
  const params = new URLSearchParams(location.search)
  const source = params.get("source") ?? (params.has("billing") ? sessionStorage.getItem("cloud-source") : null)
  const main = document.createElement("main")
  main.className = "cloud"
  root.replaceChildren(main)
  const node = <K extends keyof HTMLElementTagNameMap>(target: HTMLElement, tag: K, text: string) => {
    const child = document.createElement(tag)
    child.textContent = text
    target.append(child)
    return child
  }
  const link = (target: HTMLElement, name: string, href: string) => {
    node(target, "a", name).href = href
  }
  const section = (name: string) => {
    const part = node(main, "section", "")
    node(part, "h2", name)
    return part
  }
  link(main, "← Smithers", "/")
  node(main, "h1", "Smithers Cloud")
  node(main, "p", "Fork a workspace, run your build, and reuse matching results. Local workflows stay free.")
  const plan = section("Cloud fork")
  node(plan, "strong", money(CLOUD_FORK_HOURLY_MICRO_USD) + " / hour")
  const { vcpu, memoryMib, diskMb } = CLOUD_FORK_INSTANCE
  node(plan, "p", `${vcpu} vCPUs · ${memoryMib / 1024} GiB memory · ${diskMb / 1000} GB disk · build cache included`)
  const terms = node(plan, "p", "Billed by the second from when the terminal is ready until stop, including idle time. We reserve the maximum and return unused credit. Closing the tab leaves the session running. Model usage is separate.")
  link(plan, "Pricing and cost calculator", source ? "/pricing#source=" + encodeURIComponent(source) : "/pricing")
  const message = node(main, "p", "Checking your account…")
  message.setAttribute("role", "status")
  const button = (target: HTMLElement, name: string, action: () => Promise<void>) => {
    const b = node(target, "button", name)
    b.onclick = async () => {
      const buttons = [...main.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]
      buttons.forEach(item => item.disabled = true)
      try { await action() }
      catch { message.textContent = "Request interrupted. Refresh to check your account before retrying." }
      finally { buttons.forEach(item => item.disabled = false) }
    }
    return b
  }
  try {
    const result = await fetch("/api/billing/account", { cache: "no-store" })
    if (result.status === 401) {
      message.textContent = "Sign in to see your balance and workspaces."
      link(main, "Sign in with GitHub", "/api/auth/sign-in?return=" + encodeURIComponent(location.pathname + location.search))
      return
    }
    if (!result.ok) {
      message.textContent = "Cloud purchases are currently unavailable."
      link(main, "Open the sandbox preview", "/app")
      return
    }
    const account: BillingAccountState = await result.json()
    message.textContent = params.get("billing") === "success"
      ? "Checkout returned. Your balance updates after payment confirmation." : ""
    const balance = section("Available credit")
    node(balance, "strong", money(account.balanceMicroUsd))
    if (account.sponsored) {
      terms.textContent = "Sponsored compute. No credit is reserved or charged. Model usage is separate."
      node(balance, "p", "Usage at list price " + money(account.sponsoredUsageMicroUsd ?? 0) + " · Charged $0")
    } else node(balance, "p", "One-time purchases · No automatic renewal")
    for (const pack of account.sponsored ? [] : account.packs) {
      const buy = button(balance, "Add " + pack.label, async () => {
        const checkout = await fetch("/api/billing/checkout", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packId: pack.id }),
        })
        if (!checkout.ok) { message.textContent = "Checkout unavailable. Please try again later."; return }
        const url = new URL((await checkout.json()).url)
        if (url.origin !== "https://checkout.stripe.com") throw new Error()
        if (source) sessionStorage.setItem("cloud-source", source)
        else sessionStorage.removeItem("cloud-source")
        location.assign(url)
      })
      buy.disabled = !account.stripeConfigured
    }
    if (!account.sponsored && !account.stripeConfigured) node(balance, "p", "Checkout is currently unavailable.")
    link(balance, "Refresh balance", location.href)
    const [list, roster] = await Promise.all([fetch("/api/cloud"), fetch("/api/sandboxes")])
    if (!list.ok || !roster.ok) throw new Error()
    const { sessions } = await list.json() as { sessions: Session[] }
    const { sandboxes } = await roster.json() as { sandboxes: Sandbox[] }
    const byId = (id: string) => sandboxes.find(s => s.id === id)
    for (const session of sessions) {
      const box = byId(session.id)
      const active = section(box?.branch ?? "Cloud session")
      node(active, "p", session.until ? "Stops by " + new Date(session.until).toLocaleString() : session.phase)
      if (box && session.phase === "running") link(active, "Open terminal", workspace(box))
      if (box && session.phase === "running") button(active, "Stop session", async () => {
        const res = await fetch("/api/sandboxes/" + session.id + "/stop", { method: "POST" })
        if (!res.ok) { message.textContent = "Stop not confirmed. Retry Stop."; return }
        location.replace("/cloud")
      })
    }
    const selected = source && byId(source)
    if (selected && !selected.id.startsWith("cloud-") && selected.status === "ready") {
      const launch = section("New cloud fork")
      node(launch, "p", (selected.repo ? selected.repo.org + "/" + selected.repo.repo + " · " : "") + selected.branch)
      node(launch, "p", "Choose a time limit. Save changes with sfs commit before the session ends.")
      const attempt = crypto.randomUUID()
      for (const minutes of sessionMinutes) {
        const seconds = minutes * 60
        const maximum = cloudForkChargeMicroUsd(seconds)
        button(launch, "Start " + minutes + " min · " + (account.sponsored ? "$0 (" + money(maximum) + " list)" : money(maximum) + " max"), async () => {
          message.textContent = "Starting your cloud fork…"
          const res = await fetch("/api/cloud", { method: "POST", headers: {
            [CLOUD_FORK_RATE_HEADER]: String(CLOUD_FORK_HOURLY_MICRO_USD),
            "idempotency-key": attempt, "x-smithers-seconds": String(seconds), "x-smithers-source": selected.id,
          } })
          if (!res.ok) {
            message.textContent = res.status === 409 ? "Refresh to review the current rate and session status." :
              res.status === 402 ? "Add credit to start." : res.status === 429 ?
              "Workspace limit reached. Stop an existing sandbox or check your daily fork limit." :
              "Could not start this fork. Refresh to check your balance and sessions."
            return
          }
          const session: Session = await res.json()
          if (session.phase !== "running") { location.reload(); return }
          location.assign(workspace({ ...selected, id: session.id }))
        }).disabled = !account.sponsored && account.balanceMicroUsd < Math.max(maximum, account.minAdmitMicroUsd)
      }
      if (!account.sponsored && account.balanceMicroUsd < account.minAdmitMicroUsd) node(launch, "p", "Minimum balance " + money(account.minAdmitMicroUsd))
    } else link(main, "Choose a workspace in the preview", "/app")
    const history = section("Recent activity")
    if (!account.ledger.length) node(history, "p", "No transactions yet.")
    for (const item of account.ledger) {
      const entry = node(history, "div", "")
      node(entry, "span", new Date(item.createdAt).toLocaleDateString() + " · " + item.description)
      node(entry, "b", money(item.amountMicroUsd))
    }
    link(main, "Terms", "/terms/")
    link(main, "Refunds", "/refunds/")
  } catch { message.textContent = "Could not load your account. Refresh to try again." }
}
