import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isPattern(/^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Zl}\p{Zp}]+$/u), Schema.isMaxLength(400))
const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
// These bounds keep every sum below Number.MAX_SAFE_INTEGER: 100 lines × 100,000 units × 100,000,000 minor units = 1e15.
const Quantity = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100000 }))
const Price = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100000000 }))
const Total = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000000000000000 }))
const Priced = Schema.Array(Schema.Struct({ item: Text, quantity: Quantity, unitPrice: Price })).check(Schema.isMinLength(1), Schema.isMaxLength(100))
const Counted = Schema.Array(Schema.Struct({ item: Text, quantity: Quantity })).check(Schema.isMinLength(1), Schema.isMaxLength(100))
export const Data = Schema.Struct({
  order: Schema.Struct({ id: Text, supplier: Text, currency: Currency, lines: Priced }),
  receipts: Schema.Array(Schema.Struct({ id: Text, order: Text, supplier: Text, lines: Counted })).check(Schema.isMaxLength(100)),
  previousInvoices: Schema.Array(Schema.Struct({ id: Text, order: Text, supplier: Text, lines: Counted })).check(Schema.isMaxLength(100)),
  invoice: Schema.Struct({ id: Text, order: Text, supplier: Text, currency: Currency, lines: Priced, total: Total })
})

type Line = { readonly item: string, readonly quantity: number }
const key = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()
const repeated = (values: readonly string[]) => {
  const keys = values.map(key)
  return [...new Set(values.filter((_, i) => keys.indexOf(keys[i]) !== i))]
}
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)

/**
 * Match exactly, but detect duplicates loosely: a name that differs only in case or spacing never
 * proves a match, and always counts as a possible duplicate or an earlier billing.
 */
export function assess({ order, receipts, previousInvoices, invoice }: typeof Data.Type) {
  const reasons: string[] = []
  if (invoice.order !== order.id) reasons.push("Invoice names order " + invoice.order + ", not " + order.id)
  if (invoice.supplier !== order.supplier) reasons.push("Invoice supplier " + invoice.supplier + " is not " + order.supplier)
  if (invoice.currency !== order.currency) reasons.push("Invoice currency " + invoice.currency + " is not " + order.currency)

  const fromSupplier = previousInvoices.filter(previous => key(previous.supplier) === key(invoice.supplier))
  if (fromSupplier.some(previous => key(previous.id) === key(invoice.id))) reasons.push("Invoice " + invoice.id + " was already recorded")
  for (const id of repeated(fromSupplier.map(previous => previous.id))) reasons.push("Previous invoice " + id + " is listed twice")
  for (const id of repeated(receipts.map(receipt => receipt.id))) reasons.push("Receipt " + id + " is listed twice")
  for (const receipt of receipts) {
    if (receipt.order !== order.id) reasons.push("Receipt " + receipt.id + " names order " + receipt.order)
    if (receipt.supplier !== order.supplier) reasons.push("Receipt " + receipt.id + " names supplier " + receipt.supplier)
  }
  const documents: [string, readonly Line[]][] = [["Order " + order.id, order.lines], ["Invoice " + invoice.id, invoice.lines],
    ...receipts.map((receipt): [string, readonly Line[]] => ["Receipt " + receipt.id, receipt.lines])]
  for (const [name, lines] of documents) {
    for (const item of repeated(lines.map(line => line.item))) reasons.push(name + " repeats item " + item)
  }

  const billed = previousInvoices.filter(previous => key(previous.order) === key(order.id)).flatMap(previous => previous.lines)
  const lines = invoice.lines.map(({ item, quantity, unitPrice }) => {
    const ordered = order.lines.find(line => line.item === item)
    const received = sum(receipts.filter(receipt => receipt.order === order.id && receipt.supplier === order.supplier)
      .flatMap(receipt => receipt.lines).filter(line => line.item === item).map(line => line.quantity))
    const previouslyBilled = sum(billed.filter(line => key(line.item) === key(item)).map(line => line.quantity))
    const problems: string[] = []
    if (!ordered) problems.push("not on the order")
    if (ordered && unitPrice !== ordered.unitPrice) problems.push("unit price " + unitPrice + ", ordered at " + ordered.unitPrice)
    if (ordered && previouslyBilled + quantity > ordered.quantity) {
      problems.push("billed " + (previouslyBilled + quantity) + ", ordered " + ordered.quantity)
    }
    if (previouslyBilled + quantity > received) problems.push("billed " + (previouslyBilled + quantity) + ", received " + received)
    reasons.push(...problems.map(problem => item + ": " + problem))
    return { item, quantity, unitPrice, ordered: ordered?.quantity ?? 0, orderedPrice: ordered?.unitPrice ?? null,
      received, previouslyBilled, matched: problems.length === 0 }
  })
  const lineTotal = sum(invoice.lines.map(line => line.quantity * line.unitPrice))
  if (lineTotal !== invoice.total) reasons.push("Invoice total " + invoice.total + " is not the line total " + lineTotal)
  return { decision: reasons.length ? "hold" as const : "matched" as const, reasons, lines, lineTotal }
}
export function evaluate(data: typeof Data.Type) {
  const { decision, reasons, lines } = assess(data)
  const { id, supplier, total, currency } = data.invoice
  return [(decision === "hold" ? "Hold" : "Matched") + " · " + id + " · " + supplier + " · " + total + " " + currency + " minor units",
    ...reasons.map(reason => "Fix: " + reason),
    ...lines.filter(line => line.matched).map(line => line.item + " · " + line.quantity + " × " + line.unitPrice + " · line matches"),
    decision === "hold" ? "Next: correct the evidence and match again. No payment made." : "Next: send for payment approval. No payment made."
  ].join("\n")
}
export const { flow, trigger, layer, run } = researchFlow("invoice-match", "Supplier invoice matching", Data, evaluate)
export default flow
