/** Heavy stateful differential and concurrency fuzzer for apps/mvp cloud compute billing. */
import { Fuzz } from "@smthrs/fuzz"
import { Arbitrary, ConfigProvider, Effect, Option, Redacted, Schema } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "vitest"
import * as TestDatabase from "../../db/TestDatabase.ts"
import {
  chargeMicroUsd,
  cloudForkChargeMicroUsd,
  COMPUTE_PACKS,
  type ComputeAccessMode,
  type ComputePackId,
  INSTANCE_SPECS,
  MIN_ADMIT_MICRO_USD,
} from "../../src/features/billing/contract.ts"
import { type Actor } from "../Actor.vibe"
import { BillingProvider } from "./BillingProvider.ts"
import * as BillingStore from "./BillingStore.vibe"
import * as ComputeAccess from "./ComputeAccess.vibe"
import { computeStripeHmacHex, parseStripeSignature, STRIPE_TOLERANCE_SECONDS, timingSafeEqualHex } from "./StripeCrypto.ts"
import * as StripeProvider from "./StripeProvider.vibe"

const DEFAULT_SEED = Number(process.env.EFFECT_FUZZ_SEED ?? "20261218")
const PURE_EXECUTIONS = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? "2000")
const WEBHOOK_EXECUTIONS = Number(process.env.EFFECT_FUZZ_WEBHOOK_EXECUTIONS ?? "500")
const PG_EXECUTIONS = Number(process.env.EFFECT_FUZZ_PG_EXECUTIONS ?? "200")
const RACE_EXECUTIONS = Number(process.env.EFFECT_FUZZ_RACE_EXECUTIONS ?? "80")

const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

// ============================================================================
// Pure Reference Model (exact mirror of spec/lean/billing/BillingLedger.lean)
// ============================================================================

interface ModelAccount {
  balance: number
  purchased: number
  spent: number
  grants: number
  manualRefunds: number
  sponsoredUsage: number
  ledgerSum: number
}

interface ModelCheckout {
  readonly personId: 1 | 2
  readonly amount: number
  status: "pending" | "completed" | "expired"
}

type ModelLease =
  | { readonly kind: "heldPaid"; readonly reserved: number }
  | { readonly kind: "heldSponsored"; readonly quoted: number }
  | { readonly kind: "closed" }

interface ModelGen {
  readonly personId: 1 | 2
  readonly instance: string
  readonly paidMode: boolean
  billedSeconds: number
  billedMicroUsd: number
}

interface ModelState {
  readonly accounts: { readonly 1: ModelAccount; readonly 2: ModelAccount }
  readonly usedKeys: Set<string>
  readonly checkouts: Map<string, ModelCheckout>
  readonly leases: Map<string, ModelLease>
  readonly gens: Map<number, ModelGen>
  ownerId: 1 | 2 | null
}

const makeEmptyAccount = (): ModelAccount => ({
  balance: 0,
  purchased: 0,
  spent: 0,
  grants: 0,
  manualRefunds: 0,
  sponsoredUsage: 0,
  ledgerSum: 0,
})

const makeInitialModel = (): ModelState => ({
  accounts: { 1: makeEmptyAccount(), 2: makeEmptyAccount() },
  usedKeys: new Set(),
  checkouts: new Map(),
  leases: new Map(),
  gens: new Map(),
  ownerId: null,
})

const openPaidHolds = (st: ModelState, pid: 1 | 2): number => {
  let total = 0
  for (const [k, v] of st.leases) {
    if (k.startsWith(`${pid}:`) && v.kind === "heldPaid") total += v.reserved
  }
  return total
}

const settledSpend = (st: ModelState, pid: 1 | 2): number => st.accounts[pid].spent - openPaidHolds(st, pid)

const quoteMatchesDuration = (seconds: number, reserved: number): boolean => {
  if (seconds !== 900 && seconds !== 3600) return false
  if (reserved === cloudForkChargeMicroUsd(seconds)) return true
  const previous = seconds === 900 ? [37_008, 75_000] : [148_032, 300_000]
  return previous.includes(reserved)
}

const modelComputeAccess = (st: ModelState, pid: 1 | 2, isMember: boolean): ComputeAccessMode => {
  if (st.ownerId === pid || isMember) return "deployment"
  return st.accounts[pid].balance >= MIN_ADMIT_MICRO_USD ? "paid" : "none"
}

type FuzzOp =
  | { readonly op: "recordCheckout"; readonly sid: number; readonly pid: 1 | 2; readonly packIdx: number }
  | { readonly op: "expireCheckout"; readonly sid: number }
  | {
    readonly op: "credit"
    readonly pid: 1 | 2
    readonly kind: "topup" | "admin_grant" | "refund"
    readonly amount: number
    readonly keyId: number
    readonly sid: number | null
  }
  | { readonly op: "holdLease"; readonly pid: 1 | 2; readonly lid: number; readonly seconds: number }
  | { readonly op: "settleLease"; readonly pid: 1 | 2; readonly lid: number; readonly seconds: number; readonly used: number }
  | { readonly op: "settleGen"; readonly gid: 1 | 2; readonly elapsed: number }
  | { readonly op: "setOwner"; readonly owner: 1 | 2 | null }

