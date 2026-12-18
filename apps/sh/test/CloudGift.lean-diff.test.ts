/** Differential verification of apps/sh cloud gift & cost logic against Lean 4 golden vectors. */
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type { CloudGiftCheck, CloudGiftState } from "../src/protocol/CloudGift.ts"
import { digest } from "../worker/cloud/Cache.ts"
import { ceiling, spendable } from "../worker/cloud/Cost.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"
import fixture from "./fixtures/cloud_gifts.ts"

const dayMs = 86_400_000
const periodMs = 30 * dayMs
const forkWindowMs = (900 + 180) * 1000
const startMs = 1_797_537_600_000

const phaseRank = (state: CloudGiftState | undefined): number => {
  switch (state) {
    case "available":
      return 0
    case "pending_activation":
      return 1
    case "active":
      return 2
    case "expired":
    case undefined:
      return 3
  }
}

type LeanAction =
  | { readonly kind: "advanceClock"; readonly delta: number }
  | {
    readonly kind: "redeem"
    readonly user: number
    readonly approved: boolean
    readonly member: boolean
    readonly validCode: boolean
  }
  | {
    readonly kind: "recordCheck"
    readonly check: CloudGiftCheck
    readonly approved: boolean
    readonly authorized: boolean
  }
  | { readonly kind: "activate"; readonly approved: boolean; readonly operator: boolean }
  | { readonly kind: "reserveFork"; readonly approved: boolean; readonly member: boolean; readonly repoMatch: boolean }
  | {
    readonly kind: "reserveCiCheck"
    readonly approved: boolean
    readonly member: boolean
    readonly repoMatch: boolean
  }

