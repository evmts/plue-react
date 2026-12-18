import { cloudSalesEnabled, cloudWaitlist } from "../protocol/CloudAccess.ts"
import { CLOUD_FORK_HOURLY_MICRO_USD, CLOUD_FORK_INSTANCE, CLOUD_FORK_RATE_HEADER, cloudForkChargeMicroUsd, type BillingAccountState } from "../../../mvp/src/features/billing/contract.ts"
import { purchaseKeys } from "../../../mvp/src/features/billing/browserNav.ts"
import { giftActivatePath, giftForkPath, redeemGiftPath, type CloudGift, type CloudGiftCheck } from "../protocol/CloudGift.ts"
import { canonicalSlug, isRepositoryOwnerRoute } from "../protocol/Repository.ts"
import type { Sandbox } from "../protocol/Schemas.ts"
import { money, sessionMinutes } from "./CloudPricing.ts"
import "./cloud.css"

type Session = { id: string; phase: string; sponsored?: boolean; source: string; until: number | null }
const workspace = (sandbox: Sandbox) => {
  if (!sandbox.repo) return "/app/" + sandbox.id
  const { org, repo } = sandbox.repo
  return (isRepositoryOwnerRoute(org) ? "/" : "/app/repos/") + org + "/" + repo + "/" + sandbox.id
}