const PACK_AMOUNTS = COMPUTE_PACKS.map((p) => p.amountMicroUsd)
const INSTANCES = Object.keys(INSTANCE_SPECS)

const modelStep = (st: ModelState, op: FuzzOp): { readonly tag: string; readonly value: number; readonly extra?: number } => {
  switch (op.op) {
    case "recordCheckout": {
      const amount = PACK_AMOUNTS[op.packIdx]!
      const key = `cs_${op.sid}`
      if (!st.checkouts.has(key)) {
        st.checkouts.set(key, { personId: op.pid, amount, status: "pending" })
      }
      return { tag: "ok", value: 0 }
    }
    case "expireCheckout": {
      const cs = st.checkouts.get(`cs_${op.sid}`)
      if (cs !== undefined && cs.status === "pending") cs.status = "expired"
      return { tag: "ok", value: 0 }
    }
    case "credit": {
      const acct = st.accounts[op.pid]
      if (!Number.isSafeInteger(op.amount) || op.amount <= 0) {
        return { tag: "credit", value: 0, extra: acct.balance }
      }
      const key = `k_${op.keyId}`
      if (st.usedKeys.has(key)) {
        return { tag: "credit", value: 0, extra: acct.balance }
      }
      if (op.sid !== null) {
        const cs = st.checkouts.get(`cs_${op.sid}`)
        if (cs === undefined || cs.status !== "pending" || cs.personId !== op.pid || cs.amount !== op.amount) {
          return { tag: "credit", value: 0, extra: acct.balance }
        }
        cs.status = "completed"
      }
      acct.balance += op.amount
      acct.ledgerSum += op.amount
      if (op.kind === "topup") acct.purchased += op.amount
      else if (op.kind === "admin_grant") acct.grants += op.amount
      else acct.manualRefunds += op.amount
      st.usedKeys.add(key)
      return { tag: "credit", value: 1, extra: acct.balance }
    }
    case "holdLease": {
      if (op.seconds !== 900 && op.seconds !== 3600) return { tag: "lease", value: 400 }
      const lk = `${op.pid}:${op.lid}`
      const cur = st.leases.get(lk)
      if (cur !== undefined) {
        if (cur.kind === "closed") return { tag: "lease", value: 409 }
        const reserved = cur.kind === "heldPaid" ? cur.reserved : cur.quoted
        return { tag: "lease", value: quoteMatchesDuration(op.seconds, reserved) ? 200 : 409 }
      }
      const maximum = cloudForkChargeMicroUsd(op.seconds)
      if (st.ownerId === op.pid) {
        st.leases.set(lk, { kind: "heldSponsored", quoted: maximum })
        return { tag: "lease", value: 200 }
      }
      const acct = st.accounts[op.pid]
      if (acct.balance < Math.max(maximum, MIN_ADMIT_MICRO_USD)) return { tag: "lease", value: 402 }
      acct.balance -= maximum
      acct.spent += maximum
      acct.ledgerSum -= maximum
      st.leases.set(lk, { kind: "heldPaid", reserved: maximum })
      return { tag: "lease", value: 200 }
    }
    case "settleLease": {
      if ((op.seconds !== 900 && op.seconds !== 3600) || !Number.isInteger(op.used) || op.used < 0 || op.used > op.seconds) {
        return { tag: "lease", value: 400 }
      }
      const lk = `${op.pid}:${op.lid}`
      const cur = st.leases.get(lk)
      if (cur === undefined) {
        st.leases.set(lk, { kind: "closed" })
        return { tag: "lease", value: 200 }
      }
      if (cur.kind === "closed") return { tag: "lease", value: 200 }
      if (cur.kind === "heldSponsored") {
        if (!quoteMatchesDuration(op.seconds, cur.quoted)) return { tag: "lease", value: 409 }
        const cost = Math.ceil((cur.quoted * op.used) / op.seconds)
        st.accounts[op.pid].sponsoredUsage += cost
        st.leases.set(lk, { kind: "closed" })
        return { tag: "lease", value: 200 }
      }
      if (!quoteMatchesDuration(op.seconds, cur.reserved)) return { tag: "lease", value: 409 }
      const refund = cur.reserved - Math.ceil((cur.reserved * op.used) / op.seconds)
      const acct = st.accounts[op.pid]
      acct.balance += refund
      acct.spent -= refund
      acct.ledgerSum += refund
      st.leases.set(lk, { kind: "closed" })
      return { tag: "lease", value: 200 }
    }
    case "settleGen": {
      const g = st.gens.get(op.gid)
      if (g === undefined) return { tag: "gen", value: 0, extra: 0 }
      const owner = st.ownerId === g.personId
      if (!owner && !g.paidMode) return { tag: "gen", value: 0, extra: 0 }
      const acct = st.accounts[g.personId]
      const target = Math.max(g.billedSeconds, op.elapsed)
      const delta = target - g.billedSeconds
      if (delta <= 0) {
        return { tag: "gen", value: 0, extra: acct.balance * 2 + (!owner && acct.balance <= 0 ? 1 : 0) }
      }
      const rawCost = chargeMicroUsd(g.instance, delta, 2)
      const deducted = owner ? 0 : Math.min(acct.balance, rawCost)
      if (owner) {
        acct.sponsoredUsage += rawCost
      } else if (deducted > 0) {
        acct.balance -= deducted
        acct.spent += deducted
        acct.ledgerSum -= deducted
      }
      g.billedSeconds = target
      g.billedMicroUsd += deducted
      return { tag: "gen", value: deducted, extra: acct.balance * 2 + (!owner && acct.balance <= 0 ? 1 : 0) }
    }
    case "setOwner": {
      st.ownerId = op.owner
      return { tag: "ok", value: 0 }
    }
  }
}

