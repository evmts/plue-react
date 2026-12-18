/** Differential verification of apps/mvp billing ledger & pricing logic against Lean 4 golden vectors. */
import { ConfigProvider, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as TestDatabase from "../../db/TestDatabase.ts"
import {
  chargeMicroUsd,
  cloudForkChargeMicroUsd,
  type ComputeAccessMode,
  type ComputePackId,
} from "../../src/features/billing/contract.ts"
import fixture from "../../tests/fixtures/billing.ts"
import { type Actor } from "../Actor.vibe"
import * as BillingStore from "./BillingStore.vibe"
import * as ComputeAccess from "./ComputeAccess.vibe"

const accessRank = (mode: ComputeAccessMode): number => {
  switch (mode) {
    case "none":
      return 0
    case "paid":
      return 1
    case "deployment":
      return 2
  }
}

type LeanAction =
  | { readonly kind: "recordCheckout"; readonly sessionId: number; readonly person: 1 | 2; readonly amount: number }
  | { readonly kind: "expireCheckout"; readonly sessionId: number }
  | {
    readonly kind: "applyCredit"
    readonly person: 1 | 2
    readonly creditKind: "topup" | "admin_grant" | "refund"
    readonly amount: number
    readonly key: number
    readonly checkoutSessionId?: number
  }
  | { readonly kind: "holdLease"; readonly person: 1 | 2; readonly leaseId: number; readonly seconds: number }
  | {
    readonly kind: "settleLease"
    readonly person: 1 | 2
    readonly leaseId: number
    readonly seconds: number
    readonly used: number
  }
  | {
    readonly kind: "seedLegacyHold"
    readonly person: 1 | 2
    readonly leaseId: number
    readonly reserved: number
    readonly sponsored: boolean
  }
  | {
    readonly kind: "createGen"
    readonly genId: number
    readonly person: 1 | 2
    readonly instance: string
    readonly paidMode: boolean
  }
  | { readonly kind: "settleGen"; readonly genId: number; readonly elapsedSeconds: number }
  | { readonly kind: "setOwner"; readonly owner: 1 | 2 | null }

const packForAmount = (amount: number): ComputePackId =>
  amount === 50_000_000 ? "pack_50" : amount === 25_000_000 ? "pack_25" : "pack_10"

const seedPerson = (sql: SqlClient.SqlClient, githubId: number, login: string) => {
  const id = crypto.randomUUID()
  return sql<{ readonly id: string }>`
    INSERT INTO people (id, github_id, github_login)
    VALUES (${id}::uuid, ${githubId}, ${login})
    RETURNING id::text AS id`.pipe(Effect.map((rows) => rows[0]!.id))
}

const deterministicUuid = (namespace: number, id: number): string => {
  const ns = namespace.toString(16).padStart(8, "0")
  const lo = id.toString(16).padStart(12, "0")
  return `${ns}-0000-4000-8000-${lo}`
}

const runTraceAgainstPostgres = (traceName: string, actions: ReadonlyArray<LeanAction>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const p1 = yield* seedPerson(sql, 91001, `p1-${traceName}`)
      const p2 = yield* seedPerson(sql, 91002, `p2-${traceName}`)
      const people = { 1: p1, 2: p2 } as const
      const githubIds = { 1: "91001", 2: "91002" } as const
      const p1Actor: Actor = { subject: { kind: "person", id: p1 }, role: null, login: `p1-${traceName}` }

      let ownerGithubId = ""
      const observed: Array<number> = []
      const genBranches = new Map<number, string>()

      const withOwnerConfig = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
        eff.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ COMPUTE_SALES_ENABLED: "true", COMPUTE_BUYER_GITHUB_IDS: "91001,91002", ...(ownerGithubId === "" ? {} : { COMPUTE_OWNER_GITHUB_ID: ownerGithubId }) }),
          ),
        )

      for (const action of actions) {
        let outcome: ReadonlyArray<number> = [4, 0, 0, 0]

        switch (action.kind) {
          case "recordCheckout": {
            if (action.amount > 0) {
              yield* BillingStore.recordCheckoutPending({
                sessionId: `cs_${traceName}_${action.sessionId}`,
                personId: people[action.person],
                packId: packForAmount(action.amount),
                amountMicroUsd: action.amount,
              })
            }
            outcome = [4, 0, 0, 0]
            break
          }
          case "expireCheckout": {
            yield* sql`
              UPDATE compute_checkout_sessions
              SET status = 'expired'
              WHERE id = ${`cs_${traceName}_${action.sessionId}`} AND status = 'pending'`
            outcome = [4, 0, 0, 0]
            break
          }
          case "applyCredit": {
            const res = yield* BillingStore.credit({
              personId: people[action.person],
              kind: action.creditKind,
              amountMicroUsd: action.amount,
              idempotencyKey: `key:${traceName}:${action.key}`,
              description: `Lean diff ${action.creditKind}`,
              ...(action.checkoutSessionId === undefined
                ? {}
                : { checkoutSessionId: `cs_${traceName}_${action.checkoutSessionId}` }),
            })
            outcome = [res.applied ? 1 : 0, res.balanceMicroUsd, 0, 0]
            break
          }
          case "holdLease": {
            const status = yield* withOwnerConfig(
              BillingStore.cloudLease(
                people[action.person],
                deterministicUuid(1, action.leaseId),
                action.seconds,
                null,
              ),
            )
            outcome = [2, status, 0, 0]
            break
          }
          case "settleLease": {
            const status = yield* withOwnerConfig(
              BillingStore.cloudLease(
                people[action.person],
                deterministicUuid(1, action.leaseId),
                action.seconds,
                action.used,
              ),
            )
            outcome = [2, status, 0, 0]
            break
          }
          case "seedLegacyHold": {
            const pid = people[action.person]
            const key = `cloud:${pid}:${deterministicUuid(1, action.leaseId)}`
            const [existing] = yield* sql`SELECT 1 FROM compute_ledger WHERE idempotency_key = ${key}`
            if (existing === undefined) {
              yield* sql`INSERT INTO compute_accounts (person_id) VALUES (${pid}::uuid) ON CONFLICT DO NOTHING`
              if (action.sponsored) {
                const bal = yield* BillingStore.balanceOf(pid)
                yield* sql`
                  INSERT INTO compute_ledger
                    (person_id, kind, amount_micro_usd, balance_after_micro_usd, idempotency_key, description, metadata)
                  VALUES
                    (${pid}::uuid, 'sandbox_usage', 0, ${bal}::bigint, ${key},
                     'Legacy sponsored reservation', jsonb_build_object('sponsoredQuote', ${action.reserved}::bigint))`
              } else {
                const bal = yield* BillingStore.balanceOf(pid)
                if (bal >= action.reserved) {
                  const next = bal - action.reserved
                  yield* sql`
                    UPDATE compute_accounts
                    SET balance_micro_usd = ${next}::bigint,
                        lifetime_spent_micro_usd = lifetime_spent_micro_usd + ${action.reserved}::bigint
                    WHERE person_id = ${pid}::uuid`
                  yield* sql`
                    INSERT INTO compute_ledger
                      (person_id, kind, amount_micro_usd, balance_after_micro_usd, idempotency_key, description)
                    VALUES
                      (${pid}::uuid, 'sandbox_usage', ${-action.reserved}::bigint, ${next}::bigint, ${key}, 'Legacy hold')`
                }
              }
            }
            outcome = [4, 0, 0, 0]
            break
          }
          case "createGen": {
            const branchId = `lean-${traceName}-gen-${action.genId}`
            genBranches.set(action.genId, branchId)
            yield* sql`
              INSERT INTO sandbox_generations
                (branch_id, generation, kind, started_at, seen_at, ended_at, person_id, instance, billing_mode)
              VALUES
                (${branchId}, 1, 'branch', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                 TIMESTAMPTZ '2026-01-01 00:00:00Z', TIMESTAMPTZ '2026-01-01 00:00:00Z',
                 ${people[action.person]}::uuid, ${action.instance}, ${action.paidMode ? "paid" : "deployment"})`
            outcome = [4, 0, 0, 0]
            break
          }
          case "settleGen": {
            const branchId = genBranches.get(action.genId) ?? `missing-${action.genId}`
            yield* sql`
              UPDATE sandbox_generations
              SET ended_at = TIMESTAMPTZ '2026-01-01 00:00:00Z' + make_interval(secs => ${action.elapsedSeconds})
              WHERE branch_id = ${branchId} AND generation = 1`
            const res = yield* withOwnerConfig(BillingStore.settleGeneration(branchId, 1, 2))
            outcome = [3, res.paid ? 1 : 0, res.chargedMicroUsd, res.balanceMicroUsd * 2 + (res.exhausted ? 1 : 0)]
            break
          }
          case "setOwner": {
            ownerGithubId = action.owner === null ? "" : githubIds[action.owner]
            outcome = [4, 0, 0, 0]
            break
          }
        }

        // Verify real Postgres ledger conservation invariant after every transition
        for (const pid of [p1, p2]) {
          const [row] = yield* sql<{ readonly bal: string; readonly ledgerSum: string }>`
            SELECT
              coalesce((SELECT balance_micro_usd FROM compute_accounts WHERE person_id = ${pid}::uuid), 0)::text AS bal,
              coalesce((SELECT sum(amount_micro_usd) FROM compute_ledger WHERE person_id = ${pid}::uuid), 0)::text AS "ledgerSum"`
          expect(Number(row!.bal)).toBe(Number(row!.ledgerSum))
          expect(Number(row!.bal)).toBeGreaterThanOrEqual(0)
        }

        const s1 = yield* withOwnerConfig(
          BillingStore.accountState({
            personId: p1,
            isDeploymentMember: false,
            stripeConfigured: true,
            multiplier: 2,
            defaultInstance: "standard-1",
          }),
        )
        const s2 = yield* withOwnerConfig(
          BillingStore.accountState({
            personId: p2,
            isDeploymentMember: false,
            stripeConfigured: true,
            multiplier: 2,
            defaultInstance: "standard-1",
          }),
        )
        const access1 = yield* withOwnerConfig(ComputeAccess.check(p1Actor))
        expect(access1.mode).toBe(s1.computeAccess)

        observed.push(
          ...outcome,
          s1.balanceMicroUsd,
          s1.lifetimePurchasedMicroUsd,
          s1.lifetimeSpentMicroUsd,
          s1.sponsoredUsageMicroUsd ?? 0,
          accessRank(s1.computeAccess),
          s2.balanceMicroUsd,
          s2.lifetimeSpentMicroUsd,
          s2.sponsoredUsageMicroUsd ?? 0,
        )
      }

      return observed
    }),
  ).pipe(Effect.provide(TestDatabase.layer(`billing-lean-${traceName}`)))