export async function mountCloud(root: HTMLElement, sales = cloudSalesEnabled(import.meta.env.SH_CLOUD_SALES)) {
  document.title = "Smithers Cloud"
  const keys = purchaseKeys()
  const params = new URLSearchParams(location.search)
  const giftPage = params.get("gift") === "1"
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
  const link = (target: HTMLElement, name: string, href: string, className = "") => {
    const a = node(target, "a", name)
    a.href = href
    if (className) a.className = className
  }
  const section = (name: string) => {
    const part = node(main, "section", "")
    node(part, "h2", name)
    return part
  }
  link(main, "← Smithers", "/", "cloud-back")
  node(main, "h1", giftPage ? "Team CI gift" : "Smithers Cloud")
  let terms: HTMLParagraphElement | undefined
  const plan = section(sales ? "Cloud fork" : "Private waitlist")
  if (giftPage) plan.remove()
  else if (sales) {
    node(plan, "strong", money(cloudForkChargeMicroUsd(60)) + " / min")
    const { vcpu, memoryMib, diskMb } = CLOUD_FORK_INSTANCE
    node(plan, "p", `${vcpu} vCPUs · ${memoryMib / 1024} GiB memory · ${diskMb / 1000} GB disk · build cache included`)
    terms = node(plan, "p", "Billed by the second from when the terminal is ready until we accept Stop or the time limit expires. Idle time counts. We reserve the maximum and return unused credit after shutdown is confirmed. Closing the tab leaves the session running. Model usage is separate.")
    link(plan, "Pricing and cost calculator", source ? "/pricing#source=" + encodeURIComponent(source) : "/pricing")
  } else {
    node(plan, "p", "Smithers Cloud is invite-only. Local and self-hosted CI are free.")
    link(plan, "Join the waitlist", cloudWaitlist, "cloud-action")
    link(main, "Support and cancellation", "mailto:support@smithers.sh")
    link(main, "Refunds", "/refunds/")
  }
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
    const order = params.get("order")
    const sessionsOnly = giftPage || !sales && !order
    const result = await fetch(sessionsOnly ? "/api/cloud" : "/api/billing/account", {
      cache: "no-store", headers: !giftPage && order ? { "x-smithers-order": order } : {},
    })
    if (result.status === 401) {
      const authCard = document.createElement("div")
      authCard.className = "cloud-auth"
      message.textContent = giftPage ? "Sign in with your invited GitHub account." : sales ? "Sign in to see your balance and workspaces." : "Already have access? Sign in to manage your sessions."
      authCard.append(message)
      link(authCard, "Sign in with GitHub", "/api/auth/sign-in?return=" + encodeURIComponent(location.pathname + location.search), "cloud-action")
      main.append(authCard)
      return
    }
    if (!result.ok) {
      message.textContent = giftPage ? "Team gifts are currently unavailable." : "Cloud account information is currently unavailable."
      if (sales) link(main, "Open the sandbox preview", "/app")
      return
    }
    message.textContent = !sessionsOnly && params.get("billing") === "success"
      ? "Checkout returned. Your balance updates after payment confirmation." : ""
    const [list, roster] = await Promise.all([sessionsOnly ? result : fetch("/api/cloud"), fetch("/api/sandboxes")])
    if (!list.ok || !roster.ok) throw new Error()
    const { sessions, gift } = await list.json() as { sessions: Session[]; gift?: CloudGift }
    const { sandboxes } = await roster.json() as { sandboxes: Sandbox[] }
    const byId = (id: string) => sandboxes.find(s => s.id === id)
    const selected = source && byId(source)
    const matching = (box: Sandbox) => !!box.repo && canonicalSlug(box.repo.org, box.repo.repo) === gift?.repo
    if (giftPage) {
      if (!gift) {
        message.textContent = "No team gift is available for this account. Check with your team."
      } else {
        const panel = section(gift.team + " · " + gift.repo)
        panel.className = "cloud-gift"
        const formatDate = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })
        node(panel, "strong", gift.state === "available" ? "30 days of Cloud CI"
          : gift.state === "pending_activation" ? "Gift redeemed · Clock pending"
          : gift.state === "active" ? "Gift active" : "Gift expired")
        if (gift.state === "available") {
          node(panel, "p", "Redeem by " + formatDate(gift.redeemBy) + " · 30-day clock starts once local agent checks and hosted GitHub checks both work.")
        } else if (gift.state === "pending_activation") {
          node(panel, "p", "30-day clock starts once local agent checks and hosted GitHub checks both work."
            + (gift.activateBy !== null ? " Activate by " + formatDate(gift.activateBy) + "." : ""))
        } else {
          node(panel, "p", (gift.state === "active" ? "Ends " : "Ended ") + formatDate(gift.expiresAt ?? gift.redeemBy))
        }
        node(panel, "p", "No card · No automatic renewal")
        for (const [name, count, limit] of [
          ["15-minute forks", gift.forks, gift.forkLimit],
          ["Agent CI checks", gift.checks, gift.checkLimit],
        ] as const) {
          const line = node(panel, "div", "")
          node(line, "span", name)
          node(line, "b", count + " / " + limit + " used")
        }
        if (gift.state === "pending_activation" && gift.checksReady) {
          for (const [name, ready] of [
            ["Local agent checks", gift.checksReady.localAgent],
            ["Hosted GitHub checks", gift.checksReady.hostedGitHub],
          ] as const) {
            const line = node(panel, "div", "")
            node(line, "span", name)
            node(line, "b", ready ? "Working" : "Pending")
          }
        }
        node(panel, "p", "Shared by your team. Each start counts, even if it fails. GitHub runners and model usage are separate.")
        if (gift.state === "available") {
          const label = node(panel, "label", "One-use gift code")
          const input = node(label, "input", "")
          input.type = "password"
          input.autocomplete = "off"
          input.spellcheck = false
          const redeem = button(panel, "Redeem for the team", async () => {
            const code = input.value.trim()
            input.value = ""
            const res = await fetch(redeemGiftPath, { method: "POST", headers: { "content-type": "text/plain" },
              body: code, redirect: "error", cache: "no-store" })
            if (res.status === 201) { location.reload(); return }
            message.textContent = "Could not redeem this code. Check the code or refresh to see if a teammate used it."
          })
          input.onkeydown = event => { if (event.key === "Enter") redeem.click() }
        } else if (gift.state === "expired") {
          node(panel, "p", "Ask your team for another invitation.")
        } else {
          if (gift.forks >= gift.forkLimit) {
            node(panel, "p", "All sponsored forks have been used.")
          } else if (!gift.canStart) {
            node(panel, "p", "Less than 18 minutes left. There isn’t time to start another fork.")
          } else {
            const box = source ? selected || undefined : sandboxes.find(b => b.isMain && matching(b))
            if (box && matching(box) && !box.id.startsWith("cloud-") && box.status === "ready") {
              const attempt = crypto.randomUUID()
              node(panel, "p", "Workspace · " + box.branch)
              button(panel, "Start 15 min · Sponsored", async () => {
                message.textContent = "Starting your sponsored fork…"
                const res = await fetch(giftForkPath, { method: "POST", headers: {
                  "idempotency-key": attempt, "x-smithers-source": box.id, "x-smithers-seconds": "900",
                } })
                if (!res.ok) { message.textContent = "Sponsored fork unavailable. Refresh to check team limits."; return }
                const session: Session = await res.json()
                if (session.phase !== "running") { location.reload(); return }
                location.assign(workspace({ ...box, id: session.id }))
              })
            } else {
              const prefix = isRepositoryOwnerRoute(gift.repo.split("/")[0]!) ? "/" : "/app/repos/"
              link(panel, "Open " + gift.repo, prefix + gift.repo)
            }
          }
          if (gift.state === "pending_activation" && gift.checksReady) {
            const confirmCheck = (check: CloudGiftCheck, label: string) => button(panel, label, async () => {
              const res = await fetch(giftActivatePath, { method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ check }), redirect: "error", cache: "no-store" })
              if (res.ok) { location.reload(); return }
              message.textContent = "Could not update gift readiness. Refresh to see if a teammate already updated it."
            })
            if (!gift.checksReady.localAgent) confirmCheck("local_agent", "Confirm local agent checks work")
            if (!gift.checksReady.hostedGitHub) confirmCheck("hosted_github", "Confirm hosted GitHub checks work")
          }
        }
      }
      link(main, "Refresh gift status", location.href)
    } else if (gift) {
      const panel = section("Team CI gift")
      main.insertBefore(panel, plan)
      link(panel, gift.state === "available" ? "Redeem for " + gift.repo : "View gift for " + gift.repo,
        "/cloud?gift=1" + (source ? "&source=" + encodeURIComponent(source) : ""))
    }
    for (const session of sessions) {
      if (giftPage && !session.sponsored) continue
      const box = byId(session.id)
      const active = section(box?.branch ?? "Cloud session")
      node(active, "p", session.phase === "closing"
        ? "The timer has stopped. We’ll finish closing this session automatically."
        : session.until ? "Stops by " + new Date(session.until).toLocaleString() : session.phase)
      if (session.phase === "closing") link(active, "Refresh session status", location.href)
      if (box && session.phase === "running") link(active, "Open terminal", workspace(box))
      if (box && session.phase === "running") button(active, "Stop session", async () => {
        const res = await fetch("/api/sandboxes/" + session.id + "/stop", { method: "POST" })
        if (!res.ok) { message.textContent = "Stop not confirmed. Refresh to check the timer or retry Stop."; return }
        location.reload()
      })
    }
    if (sessionsOnly) return
    const account: BillingAccountState = await result.json()
    if (account.receipt && account.receipt.order === order) {
      message.textContent = "Order " + order + " · " + account.receipt.status
    }
    if (!sales || !terms) return
    const balance = section("Available credit")
    node(balance, "strong", money(account.balanceMicroUsd))
    if (account.sponsored) {
      terms.textContent = "Sponsored compute. No credit is reserved or charged. Model usage is separate."
      node(balance, "p", "Usage at list price " + money(account.sponsoredUsageMicroUsd ?? 0) + " · Charged $0")
    } else node(balance, "p", "One-time purchases · No automatic renewal · Team CI access is separate")
    const ready = selected && selected.status === "ready" && !selected.id.startsWith("cloud-")
    if (!account.sponsored && !ready) node(balance, "p", "Choose a ready workspace before adding credit.")
    for (const pack of account.sponsored || !ready ? [] : account.packs) {
      const buy = button(balance, "Add " + pack.label, async () => {
        const checkout = await fetch("/api/billing/checkout", {
          method: "POST", headers: { "content-type": "application/json", "idempotency-key": keys.current(pack.id) },
          body: JSON.stringify({ packId: pack.id }),
        })
        if (checkout.status === 202) {
          message.textContent = "Preparing checkout. Select the same pack again to continue."
          buy.textContent = "Continue " + pack.label + " checkout"
          return
        }
        if (!checkout.ok) {
          const error = await checkout.json()
          if (error.code === "order_closed" || error.code === "order_conflict") keys.forget(pack.id)
          message.textContent = "Check your balance and contact support before starting another purchase."
          return
        }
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
    const offered = gift && selected && matching(selected) && (gift.state === "available" || gift.canStart)
    if (!offered && selected && !selected.id.startsWith("cloud-") && selected.status === "ready") {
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
    } else if (!offered) link(main, "Choose a workspace in the preview", "/app")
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