const assertModelInvariants = (st: ModelState) => {
  for (const pid of [1, 2] as const) {
    const a = st.accounts[pid]
    expect(a.balance).toBeGreaterThanOrEqual(0)
    expect(a.purchased).toBeGreaterThanOrEqual(0)
    expect(a.spent).toBeGreaterThanOrEqual(0)
    expect(a.sponsoredUsage).toBeGreaterThanOrEqual(0)
    expect(a.balance).toBe(a.ledgerSum)
    expect(a.balance + a.spent).toBe(a.purchased + a.grants + a.manualRefunds)
    expect(openPaidHolds(st, pid)).toBeLessThanOrEqual(a.spent)
    expect(a.spent).toBeLessThanOrEqual(a.purchased + a.grants + a.manualRefunds)
    expect(a.balance).toBeLessThanOrEqual(a.purchased + a.grants + a.manualRefunds)
  }
}

const FuzzOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("recordCheckout"),
    sid: intBetween(1, 4),
    pid: Schema.Literals([1, 2]),
    packIdx: intBetween(0, 2),
  }),
  Schema.Struct({
    op: Schema.Literal("expireCheckout"),
    sid: intBetween(1, 4),
  }),
  Schema.Struct({
    op: Schema.Literal("credit"),
    pid: Schema.Literals([1, 2]),
    kind: Schema.Literals(["topup", "admin_grant", "refund"]),
    amount: Schema.Literals([-50_000, 0, 50_000, 100_000, 500_000, 10_000_000, 25_000_000, 50_000_000]),
    keyId: intBetween(1, 8),
    sid: Schema.NullOr(intBetween(1, 4)),
  }),
  Schema.Struct({
    op: Schema.Literal("holdLease"),
    pid: Schema.Literals([1, 2]),
    lid: intBetween(1, 5),
    seconds: Schema.Literals([0, 900, 1800, 3600]),
  }),
  Schema.Struct({
    op: Schema.Literal("settleLease"),
    pid: Schema.Literals([1, 2]),
    lid: intBetween(1, 5),
    seconds: Schema.Literals([900, 1800, 3600]),
    used: Schema.Literals([-1, 0, 1, 60, 450, 900, 901, 1800, 3600, 3601]),
  }),
  Schema.Struct({
    op: Schema.Literal("settleGen"),
    gid: Schema.Literals([1, 2]),
    elapsed: intBetween(0, 600),
  }),
  Schema.Struct({
    op: Schema.Literal("setOwner"),
    owner: Schema.NullOr(Schema.Literals([1, 2])),
  }),
])

const seedPerson = (sql: SqlClient.SqlClient, githubId: number, login: string) => {
  const id = crypto.randomUUID()
  return sql<{ readonly id: string }>`
    INSERT INTO people (id, github_id, github_login)
    VALUES (${id}::uuid, ${githubId}, ${login})
    RETURNING id::text AS id`.pipe(Effect.map((rows) => rows[0]!.id))
}

const deterministicUuid = (traceIdx: number, id: number): string => {
  const hi = (traceIdx + 1).toString(16).padStart(8, "0")
  const lo = id.toString(16).padStart(12, "0")
  return `${hi}-0000-4000-8000-${lo}`
}

const packForAmount = (amount: number): ComputePackId =>
  amount === 50_000_000 ? "pack_50" : amount === 25_000_000 ? "pack_25" : "pack_10"

// ============================================================================
// Suite 1: Pure Pricing, Proration & StripeCrypto Property Fuzzer (2,000 runs)
// ============================================================================