function runTraceAgainstSqlite(
  activateBy: number | undefined,
  multiplier: number,
  actions: ReadonlyArray<LeanAction>
): Array<number> {
  const db = new DatabaseSync(":memory:")
  const sql = {
    exec(query: string, ...args: Array<unknown>) {
      const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
      return { toArray: () => rows }
    }
  }
  const transaction = <A>(body: () => A): A => {
    db.exec("BEGIN")
    try {
      const out = body()
      db.exec("COMMIT")
      return out
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS sh_ci_budget (
    funding TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, budget INTEGER NOT NULL,
    reserved INTEGER NOT NULL DEFAULT 0)`)

  const code = randomBytes(32).toString("base64url")
  const badCode = "z".repeat(43)
  let now = startMs
  let approved = true
  const admission = { isApproved: () => approved, canProvision: () => true }
  const offer = {
    team: "Example",
    repo: "example/sdk",
    members: ["alice", "bob"],
    fundingId: "pilot",
    codeHash: digest(code),
    redeemBy: startMs + dayMs,
    forkMicroUsd: 94200 * multiplier,
    ciMicroUsd: 94200 * multiplier,
    overheadMicroUsd: 3000,
    ...(activateBy === undefined ? {} : { activateBy })
  }
  const gifts = cloudGifts(sql, JSON.stringify(offer), admission, transaction)
  if (!gifts) throw new Error("Expected valid gift offer")

  const scope = digest(JSON.stringify([offer.team, offer.repo]))
  const unit = ceiling(900, offer.overheadMicroUsd)
  const observed: Array<number> = []

  for (const action of actions) {
    let ok = false
    switch (action.kind) {
      case "advanceClock":
        now += action.delta
        ok = true
        break
      case "redeem": {
        approved = action.approved
        const person = action.member ? (action.user === 1 ? "alice" : "bob") : "eve"
        ok = gifts.redeem(person, action.validCode ? code : badCode, now)
        break
      }
      case "recordCheck": {
        approved = action.approved
        ok = gifts.recordCheck(
          action.check,
          now,
          action.authorized ? { person: "alice" } : { person: "eve" }
        )
        break
      }
      case "activate": {
        approved = action.approved
        ok = action.operator ? gifts.activate(now) : false
        break
      }
      case "reserveFork": {
        approved = action.approved
        const person = action.member ? "alice" : "eve"
        const repo = action.repoMatch ? offer.repo : "example/other"
        ok = gifts.reserve(person, repo, now, () => {})
        break
      }
      case "reserveCiCheck": {
        approved = action.approved
        const person = action.member ? "alice" : "eve"
        const repo = action.repoMatch ? offer.repo : "example/other"
        const grant = gifts.funding("gift/" + offer.fundingId, person, repo, now)
        if (grant) {
          const budgetExpires = grant.expiresAt ?? 0
          ok = transaction(() => {
            sql.exec(
              "INSERT OR IGNORE INTO sh_ci_budget(funding,scope,expires,budget) VALUES(?,?,?,?)",
              grant.fundingId,
              scope,
              budgetExpires,
              grant.sponsorBudget
            )
            const held = sql.exec(
              `UPDATE sh_ci_budget SET reserved=reserved+?
               WHERE funding=? AND scope=? AND expires=? AND budget=? AND reserved<=budget-? RETURNING reserved`,
              unit,
              grant.fundingId,
              scope,
              budgetExpires,
              grant.sponsorBudget,
              unit
            )
            return held.toArray().length === 1
          })
        }
        break
      }
    }

    // Observe the canonical post-step state under approved visibility (matching Lean phase/canStart).
    const prevApproved: boolean = approved
    approved = true
    const st = gifts.status("alice", now, true)
    approved = prevApproved

    const row = db.prepare("SELECT expires FROM sh_ci_gifts WHERE funding=?").get("gift/pilot") as
      | { expires: number | null }
      | undefined
    const expiresSet = row != null && row.expires != null && row.expires > 0 ? 1 : 0

    observed.push(
      ok ? 1 : 0,
      phaseRank(st?.state),
      st?.checksReady.localAgent ? 1 : 0,
      st?.checksReady.hostedGitHub ? 1 : 0,
      expiresSet,
      st?.forks ?? 0,
      st?.checks ?? 0,
      st?.canStart ? 1 : 0
    )
  }

  return observed
}

describe("cloud gifts & cost against Lean 4 specification", () => {
  it("keeps the Lean examples current and rechecks the proofs when Lean is installed", () => {
    execFileSync(process.execPath, ["spec/lean/cloud_gifts/check.mjs", "--test"], {
      cwd: new URL("../", import.meta.url),
      timeout: 110_000,
      stdio: "inherit"
    })
  }, 120_000)

  it("matches Lean Cost.vectors for spendable holdback, ceilings, and unit limits", () => {
    const spendableInputs = [0, 1, 4, 5, 9, 10, 94199, 94200, 188400, 500000, 1000000]
    const ceilingInputs: ReadonlyArray<readonly [number, number]> = [
      [0, 1],
      [10, 3000],
      [900, 1],
      [900, 3000],
      [3600, 3000]
    ]
    const limitInputs: ReadonlyArray<readonly [number, number]> = [
      [94199, 3000],
      [94200, 3000],
      [188400, 3000],
      [500000, 3000],
      [1000000, 5000]
    ]
    const observed = [
      ...spendableInputs.map((amount) => spendable(amount)),
      ...ceilingInputs.map(([seconds, overhead]) => ceiling(seconds, overhead)),
      ...limitInputs.map(([budget, overhead]) => Math.floor(spendable(budget) / ceiling(900, overhead)))
    ]
    expect(observed).toEqual(fixture.cost)
  })

  it("matches Lean CloudGifts.vectors across deferred activation, expiry, withdrawal, and budget traces", () => {
    const traceLocalThenHosted: ReadonlyArray<LeanAction> = [
      { kind: "redeem", user: 1, approved: true, member: false, validCode: true },
      { kind: "redeem", user: 1, approved: true, member: true, validCode: false },
      { kind: "redeem", user: 1, approved: true, member: true, validCode: true },
      { kind: "redeem", user: 2, approved: true, member: true, validCode: true },
      { kind: "advanceClock", delta: 2 * dayMs },
      { kind: "recordCheck", check: "local_agent", approved: true, authorized: true },
      { kind: "recordCheck", check: "local_agent", approved: true, authorized: true },
      { kind: "advanceClock", delta: 5 * dayMs },
      { kind: "recordCheck", check: "hosted_github", approved: true, authorized: true },
      { kind: "activate", approved: true, operator: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "advanceClock", delta: periodMs - forkWindowMs + 1 },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "advanceClock", delta: forkWindowMs },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true }
    ]

    const traceHostedThenLocalWithPreCi: ReadonlyArray<LeanAction> = [
      { kind: "redeem", user: 1, approved: true, member: true, validCode: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "reserveCiCheck", approved: true, member: true, repoMatch: true },
      { kind: "recordCheck", check: "hosted_github", approved: true, authorized: true },
      { kind: "advanceClock", delta: 3 * dayMs },
      { kind: "recordCheck", check: "local_agent", approved: true, authorized: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "reserveCiCheck", approved: true, member: true, repoMatch: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "reserveCiCheck", approved: true, member: true, repoMatch: true }
    ]

    const tracePendingExpiry: ReadonlyArray<LeanAction> = [
      { kind: "redeem", user: 1, approved: true, member: true, validCode: true },
      { kind: "advanceClock", delta: 3 * dayMs - 600_000 },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "advanceClock", delta: 600_000 },
      { kind: "recordCheck", check: "local_agent", approved: true, authorized: true },
      { kind: "activate", approved: true, operator: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true },
      { kind: "reserveCiCheck", approved: true, member: true, repoMatch: true }
    ]

    const traceOperatorAndWithdrawal: ReadonlyArray<LeanAction> = [
      { kind: "redeem", user: 1, approved: true, member: true, validCode: true },
      { kind: "activate", approved: true, operator: false },
      { kind: "advanceClock", delta: 2 * dayMs },
      { kind: "activate", approved: true, operator: true },
      { kind: "recordCheck", check: "local_agent", approved: true, authorized: true },
      { kind: "reserveFork", approved: false, member: true, repoMatch: true },
      { kind: "reserveFork", approved: true, member: true, repoMatch: false },
      { kind: "reserveFork", approved: true, member: true, repoMatch: true }
    ]

    const observed = [
      ...runTraceAgainstSqlite(undefined, 1, traceLocalThenHosted),
      ...runTraceAgainstSqlite(undefined, 2, traceHostedThenLocalWithPreCi),
      ...runTraceAgainstSqlite(startMs + 3 * dayMs, 1, tracePendingExpiry),
      ...runTraceAgainstSqlite(startMs + 10 * dayMs, 1, traceOperatorAndWithdrawal)
    ]
    expect(observed).toEqual(fixture.cloudgifts)
  })
})