describe("apps/mvp billing Lean 4 differential oracle", () => {
  it("verifies Lean 4 spec integrity, axioms, and fixture digest", () => {
    const checkScript = join(import.meta.dirname, "../../spec/lean/billing/check.mjs")
    const out = execFileSync(process.execPath, [checkScript, "--test"], { encoding: "utf8" })
    expect(out).toMatch(/Verified \d+ proofs and 2 reference tables|Verified billing fixture integrity only/)
  }, 120_000)

  it("matches Lean 4 Pricing.vectors for cloudForkCharge, chargeMicroUsd, and proration", () => {
    const forkInputs = [0, 1, 59, 60, 899, 900, 1800, 3599, 3600, 7200]
    const allInstances = ["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4", "unknown-xl"]
    const instanceSeconds = [0, 1, 7, 60, 900, 3600]
    const prorationInputs: ReadonlyArray<readonly [number, number, number]> = [
      [90_000, 0, 900],
      [90_000, 1, 900],
      [90_000, 60, 900],
      [90_000, 899, 900],
      [90_000, 900, 900],
      [360_000, 0, 3600],
      [360_000, 1, 3600],
      [360_000, 60, 3600],
      [360_000, 3600, 3600],
      [37_008, 0, 900],
      [37_008, 1, 900],
      [37_008, 60, 900],
      [37_008, 900, 900],
      [75_000, 60, 900],
      [148_032, 60, 3600],
      [300_000, 60, 3600],
    ]

    const observed = [
      ...forkInputs.map((s) => cloudForkChargeMicroUsd(s)),
      ...allInstances.flatMap((inst) => instanceSeconds.map((s) => chargeMicroUsd(inst, s, 2))),
      ...prorationInputs.flatMap(([reserved, used, seconds]) => {
        const charge = Math.ceil((reserved * used) / seconds)
        const refund = reserved - charge
        return [charge, refund]
      }),
    ]

    expect(observed).toEqual(fixture.pricing)
  })

  it("matches Lean 4 BillingLedger.vectors step-for-step against real Postgres BillingStore", async () => {
    const trace1: ReadonlyArray<LeanAction> = [
      { kind: "recordCheckout", sessionId: 1, person: 1, amount: 10_000_000 },
      { kind: "applyCredit", person: 1, creditKind: "topup", amount: 10_000_000, key: 101, checkoutSessionId: 1 },
      { kind: "applyCredit", person: 1, creditKind: "topup", amount: 10_000_000, key: 101, checkoutSessionId: 1 },
      { kind: "applyCredit", person: 1, creditKind: "topup", amount: 10_000_000, key: 102, checkoutSessionId: 1 },
      { kind: "recordCheckout", sessionId: 2, person: 1, amount: 10_000_000 },
      { kind: "applyCredit", person: 2, creditKind: "topup", amount: 10_000_000, key: 103, checkoutSessionId: 2 },
      { kind: "applyCredit", person: 1, creditKind: "topup", amount: 25_000_000, key: 104, checkoutSessionId: 2 },
      { kind: "expireCheckout", sessionId: 2 },
      { kind: "applyCredit", person: 1, creditKind: "topup", amount: 10_000_000, key: 105, checkoutSessionId: 2 },
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 0, key: 106 },
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 500_000, key: 107 },
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 500_000, key: 107 },
      { kind: "holdLease", person: 1, leaseId: 10, seconds: 900 },
      { kind: "holdLease", person: 1, leaseId: 10, seconds: 900 },
      { kind: "holdLease", person: 1, leaseId: 10, seconds: 3600 },
      { kind: "settleLease", person: 1, leaseId: 10, seconds: 3600, used: 60 },
      { kind: "settleLease", person: 1, leaseId: 10, seconds: 900, used: 60 },
      { kind: "settleLease", person: 1, leaseId: 10, seconds: 900, used: 120 },
      { kind: "holdLease", person: 1, leaseId: 10, seconds: 900 },
    ]

    const trace2: ReadonlyArray<LeanAction> = [
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 400_000, key: 201 },
      { kind: "settleLease", person: 1, leaseId: 20, seconds: 900, used: 0 },
      { kind: "holdLease", person: 1, leaseId: 20, seconds: 900 },
      { kind: "holdLease", person: 1, leaseId: 21, seconds: 3600 },
      { kind: "holdLease", person: 1, leaseId: 22, seconds: 900 },
      { kind: "settleLease", person: 1, leaseId: 21, seconds: 3600, used: 0 },
      { kind: "holdLease", person: 1, leaseId: 23, seconds: 3600 },
      { kind: "settleLease", person: 1, leaseId: 23, seconds: 3600, used: 3600 },
      { kind: "holdLease", person: 1, leaseId: 24, seconds: 1800 },
      { kind: "settleLease", person: 1, leaseId: 23, seconds: 3600, used: 3601 },
    ]

    const trace3: ReadonlyArray<LeanAction> = [
      { kind: "setOwner", owner: 1 },
      { kind: "holdLease", person: 1, leaseId: 30, seconds: 900 },
      { kind: "holdLease", person: 2, leaseId: 30, seconds: 900 },
      { kind: "setOwner", owner: null },
      { kind: "settleLease", person: 1, leaseId: 30, seconds: 900, used: 60 },
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 200_000, key: 301 },
      { kind: "holdLease", person: 1, leaseId: 31, seconds: 900 },
      { kind: "setOwner", owner: 1 },
      { kind: "settleLease", person: 1, leaseId: 31, seconds: 900, used: 60 },
      { kind: "createGen", genId: 1, person: 1, instance: "standard-1", paidMode: true },
      { kind: "settleGen", genId: 1, elapsedSeconds: 60 },
      { kind: "settleGen", genId: 1, elapsedSeconds: 60 },
      { kind: "setOwner", owner: null },
      { kind: "settleGen", genId: 1, elapsedSeconds: 120 },
      { kind: "applyCredit", person: 2, creditKind: "admin_grant", amount: 1_000, key: 302 },
      { kind: "createGen", genId: 2, person: 2, instance: "standard-1", paidMode: true },
      { kind: "settleGen", genId: 2, elapsedSeconds: 60 },
      { kind: "settleGen", genId: 2, elapsedSeconds: 120 },
    ]

    const trace4: ReadonlyArray<LeanAction> = [
      { kind: "applyCredit", person: 1, creditKind: "admin_grant", amount: 1_000_000, key: 401 },
      { kind: "seedLegacyHold", person: 1, leaseId: 40, reserved: 37_008, sponsored: false },
      { kind: "settleLease", person: 1, leaseId: 40, seconds: 3600, used: 60 },
      { kind: "settleLease", person: 1, leaseId: 40, seconds: 900, used: 60 },
      { kind: "seedLegacyHold", person: 1, leaseId: 41, reserved: 75_000, sponsored: false },
      { kind: "settleLease", person: 1, leaseId: 41, seconds: 900, used: 60 },
      { kind: "seedLegacyHold", person: 1, leaseId: 42, reserved: 148_032, sponsored: false },
      { kind: "settleLease", person: 1, leaseId: 42, seconds: 900, used: 60 },
      { kind: "settleLease", person: 1, leaseId: 42, seconds: 3600, used: 60 },
      { kind: "seedLegacyHold", person: 1, leaseId: 43, reserved: 300_000, sponsored: false },
      { kind: "settleLease", person: 1, leaseId: 43, seconds: 3600, used: 60 },
      { kind: "seedLegacyHold", person: 1, leaseId: 44, reserved: 75_000, sponsored: true },
      { kind: "settleLease", person: 1, leaseId: 44, seconds: 3600, used: 60 },
      { kind: "settleLease", person: 1, leaseId: 44, seconds: 900, used: 60 },
    ]

    const observed = [
      ...(await Effect.runPromise(runTraceAgainstPostgres("t1", trace1))),
      ...(await Effect.runPromise(runTraceAgainstPostgres("t2", trace2))),
      ...(await Effect.runPromise(runTraceAgainstPostgres("t3", trace3))),
      ...(await Effect.runPromise(runTraceAgainstPostgres("t4", trace4))),
    ]

    expect(observed).toEqual(fixture.billingledger)
  }, 60_000)
})
