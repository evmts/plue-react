import { packById } from "../../src/features/billing/contract.ts"

// Stripe may send objects or expandable IDs. Only normalized references leave the adapter.
/** @throws {never} */
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
/** @throws {never} */
export function reference(value: unknown): string | null {
  const id = typeof value === "string" ? value : record(value).id
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(id) ? id : null
}
function cents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 99_999_999
}
/** @throws {never} */
export function paidFacts(obj: Record<string, unknown>) {
  const meta = record(obj.metadata)
  const pack = packById(typeof meta.pack_id === "string" ? meta.pack_id : "")
  const details = record(obj.total_details)
  const tax = details.amount_tax ?? 0
  const total = obj.amount_total
  const personId = meta.person_id
  if (!pack || !reference(obj.id) || typeof personId !== "string" || !personId || obj.mode !== "payment" ||
      obj.payment_status !== "paid" || obj.currency !== "usd" || !cents(total) || !cents(tax) ||
      (details.amount_discount ?? 0) !== 0 || (details.amount_shipping ?? 0) !== 0 ||
      (obj.amount_subtotal ?? total) !== pack.amountCents || total !== pack.amountCents + tax ||
      (obj.client_reference_id != null && obj.client_reference_id !== personId)) return
  return {
    personId, packId: pack.id, amountMicroUsd: pack.amountMicroUsd, tax, total,
    orderId: reference(meta.order_id), customerId: reference(obj.customer),
  }
}

export const lifecycle = new Set([
  "checkout.session.expired", "checkout.session.async_payment_failed",
  "charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed",
  "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed",
  "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated",
])

export interface Receipt {
  eventId: string
  type: string
  objectId: string
  sessionId: string | null
  intent: string | null
  charge: string | null
}

/** @throws {never} */
export function receipt(eventId: string, type: string, obj: Record<string, unknown>): Receipt | undefined {
  const objectId = reference(obj.id)
  if (!objectId) return
  return { eventId, type, objectId, sessionId: type.startsWith("checkout.") ? objectId : null,
    intent: reference(obj.payment_intent), charge: type === "charge.refunded" ? objectId : reference(obj.charge) }
}

export type Settlement =
  | { state: "expired" | "open" | "processing" }
  | { state: "review" }
  | ({ state: "paid"; intent: string; charge: string; reversal: number } & NonNullable<ReturnType<typeof paidFacts>>)

// A webhook is a wake-up only. Project the current cumulative provider loss, never add event amounts.
/** @throws {never} */
export function settlement(id: string, session: Record<string, unknown>, disputes: unknown): Settlement {
  if (session.id !== id) return { state: "review" }
  if (session.status === "expired") return { state: "expired" }
  if (session.status === "open") return { state: "open" }
  if (session.status !== "complete") return { state: "review" }
  if (session.payment_status === "unpaid") return { state: "processing" }
  const facts = paidFacts(session)
  const intent = record(session.payment_intent)
  const charge = record(intent.latest_charge)
  const chargeId = reference(charge)
  const intentId = reference(intent)
  if (!facts || !chargeId || !intentId || intent.status !== "succeeded" ||
      charge.currency !== "usd" || charge.amount !== facts.total || charge.paid !== true ||
      !cents(charge.amount_refunded) || charge.amount_refunded > facts.total) return { state: "review" }
  let loss = charge.amount_refunded
  if (charge.disputed === true) {
    const list = record(disputes)
    if (list.has_more !== false || !Array.isArray(list.data) || list.data.length === 0) return { state: "review" }
    for (const item of list.data) {
      const d = record(item)
      if (reference(d.charge) !== chargeId || d.currency !== "usd" || !cents(d.amount)) return { state: "review" }
      if (d.status === "won" || d.status === "warning_closed" || d.status === "prevented") continue
      if (!["needs_response","under_review","lost","warning_needs_response","warning_under_review"].includes(String(d.status))) {
        return { state: "review" }
      }
      loss += d.amount
    }
  }
  const reversal = Math.ceil(facts.amountMicroUsd * Math.min(loss, facts.total) / facts.total)
  return { ...facts, state: "paid", intent: intentId, charge: chargeId, reversal }
}

export interface InventoryPage {
  next: string | null
  paid: { id: string; intent: string | null; amount: number | null }[]
}

// Paginate over every session, including unrelated products. Only retain paid compute references.
/** @throws {never} */
export function inventory(value: unknown, after: string | null): InventoryPage | undefined {
  const page = record(value)
  if (typeof page.has_more !== "boolean" || !Array.isArray(page.data)) return
  const paid: InventoryPage["paid"] = []
  let last: string | null = null
  for (const item of page.data) {
    const obj = record(item)
    last = reference(obj.id)
    if (!last || last === after) return
    const meta = record(obj.metadata)
    if (obj.payment_status !== "paid" || !meta.pack_id || !meta.person_id) continue
    paid.push({ id: last, intent: reference(obj.payment_intent), amount: paidFacts(obj)?.amountMicroUsd ?? null })
  }
  if (page.has_more && !last) return
  return { next: page.has_more ? last : null, paid }
}
