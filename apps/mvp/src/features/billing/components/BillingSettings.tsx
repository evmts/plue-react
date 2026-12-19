import { Badge, Button, Field, Input, Label, RelativeTime } from "@smthrs/ui"
import { paperVars } from "@smthrs/ui/design"
import "@smthrs/ui/design.css"
import { useLiveQuery } from "@tanstack/react-db"
import { useLocation } from "@tanstack/react-router"
import type { FormEvent } from "react"
import { useShownMode } from "../../theme/components/ThemeButton"
import { formatUsd } from "../contract"
import { useBillingOptional } from "./BillingContext"
import "./billing.css"

const CHECKOUT_ERROR_COPY: Readonly<Record<string, string>> = {
  not_configured: "Checkout is unavailable for this account.",
  person_only: "Only a signed-in person can purchase compute credits.",
  unavailable: "Refresh your balance before retrying the same pack.",
  preparing: "Preparing checkout. Select the same pack again to continue.",
  order_closed: "This order is closed. Refresh your balance before starting a new purchase.",
  order_conflict: "This order belongs to another checkout. Refresh before starting again.",
  payment_review: "Payment under review. Contact support before buying again.",
}

export function BillingSettings({ admin }: { readonly admin: boolean }) {
  const billing = useBillingOptional()
  if (billing === null) return null
  return <BillingSettingsInner billing={billing} admin={admin} />
}

function BillingSettingsInner({
  billing,
  admin,
}: {
  readonly billing: NonNullable<ReturnType<typeof useBillingOptional>>
  readonly admin: boolean
}) {
  const { queries, actions } = billing
  const { data: state } = useLiveQuery(queries.state)
  const mode = useShownMode()
  const location = useLocation()
  const searchParams = new URLSearchParams(location.searchStr)
  const billingFlag = searchParams.get("billing")
  const account = state?.account ?? null
  const loading = state?.status === "loading"
  const checkoutPackId = state?.checkoutPackId ?? null
  const checkoutError = state?.checkoutError ?? null

  const salesEnabled = state?.status === "ready" && account?.salesEnabled === true
  const canBuy = salesEnabled && account?.stripeConfigured === true
  const showBalance = account !== null && (canBuy || account.balanceMicroUsd !== 0 || account.lifetimeSpentMicroUsd > 0)

  const badge =
    account?.computeAccess === "deployment"
      ? { label: "Included (maintainer)", variant: "success" as const }
      : !salesEnabled
      ? { label: "Cloud private waitlist", variant: "muted" as const }
      : account?.computeAccess === "paid"
      ? { label: "Cloud sandboxes active", variant: "success" as const }
      : { label: "Local and self-hosted", variant: "muted" as const }

  const standardRate = account?.rates.find((r) => r.instance === account.defaultInstance)

  const submitGrant = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const login = String(form.get("login") ?? "").trim()
    const amountUsd = Number(form.get("amountUsd") ?? 0)
    const note = String(form.get("note") ?? "").trim()
    if (login === "" || !Number.isFinite(amountUsd) || amountUsd <= 0) return
    void actions.grant({ login, amountUsd, note })
  }

  return (
    <section
      id="billing"
      className="billing-settings sm-paper"
      data-theme={mode}
      style={{ background: paperVars.surface }}
      aria-label="Cloud compute credits"
    >
      <div className="billing-settings-head">
        <h2>Cloud compute &amp; credits</h2>
        <div className="billing-controls">
          <Badge variant={badge.variant}>{badge.label}</Badge>
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void actions.load()}>
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </div>

      {billingFlag ? (
        <p className="billing-note" role="status">
          {account?.receipt && account.receipt.order === searchParams.get("order")
            ? `Order ${account.receipt.order} · ${account.receipt.status}`
            : "Refresh to check your order status and balance."}
        </p>
      ) : null}

      {showBalance ? (
        <div className="billing-balance-row">
          <div>
            <span className="billing-balance-amount">{formatUsd(account.balanceMicroUsd)}</span>
            {account.lifetimeSpentMicroUsd > 0 ? (
              <span className="billing-note" style={{ marginLeft: "0.75rem" }}>
                Spent {formatUsd(account.lifetimeSpentMicroUsd)}
              </span>
            ) : null}
          </div>
          {canBuy && standardRate !== undefined ? (
            <div className="billing-rates">
              <span>{standardRate.instance} ({standardRate.vcpu} vCPU · {standardRate.memoryGib} GiB) · ${standardRate.hourlyUsd.toFixed(2)}/hr</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className="billing-note"><a href="/terms/">Terms</a> · <a href="/refunds/">Refunds</a></p>
      {canBuy ? (
        <div className="billing-packs" aria-label="Top up compute credits">
          {account.packs.map((pack) => (
            <Button
              key={pack.id}
              size="sm"
              variant="solid"
              disabled={checkoutPackId !== null}
              onClick={() => void actions.checkout(pack.id)}
            >
              {checkoutPackId === pack.id ? "Opening checkout…" : `Add ${pack.label}`}
            </Button>
          ))}
        </div>
      ) : null}

      {canBuy && checkoutError !== null ? (
        <p className="billing-note" role="status">{CHECKOUT_ERROR_COPY[checkoutError] ?? `Checkout error (${checkoutError}).`}</p>
      ) : null}

      <p className="billing-note">
        Use your own agent locally for free via MCP (<code>smthrs node serve</code>).
      </p>

      {account !== null && account.ledger.length > 0 ? (
        <ul className="billing-ledger" aria-label="Compute ledger">
          {account.ledger.slice(0, 10).map((entry) => (
            <li key={entry.id} className="billing-ledger-row">
              <span>
                {entry.description}
                {" · "}
                <RelativeTime ts={Date.parse(entry.createdAt)} />
              </span>
              <span>
                <strong>{entry.amountMicroUsd >= 0 ? `+${formatUsd(entry.amountMicroUsd)}` : formatUsd(entry.amountMicroUsd)}</strong>
                {" "}
                <span className="billing-note">({formatUsd(entry.balanceAfterMicroUsd)})</span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {admin && salesEnabled ? (
        <form className="billing-grant-form" aria-label="Grant compute credits" onSubmit={submitGrant}>
          <Field>
            <Label htmlFor="billing-grant-login">GitHub login</Label>
            <Input id="billing-grant-login" name="login" placeholder="octocat" required autoComplete="off" />
          </Field>
          <Field>
            <Label htmlFor="billing-grant-usd">Amount (USD)</Label>
            <Input id="billing-grant-usd" name="amountUsd" type="number" min={1} max={1000} step={1} defaultValue={10} required />
          </Field>
          <Field>
            <Label htmlFor="billing-grant-note">Note</Label>
            <Input id="billing-grant-note" name="note" placeholder="Contributor grant" autoComplete="off" />
          </Field>
          <Button size="sm" type="submit" disabled={state?.grantSaving === true}>
            {state?.grantSaving === true ? "Granting…" : "Grant credits"}
          </Button>
          {state?.grantStatus ? <span className="billing-note" role="status">{state.grantStatus}</span> : null}
        </form>
      ) : null}
    </section>
  )
}