describe("apps/mvp billing heavy stateful & property fuzzing", () => {
  it("fuzzes micro-USD pricing, proration bounds, and StripeCrypto HMAC parsing (2,000 cases)", async () => {
    const PricingCase = Schema.Struct({
      s1: intBetween(0, 86_400),
      s2: intBetween(0, 86_400),
      instIdx: intBetween(0, INSTANCES.length),
      leaseDuration: Schema.Literals([900, 3600]),
      used1: intBetween(0, 3600),
      used2: intBetween(0, 3600),
      quoteVariant: intBetween(0, 2),
      hexSalt: intBetween(0, 0xFFFFFF),
      ts: intBetween(1_700_000_000, 1_900_000_000),
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(PricingCase),
        (c) =>
          Effect.sync(() => {
            const inst = INSTANCES[c.instIdx] ?? "custom-unknown-xl"
            const lo = Math.min(c.s1, c.s2)
            const hi = Math.max(c.s1, c.s2)

            // Cloud fork charge exactness and monotonicity
            const fLo = cloudForkChargeMicroUsd(lo)
            const fHi = cloudForkChargeMicroUsd(hi)
            expect(fLo).toBe(100 * lo)
            expect(fHi).toBe(100 * hi)
            expect(fLo).toBeLessThanOrEqual(fHi)
            expect(cloudForkChargeMicroUsd(-hi)).toBe(0)
            expect(cloudForkChargeMicroUsd(Number.NaN)).toBe(0)
            expect(cloudForkChargeMicroUsd(Number.POSITIVE_INFINITY)).toBe(0)

            // Instance metering monotonicity, positivity, and unknown fallback === standard-4
            const cLo = chargeMicroUsd(inst, lo, 2)
            const cHi = chargeMicroUsd(inst, hi, 2)
            expect(Number.isSafeInteger(cLo)).toBe(true)
            expect(Number.isSafeInteger(cHi)).toBe(true)
            expect(cLo).toBeLessThanOrEqual(cHi)
            if (hi > 0) expect(cHi).toBeGreaterThan(0)
            if (inst === "custom-unknown-xl") {
              expect(cHi).toBe(chargeMicroUsd("standard-4", hi, 2))
            }

            // Lease proration & refund bounds across current and legacy quotes
            const quotes = c.leaseDuration === 900 ? [90_000, 37_008, 75_000] : [360_000, 148_032, 300_000]
            const reserved = quotes[c.quoteVariant]!
            const uLo = Math.min(c.used1, c.used2, c.leaseDuration)
            const uHi = Math.min(Math.max(c.used1, c.used2), c.leaseDuration)
            const chargeLo = Math.ceil((reserved * uLo) / c.leaseDuration)
            const chargeHi = Math.ceil((reserved * uHi) / c.leaseDuration)
            const refundLo = reserved - chargeLo
            const refundHi = reserved - chargeHi

            expect(chargeLo).toBeGreaterThanOrEqual(0)
            expect(chargeHi).toBeLessThanOrEqual(reserved)
            expect(chargeLo).toBeLessThanOrEqual(chargeHi)
            expect(refundLo).toBeGreaterThanOrEqual(refundHi)
            expect(refundHi).toBeGreaterThanOrEqual(0)
            expect(refundLo).toBeLessThanOrEqual(reserved)
            expect(chargeLo + refundLo).toBe(reserved)
            expect(chargeHi + refundHi).toBe(reserved)
            expect(Math.ceil((reserved * 0) / c.leaseDuration)).toBe(0)
            expect(Math.ceil((reserved * c.leaseDuration) / c.leaseDuration)).toBe(reserved)

            // StripeCrypto signature parser and constant-time comparison
            const sigHex = c.hexSalt.toString(16).padStart(64, "a")
            const upperHex = sigHex.toUpperCase()
            const parsed = parseStripeSignature(`t=${c.ts},v1=${upperHex},v0=noise,bad`)
            expect(parsed).toEqual({ timestamp: c.ts, signatures: [sigHex] })
            expect(timingSafeEqualHex(sigHex, sigHex)).toBe(true)
            const flipped = (sigHex[0] === "0" ? "1" : "0") + sigHex.slice(1)
            expect(timingSafeEqualHex(sigHex, flipped)).toBe(false)
            expect(timingSafeEqualHex(sigHex, sigHex.slice(1))).toBe(false)
            return true
          }),
        { seed: DEFAULT_SEED, executions: PURE_EXECUTIONS },
      ),
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)

  // ==========================================================================
  // Suite 2: StripeProvider.verifyWebhook Adversarial Fuzzer (500 cases)
  // ==========================================================================

  it("fuzzes StripeProvider.verifyWebhook against forged, replayed, and tampered webhooks (500 cases)", async () => {
    const secret = "whsec_fuzz_billing_secret_0175"
    const dummyHttp = HttpClient.make((req) => Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}"))))
    const providerLayer = StripeProvider.make(
      {
        secretKey: Redacted.make("sk_test_fuzz"),
        webhookSecret: Option.some(Redacted.make(secret)),
        apiUrl: "https://api.stripe.test",
      },
      dummyHttp,
    )

    const WebhookCase = Schema.Struct({
      eventType: Schema.Literals([
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
        "customer.created",
        "invoice.paid",
      ]),
      paymentStatus: Schema.Literals(["paid", "unpaid", "no_payment_required"]),
      mode: Schema.Literals(["payment", "subscription"]),
      currency: Schema.Literals(["usd", "eur", "gbp"]),
      packId: Schema.Literals(["pack_10", "pack_25", "pack_50", "pack_bogus"]),
      tamperAmount: Schema.Boolean,
      tamperSig: Schema.Boolean,
      skewSec: Schema.Literals([-600, -301, -120, 0, 120, 301, 600]),
      hasPersonId: Schema.Boolean,
      seq: intBetween(1, 100_000),
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(WebhookCase),
        (c) =>
          Effect.gen(function* () {
            const provider = yield* BillingProvider
            const pack = COMPUTE_PACKS.find((p) => p.id === c.packId)
            const expectedCents = pack?.amountCents ?? 1000
            const amountTotal = c.tamperAmount ? expectedCents - 1 : expectedCents
            const body = JSON.stringify({
              id: `evt_fuzz_${c.seq}`,
              type: c.eventType,
              data: {
                object: {
                  id: `cs_fuzz_${c.seq}`,
                  payment_status: c.paymentStatus,
                  mode: c.mode,
                  currency: c.currency,
                  amount_total: amountTotal,
                  customer: `cus_${c.seq}`,
                  metadata: {
                    ...(c.hasPersonId ? { person_id: "11111111-1111-4111-8111-111111111111" } : {}),
                    pack_id: c.packId,
                  },
                },
              },
            })
            const nowSec = Math.floor(Date.now() / 1000)
            const ts = nowSec + c.skewSec
            const realHmac = yield* Effect.promise(() => computeStripeHmacHex(secret, ts, body))
            const sig = c.tamperSig ? `t=${ts},v1=${"0".repeat(64)}` : `t=${ts},v1=${realHmac}`
            const res = yield* Effect.result(provider.verifyWebhook(body, sig))

            const expired = Math.abs(c.skewSec) > STRIPE_TOLERANCE_SECONDS
            const isCheckoutEvent =
              c.eventType === "checkout.session.completed" ||
              c.eventType === "checkout.session.async_payment_succeeded"
            const validCheckoutPayload =
              pack !== undefined &&
              c.hasPersonId &&
              c.currency === "usd" &&
              c.mode === "payment" &&
              !c.tamperAmount

            if (expired) {
              expect(res._tag).toBe("Failure")
              if (res._tag === "Failure") expect(res.failure.code).toBe("expired_timestamp")
            } else if (c.tamperSig) {
              expect(res._tag).toBe("Failure")
              if (res._tag === "Failure") expect(res.failure.code).toBe("invalid_signature")
            } else if (!isCheckoutEvent || c.paymentStatus !== "paid") {
              expect(res._tag).toBe("Success")
              if (res._tag === "Success") expect(res.success.kind).toBe("ignored")
            } else if (!validCheckoutPayload) {
              expect(res._tag).toBe("Failure")
              if (res._tag === "Failure") expect(res.failure.code).toBe("invalid_payload")
            } else {
              expect(res._tag).toBe("Success")
              if (res._tag === "Success") {
                expect(res.success.kind).toBe("checkout.completed")
                if (res.success.kind === "checkout.completed") {
                  expect(res.success.amountMicroUsd).toBe(pack.amountMicroUsd)
                  expect(res.success.packId).toBe(pack.id)
                }
              }
            }
            return true
          }).pipe(Effect.provide(providerLayer)),
        { seed: DEFAULT_SEED + 1, executions: WEBHOOK_EXECUTIONS },
      ),
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)

  // ==========================================================================
  // Suite 3: Pure Reference Model Heavy Stateful Fuzzer (2,000 traces ~40k ops)
  // ==========================================================================

  it("fuzzes 2,000 randomized multi-account billing traces for conservation & monotonicity", async () => {
    const TraceSchema = Schema.Struct({
      ops: Schema.Array(FuzzOpSchema).check(Schema.isMinLength(5), Schema.isMaxLength(30)),
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(TraceSchema),
        (trace) =>
          Effect.gen(function* () {
            const st = makeInitialModel()
            st.gens.set(1, { personId: 1, instance: "standard-1", paidMode: true, billedSeconds: 0, billedMicroUsd: 0 })
            st.gens.set(2, { personId: 2, instance: "standard-2", paidMode: true, billedSeconds: 0, billedMicroUsd: 0 })

            for (const op of trace.ops) {
              const prevSettled1 = settledSpend(st, 1)
              const prevSettled2 = settledSpend(st, 2)
              const prevPurchased1 = st.accounts[1].purchased
              const prevPurchased2 = st.accounts[2].purchased
              const prevSponsored1 = st.accounts[1].sponsoredUsage
              const prevSponsored2 = st.accounts[2].sponsoredUsage
              const prevGen1Sec = st.gens.get(1)!.billedSeconds
              const prevGen2Sec = st.gens.get(2)!.billedSeconds

              const out = modelStep(st, op)
              if (op.op === "credit") {
                yield* Fuzz.observe(out.value === 1 ? `credit_applied_${op.kind}` : "credit_noop")
              } else if (op.op === "holdLease") {
                yield* Fuzz.observe(`hold_${out.value}`)
              } else if (op.op === "settleLease") {
                yield* Fuzz.observe(`settle_${out.value}`)
              } else if (op.op === "settleGen") {
                yield* Fuzz.observe(out.value > 0 ? "gen_charged" : "gen_zero")
              }
              assertModelInvariants(st)

              // Monotonicity invariants
              expect(settledSpend(st, 1)).toBeGreaterThanOrEqual(prevSettled1)
              expect(settledSpend(st, 2)).toBeGreaterThanOrEqual(prevSettled2)
              expect(st.accounts[1].purchased).toBeGreaterThanOrEqual(prevPurchased1)
              expect(st.accounts[2].purchased).toBeGreaterThanOrEqual(prevPurchased2)
              expect(st.accounts[1].sponsoredUsage).toBeGreaterThanOrEqual(prevSponsored1)
              expect(st.accounts[2].sponsoredUsage).toBeGreaterThanOrEqual(prevSponsored2)
              expect(st.gens.get(1)!.billedSeconds).toBeGreaterThanOrEqual(prevGen1Sec)
              expect(st.gens.get(2)!.billedSeconds).toBeGreaterThanOrEqual(prevGen2Sec)
            }
            return true
          }),
        { seed: DEFAULT_SEED + 2, executions: PURE_EXECUTIONS },
      ),
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)

  // ==========================================================================
  // Suite 4: Real-Postgres Stateful Differential Fuzzer (200 traces ~2,500 SQL ops)
  // ==========================================================================

  it("fuzzes real Postgres BillingStore + ComputeAccess in lockstep with the Lean model", async () => {
    const TraceSchema = Schema.Struct({
      ops: Schema.Array(FuzzOpSchema).check(Schema.isMinLength(6), Schema.isMaxLength(16)),
    })

    const dbLayer = TestDatabase.layer("billing-fuzz-diff")
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          let traceCounter = 0

          const report = yield* Fuzz.run(
            Arbitrary.schema(TraceSchema),
            (trace) =>
              Effect.gen(function* () {
                const tid = ++traceCounter
                const gh1 = 500_000 + tid * 2
                const gh2 = 500_000 + tid * 2 + 1
                const p1 = yield* seedPerson(sql, gh1, `fuzz-a-${tid}`)
                const p2 = yield* seedPerson(sql, gh2, `fuzz-b-${tid}`)
                const people = { 1: p1, 2: p2 } as const
                const ghIds = { 1: String(gh1), 2: String(gh2) } as const
                const actor1: Actor = { subject: { kind: "person", id: p1 }, role: null, login: `fuzz-a-${tid}` }
                const actor2: Actor = { subject: { kind: "person", id: p2 }, role: null, login: `fuzz-b-${tid}` }

                const b1 = `fuzz-${tid}-g1`
                const b2 = `fuzz-${tid}-g2`
                yield* sql`
                  INSERT INTO sandbox_generations
                    (branch_id, generation, kind, started_at, seen_at, ended_at, person_id, instance, billing_mode)
                  VALUES
                    (${b1}, 1, 'branch', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     TIMESTAMPTZ '2026-01-01 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     ${p1}::uuid, 'standard-1', 'paid'),
                    (${b2}, 1, 'branch', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     TIMESTAMPTZ '2026-01-01 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     ${p2}::uuid, 'standard-2', 'paid')`

                const model = makeInitialModel()
                model.gens.set(1, { personId: 1, instance: "standard-1", paidMode: true, billedSeconds: 0, billedMicroUsd: 0 })
                model.gens.set(2, { personId: 2, instance: "standard-2", paidMode: true, billedSeconds: 0, billedMicroUsd: 0 })

                let ownerGithubId = ""
                const withOwner = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                  eff.pipe(
                    Effect.provideService(
                      ConfigProvider.ConfigProvider,
                      ConfigProvider.fromUnknown({ COMPUTE_SALES_ENABLED: "true", COMPUTE_BUYER_GITHUB_IDS: [gh1,gh2].join(","), ...(ownerGithubId === "" ? {} : { COMPUTE_OWNER_GITHUB_ID: ownerGithubId }) }),
                    ),
                  )

                for (const op of trace.ops) {
                  const prevSettled1 = settledSpend(model, 1)
                  const prevSettled2 = settledSpend(model, 2)
                  const expected = modelStep(model, op)
                  assertModelInvariants(model)
                  expect(settledSpend(model, 1)).toBeGreaterThanOrEqual(prevSettled1)
                  expect(settledSpend(model, 2)).toBeGreaterThanOrEqual(prevSettled2)

                  switch (op.op) {
                    case "recordCheckout": {
                      const amount = PACK_AMOUNTS[op.packIdx]!
                      yield* BillingStore.recordCheckoutPending({
                        sessionId: `cs_${tid}_${op.sid}`,
                        personId: people[op.pid],
                        packId: packForAmount(amount),
                        amountMicroUsd: amount,
                      })
                      break
                    }
                    case "expireCheckout": {
                      yield* sql`
                        UPDATE compute_checkout_sessions
                        SET status = 'expired'
                        WHERE id = ${`cs_${tid}_${op.sid}`} AND status = 'pending'`
                      break
                    }
                    case "credit": {
                      const actual = yield* BillingStore.credit({
                        personId: people[op.pid],
                        kind: op.kind,
                        amountMicroUsd: op.amount,
                        idempotencyKey: `fuzz:${tid}:k_${op.keyId}`,
                        description: `Fuzz ${op.kind}`,
                        ...(op.sid === null ? {} : { checkoutSessionId: `cs_${tid}_${op.sid}` }),
                      })
                      expect(actual.applied ? 1 : 0).toBe(expected.value)
                      expect(actual.balanceMicroUsd).toBe(expected.extra)
                      break
                    }
                    case "holdLease": {
                      const status = yield* withOwner(
                        BillingStore.cloudLease(people[op.pid], deterministicUuid(tid, op.lid), op.seconds, null),
                      )
                      expect(status).toBe(expected.value)
                      break
                    }
                    case "settleLease": {
                      const status = yield* withOwner(
                        BillingStore.cloudLease(people[op.pid], deterministicUuid(tid, op.lid), op.seconds, op.used),
                      )
                      expect(status).toBe(expected.value)
                      break
                    }
                    case "settleGen": {
                      const branchId = op.gid === 1 ? b1 : b2
                      yield* sql`
                        UPDATE sandbox_generations
                        SET ended_at = TIMESTAMPTZ '2026-01-01 00:00:00Z' + make_interval(secs => ${op.elapsed})
                        WHERE branch_id = ${branchId} AND generation = 1`
                      const actual = yield* withOwner(BillingStore.settleGeneration(branchId, 1, 2))
                      expect(actual.chargedMicroUsd).toBe(expected.value)
                      expect(actual.balanceMicroUsd * 2 + (actual.exhausted ? 1 : 0)).toBe(expected.extra)
                      break
                    }
                    case "setOwner": {
                      ownerGithubId = op.owner === null ? "" : ghIds[op.owner]
                      break
                    }
                  }
                }

                // End-of-trace full Postgres account, ledger-sum, and ComputeAccess cross-check
                for (const pid of [1, 2] as const) {
                  const uuid = people[pid]
                  const actor = pid === 1 ? actor1 : actor2
                  const acct = yield* withOwner(
                    BillingStore.accountState({
                      personId: uuid,
                      isDeploymentMember: false,
                      stripeConfigured: true,
                      multiplier: 2,
                      defaultInstance: "standard-1",
                    }),
                  )
                  const access = yield* withOwner(ComputeAccess.check(actor))
                  const [ledgerRow] = yield* sql<{ readonly total: string }>`
                    SELECT coalesce(sum(amount_micro_usd), 0)::text AS total
                    FROM compute_ledger WHERE person_id = ${uuid}::uuid`

                  expect(acct.balanceMicroUsd).toBe(model.accounts[pid].balance)
                  expect(acct.lifetimePurchasedMicroUsd).toBe(model.accounts[pid].purchased)
                  expect(acct.lifetimeSpentMicroUsd).toBe(model.accounts[pid].spent)
                  expect(acct.sponsoredUsageMicroUsd).toBe(model.accounts[pid].sponsoredUsage)
                  expect(Number(ledgerRow!.total)).toBe(acct.balanceMicroUsd)
                  expect(acct.computeAccess).toBe(modelComputeAccess(model, pid, false))
                  expect(access.mode).toBe(modelComputeAccess(model, pid, false))
                }
                return true
              }),
            { seed: DEFAULT_SEED + 3, executions: PG_EXECUTIONS },
          )

          expect(Fuzz.formatReport(report)).toBeUndefined()
        }),
      ).pipe(Effect.provide(dbLayer)),
    )
  }, 120_000)

  // ==========================================================================
  // Suite 5: Real-Postgres Concurrent Race & Contention Fuzzer (80 batches)
  // ==========================================================================

  it("fuzzes concurrent Postgres billing races with zero double-spend, double-credit, or overdraft", async () => {
    const RaceCase = Schema.Struct({
      packIdx: intBetween(0, 2),
      initialGrant: Schema.Literals([90_000, 180_000, 270_000, 360_000, 450_000]),
      leaseDuration: Schema.Literals([900, 3600]),
      usedA: intBetween(0, 900),
      usedB: intBetween(0, 900),
      sameEventId: Schema.Boolean,
      genElapsed: intBetween(10, 300),
    })

    const dbLayer = TestDatabase.layer("billing-fuzz-races")
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          let raceIdx = 0

          const report = yield* Fuzz.run(
            Arbitrary.schema(RaceCase),
            (c) =>
              Effect.gen(function* () {
                const rid = ++raceIdx
                const pack = COMPUTE_PACKS[c.packIdx]!
                const pid = yield* seedPerson(sql, 800_000 + rid, `race-${rid}`)

                // Race A: 4 concurrent webhook top-ups for the SAME checkout session
                const sid = `cs_race_${rid}`
                yield* BillingStore.recordCheckoutPending({
                  sessionId: sid,
                  personId: pid,
                  packId: pack.id,
                  amountMicroUsd: pack.amountMicroUsd,
                })
                const topupResults = yield* Effect.all(
                  [0, 1, 2, 3].map((i) =>
                    BillingStore.credit({
                      personId: pid,
                      kind: "topup",
                      amountMicroUsd: pack.amountMicroUsd,
                      idempotencyKey: c.sameEventId ? `stripe:race:${rid}` : `stripe:race:${rid}:${i}`,
                      description: "Concurrent webhook race",
                      checkoutSessionId: sid,
                    }),
                  ),
                  { concurrency: "unbounded" },
                )
                const appliedCount = topupResults.filter((r) => r.applied).length
                expect(appliedCount).toBe(1)
                expect(yield* BillingStore.balanceOf(pid)).toBe(pack.amountMicroUsd)

                // Race B: Tight-balance contention across 4 distinct leases on a fresh person
                const tightPid = yield* seedPerson(sql, 850_000 + rid, `tight-${rid}`)
                yield* BillingStore.credit({
                  personId: tightPid,
                  kind: "admin_grant",
                  amountMicroUsd: c.initialGrant,
                  idempotencyKey: `grant:tight:${rid}`,
                  description: "Tight balance seed",
                })
                const holdCost = cloudForkChargeMicroUsd(c.leaseDuration)
                const maxPossibleHolds = Math.floor(c.initialGrant / holdCost)
                const holdStatuses = yield* Effect.all(
                  [1, 2, 3, 4].map((i) =>
                    BillingStore.cloudLease(tightPid, deterministicUuid(rid + 10_000, i), c.leaseDuration, null),
                  ),
                  { concurrency: "unbounded" },
                )
                const succeeded = holdStatuses.filter((s) => s === 200).length
                const rejected = holdStatuses.filter((s) => s === 402).length
                expect(succeeded + rejected).toBe(4)
                expect(succeeded).toBe(Math.min(4, maxPossibleHolds))
                const tightBal = yield* BillingStore.balanceOf(tightPid)
                expect(tightBal).toBe(c.initialGrant - succeeded * holdCost)
                expect(tightBal).toBeGreaterThanOrEqual(0)

                // Race C: Concurrent hold + hold + settle + settle on the SAME lease + concurrent gen tick
                const sameLease = deterministicUuid(rid + 20_000, 1)
                const branchId = `race-gen-${rid}`
                yield* sql`
                  INSERT INTO sandbox_generations
                    (branch_id, generation, kind, started_at, seen_at, ended_at, person_id, instance, billing_mode)
                  VALUES
                    (${branchId}, 1, 'branch', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     TIMESTAMPTZ '2026-01-01 00:00:00Z',
                     TIMESTAMPTZ '2026-01-01 00:00:00Z' + make_interval(secs => ${c.genElapsed}),
                     ${pid}::uuid, 'standard-1', 'paid')`

                const raceOutcomes = yield* Effect.all(
                  [
                    BillingStore.cloudLease(pid, sameLease, 900, null),
                    BillingStore.cloudLease(pid, sameLease, 900, null),
                    BillingStore.cloudLease(pid, sameLease, 900, c.usedA),
                    BillingStore.cloudLease(pid, sameLease, 900, c.usedB),
                    BillingStore.settleGeneration(branchId, 1, 2),
                    BillingStore.settleGeneration(branchId, 1, 2),
                  ],
                  { concurrency: "unbounded" },
                )
                // Every lease outcome is 200 or 409 (if settle beat hold)
                for (const code of raceOutcomes.slice(0, 4)) {
                  expect([200, 409]).toContain(code)
                }
                // After all settles completed, the lease MUST be terminally fenced (409 on any new hold)
                expect(yield* BillingStore.cloudLease(pid, sameLease, 900, null)).toBe(409)
                // Generation settled exactly once across the two concurrent ticks
                const genCharges = (raceOutcomes[4] as BillingStore.ChargeOutcome).chargedMicroUsd +
                  (raceOutcomes[5] as BillingStore.ChargeOutcome).chargedMicroUsd
                expect(genCharges).toBe(chargeMicroUsd("standard-1", c.genElapsed, 2))

                // Final Postgres accounting conservation for both accounts
                for (const accountId of [pid, tightPid]) {
                  const [check] = yield* sql<{
                    readonly bal: string
                    readonly purchased: string
                    readonly spent: string
                    readonly ledgerSum: string
                    readonly grants: string
                  }>`
                    SELECT
                      a.balance_micro_usd::text AS bal,
                      a.lifetime_purchased_micro_usd::text AS purchased,
                      a.lifetime_spent_micro_usd::text AS spent,
                      coalesce((SELECT sum(amount_micro_usd) FROM compute_ledger WHERE person_id = a.person_id), 0)::text AS "ledgerSum",
                      coalesce((SELECT sum(amount_micro_usd) FROM compute_ledger WHERE person_id = a.person_id AND kind = 'admin_grant'), 0)::text AS grants
                    FROM compute_accounts a
                    WHERE a.person_id = ${accountId}::uuid`
                  const bal = Number(check!.bal)
                  const purchased = Number(check!.purchased)
                  const spent = Number(check!.spent)
                  const ledgerSum = Number(check!.ledgerSum)
                  const grants = Number(check!.grants)
                  expect(bal).toBeGreaterThanOrEqual(0)
                  expect(spent).toBeGreaterThanOrEqual(0)
                  expect(bal).toBe(ledgerSum)
                  expect(bal + spent).toBe(purchased + grants)
                  expect(spent).toBeLessThanOrEqual(purchased + grants)
                }
                return true
              }),
            { seed: DEFAULT_SEED + 4, executions: RACE_EXECUTIONS },
          )

          expect(Fuzz.formatReport(report)).toBeUndefined()
        }),
      ).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({
          COMPUTE_SALES_ENABLED: "true",
          COMPUTE_BUYER_GITHUB_IDS: Array.from({ length: RACE_EXECUTIONS + 1 }, (_, i) => [800_000 + i, 850_000 + i]).flat().join(","),
        })),
        Effect.provide(dbLayer),
      ),
    )
  }, 120_000)
})
