/** Heavy stateful differential fuzzer for apps/sh deferred 30-day cloud gifts and budget safety. */
import { Fuzz } from "@smthrs/fuzz"
import { Arbitrary, Effect, Schema } from "effect"
import { Buffer } from "node:buffer"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type { CloudGift, CloudGiftCheck, CloudGiftState } from "../src/protocol/CloudGift.ts"
import { digest } from "../worker/cloud/Cache.ts"
import { ceiling, spendable } from "../worker/cloud/Cost.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"
import { fixture } from "./CloudGiftFixture.ts"

const DAY_MS = 86_400_000
const PERIOD_MS = 30 * DAY_MS
const FORK_WINDOW_MS = (900 + 180) * 1000
const START_MS = Date.UTC(2026, 11, 17, 20)
const MAX_TIME = 8_640_000_000_000_000 - PERIOD_MS

const DEFAULT_SEED = Number(process.env.EFFECT_FUZZ_SEED ?? "20261218")
const DEFAULT_EXECUTIONS = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? "400")

const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

// ============================================================================
// Pure Reference Model (exact mirror of spec/lean/cloud_gifts/CloudGifts.lean)
// ============================================================================

type ModelPhase = "unredeemed" | "pending_activation" | "active" | "expired"

const PHASE_RANK: Record<ModelPhase, number> = {
  unredeemed: 0,
  pending_activation: 1,
  active: 2,
  expired: 3
}

interface ModelConfig {
  readonly team: string
  readonly repo: string
  readonly members: ReadonlyArray<string>
  readonly fundingId: string
  readonly redeemBy: number
  readonly activateBy: number | undefined
  readonly overheadMicroUsd: number
  readonly forkMicroUsd: number
  readonly ciMicroUsd: number
  readonly isolatedSfsView: boolean
  readonly unit: number
  readonly forkSpendable: number
  readonly ciSpendable: number
  readonly forkLimit: number
  readonly checkLimit: number
}

interface ModelState {
  redeemed: boolean
  redeemedBy: string | null
  redeemedAt: number | null
  localReady: boolean
  hostedReady: boolean
  activatedAt: number | null
  expiresAt: number | null
  forks: number
  reservedCi: number
  budgetExpires: number | null
  now: number
  approved: boolean
}

const makeModelConfig = (offer: {
  readonly team: string
  readonly repo: string
  readonly members: ReadonlyArray<string>
  readonly fundingId: string
  readonly redeemBy: number
  readonly activateBy?: number | undefined
  readonly overheadMicroUsd: number
  readonly forkMicroUsd: number
  readonly ciMicroUsd: number
  readonly isolatedSfsView?: boolean | undefined
}): ModelConfig => {
  const unit = ceiling(900, offer.overheadMicroUsd)
  const forkSpendable = spendable(offer.forkMicroUsd)
  const ciSpendable = spendable(offer.ciMicroUsd)
  return {
    team: offer.team,
    repo: offer.repo,
    members: offer.members,
    fundingId: "gift/" + offer.fundingId,
    redeemBy: offer.redeemBy,
    activateBy: offer.activateBy,
    overheadMicroUsd: offer.overheadMicroUsd,
    forkMicroUsd: offer.forkMicroUsd,
    ciMicroUsd: offer.ciMicroUsd,
    isolatedSfsView: offer.isolatedSfsView === true,
    unit,
    forkSpendable,
    ciSpendable,
    forkLimit: Math.floor(forkSpendable / unit),
    checkLimit: Math.floor(ciSpendable / unit)
  }
}

const makeInitialModel = (startTime: number): ModelState => ({
  redeemed: false,
  redeemedBy: null,
  redeemedAt: null,
  localReady: false,
  hostedReady: false,
  activatedAt: null,
  expiresAt: null,
  forks: 0,
  reservedCi: 0,
  budgetExpires: null,
  now: startTime,
  approved: true
})

const modelPendingExpired = (cfg: ModelConfig, expiresAt: number | null, now: number): boolean =>
  expiresAt === null && cfg.activateBy !== undefined && now >= cfg.activateBy

const modelEffectiveExpires = (cfg: ModelConfig, st: ModelState): number | null =>
  st.redeemed && modelPendingExpired(cfg, st.expiresAt, st.now) ? cfg.activateBy! : st.expiresAt

const modelPhase = (cfg: ModelConfig, st: ModelState): ModelPhase => {
  if (!st.redeemed) {
    return st.now < cfg.redeemBy ? "unredeemed" : "expired"
  }
  const eff = modelEffectiveExpires(cfg, st)
  if (eff === null) return "pending_activation"
  return st.now < eff ? "active" : "expired"
}

const modelStatus = (
  cfg: ModelConfig,
  st: ModelState,
  person: string,
  operator = false
): CloudGift | undefined => {
  if (!st.approved || (!operator && !cfg.members.includes(person))) return undefined
  if (!st.redeemed && st.now >= cfg.redeemBy) return undefined
  const effectiveExpires = modelEffectiveExpires(cfg, st)
  const state: CloudGiftState = !st.redeemed
    ? "available"
    : effectiveExpires === null
    ? "pending_activation"
    : st.now >= effectiveExpires
    ? "expired"
    : "active"
  const windowEndsAt = state === "pending_activation" ? (cfg.activateBy ?? null) : effectiveExpires
  return {
    team: cfg.team,
    repo: cfg.repo,
    state,
    redeemBy: cfg.redeemBy,
    activateBy: cfg.activateBy ?? null,
    activatedAt: st.activatedAt,
    expiresAt: effectiveExpires,
    checksReady: {
      localAgent: st.localReady,
      hostedGitHub: st.hostedReady
    },
    dueMicroUsd: 0,
    forks: st.forks,
    forkLimit: cfg.forkLimit,
    canStart: (state === "pending_activation" || state === "active") &&
      st.forks < cfg.forkLimit &&
      (windowEndsAt === null || windowEndsAt - st.now >= FORK_WINDOW_MS),
    checks: st.reservedCi / cfg.unit,
    checkLimit: cfg.checkLimit
  }
}

const modelFunding = (
  cfg: ModelConfig,
  st: ModelState,
  id: string,
  person: string,
  repo: string
) => {
  if (id !== cfg.fundingId || repo !== cfg.repo || !st.approved || !cfg.members.includes(person)) {
    return undefined
  }
  if (!st.redeemed) return undefined
  if (st.expiresAt !== null && st.expiresAt <= st.now) return undefined
  if (modelPendingExpired(cfg, st.expiresAt, st.now)) return undefined
  return {
    team: cfg.team,
    fundingId: id,
    expiresAt: st.expiresAt,
    windowEndsAt: st.expiresAt ?? cfg.activateBy ?? null,
    sponsorBudget: cfg.ciSpendable,
    overheadMicroUsd: cfg.overheadMicroUsd,
    isolatedSfsView: cfg.isolatedSfsView
  }
}

const modelRedeem = (cfg: ModelConfig, st: ModelState, person: string, validCode: boolean): boolean => {
  if (!st.approved || !cfg.members.includes(person) || !validCode || st.redeemed || st.now >= cfg.redeemBy) {
    return false
  }
  st.redeemed = true
  st.redeemedBy = person
  st.redeemedAt = st.now
  return true
}

const modelRecordCheck = (
  cfg: ModelConfig,
  st: ModelState,
  kind: CloudGiftCheck,
  opts?: { readonly person?: string | undefined; readonly operator?: boolean | undefined }
): boolean => {
  if (!st.approved) return false
  if (!opts?.operator && (opts?.person === undefined || !cfg.members.includes(opts.person))) return false
  if (!st.redeemed) return false
  if (st.expiresAt !== null || modelPendingExpired(cfg, null, st.now)) return false
  if (kind === "local_agent" ? st.localReady : st.hostedReady) return false
  const otherReady = kind === "local_agent" ? st.hostedReady : st.localReady
  if (kind === "local_agent") st.localReady = true
  else st.hostedReady = true
  if (otherReady) {
    st.activatedAt = st.now
    st.expiresAt = st.now + PERIOD_MS
    if (st.budgetExpires === 0) st.budgetExpires = st.expiresAt
  }
  return true
}

const modelActivate = (cfg: ModelConfig, st: ModelState): boolean => {
  if (!st.approved || !st.redeemed) return false
  if (st.expiresAt !== null || modelPendingExpired(cfg, null, st.now)) return false
  st.activatedAt = st.now
  st.expiresAt = st.now + PERIOD_MS
  if (st.budgetExpires === 0) st.budgetExpires = st.expiresAt
  return true
}

const modelReserveFork = (
  cfg: ModelConfig,
  st: ModelState,
  person: string,
  repo: string
): { readonly ok: boolean; readonly inserted?: readonly [string, number | undefined] } => {
  const grant = modelFunding(cfg, st, cfg.fundingId, person, repo)
  if (!grant) return { ok: false }
  if (grant.windowEndsAt !== null && grant.windowEndsAt - st.now < FORK_WINDOW_MS) return { ok: false }
  if (st.forks >= cfg.forkLimit) return { ok: false }
  st.forks += 1
  return { ok: true, inserted: [cfg.fundingId, grant.windowEndsAt ?? undefined] }
}

const modelReserveCiCheck = (
  cfg: ModelConfig,
  st: ModelState,
  person: string,
  repo: string
): boolean => {
  const grant = modelFunding(cfg, st, cfg.fundingId, person, repo)
  if (!grant) return false
  const targetExp = grant.expiresAt ?? 0
  if (st.budgetExpires !== null && st.budgetExpires !== targetExp) return false
  if (st.reservedCi + cfg.unit > grant.sponsorBudget) return false
  st.reservedCi += cfg.unit
  if (st.budgetExpires === null) st.budgetExpires = targetExp
  return true
}

// ============================================================================
// Command Schema for Heavy Stateful Differential Fuzzing
// ============================================================================

const ActorSchema = Schema.Literals(["alice", "bob", "eve", "operator"])
const CodeKindSchema = Schema.Literals(["valid", "wrong43", "short", "badchars", "oversized"])
const CheckKindSchema = Schema.Literals(["local_agent", "hosted_github"])
const RepoKindSchema = Schema.Literals(["match", "other"])
const ClockJumpSchema = Schema.Literals([
  "zero",
  "tiny",
  "half_window",
  "one_day",
  "five_days",
  "to_redeem_minus_1",
  "to_redeem",
  "to_activate_minus_win_minus_1",
  "to_activate_minus_win",
  "to_activate_minus_win_plus_1",
  "to_activate_minus_1",
  "to_activate",
  "to_expires_minus_win_minus_1",
  "to_expires_minus_win",
  "to_expires_minus_win_plus_1",
  "to_expires_minus_1",
  "to_expires",
  "thirty_days"
])

const CommandSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("redeem"),
    actor: ActorSchema,
    codeKind: CodeKindSchema
  }),
  Schema.Struct({
    op: Schema.Literal("recordCheck"),
    check: CheckKindSchema,
    actor: ActorSchema,
    asOperator: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("recordLocalAgentCheck"),
    validFundingId: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("activate")
  }),
  Schema.Struct({
    op: Schema.Literal("reserveFork"),
    actor: ActorSchema,
    repo: RepoKindSchema
  }),
  Schema.Struct({
    op: Schema.Literal("settleFork"),
    actor: ActorSchema,
    repo: RepoKindSchema,
    ciPassed: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("advanceClock"),
    jump: ClockJumpSchema
  }),
  Schema.Struct({
    op: Schema.Literal("toggleApproval"),
    approved: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("restartHub")
  })
])

const ScenarioSchema = Schema.Struct({
  forkUnits: intBetween(1, 4),
  ciUnits: intBetween(1, 4),
  forkDust: intBetween(0, 50_000),
  ciDust: intBetween(0, 50_000),
  overheadMicroUsd: intBetween(1, 12_000),
  redeemWindowHours: intBetween(1, 72),
  activateCapMode: Schema.Literals(["none", "tight", "medium", "wide"]),
  isolatedSfsView: Schema.Boolean,
  commands: Schema.Array(CommandSchema).check(Schema.isMinLength(12), Schema.isMaxLength(56))
})

const computeTargetClock = (
  jump: Schema.Schema.Type<typeof ClockJumpSchema>,
  cfg: ModelConfig,
  st: ModelState
): number => {
  const clampForward = (target: number | null | undefined) => target != null && target > st.now ? target : st.now
  switch (jump) {
    case "zero":
      return st.now
    case "tiny":
      return st.now + 1_000
    case "half_window":
      return st.now + Math.floor(FORK_WINDOW_MS / 2)
    case "one_day":
      return st.now + DAY_MS
    case "five_days":
      return st.now + 5 * DAY_MS
    case "to_redeem_minus_1":
      return clampForward(cfg.redeemBy - 1)
    case "to_redeem":
      return clampForward(cfg.redeemBy)
    case "to_activate_minus_win_minus_1":
      return clampForward(cfg.activateBy !== undefined ? cfg.activateBy - FORK_WINDOW_MS - 1 : null)
    case "to_activate_minus_win":
      return clampForward(cfg.activateBy !== undefined ? cfg.activateBy - FORK_WINDOW_MS : null)
    case "to_activate_minus_win_plus_1":
      return clampForward(cfg.activateBy !== undefined ? cfg.activateBy - FORK_WINDOW_MS + 1 : null)
    case "to_activate_minus_1":
      return clampForward(cfg.activateBy !== undefined ? cfg.activateBy - 1 : null)
    case "to_activate":
      return clampForward(cfg.activateBy)
    case "to_expires_minus_win_minus_1":
      return clampForward(st.expiresAt !== null ? st.expiresAt - FORK_WINDOW_MS - 1 : null)
    case "to_expires_minus_win":
      return clampForward(st.expiresAt !== null ? st.expiresAt - FORK_WINDOW_MS : null)
    case "to_expires_minus_win_plus_1":
      return clampForward(st.expiresAt !== null ? st.expiresAt - FORK_WINDOW_MS + 1 : null)
    case "to_expires_minus_1":
      return clampForward(st.expiresAt !== null ? st.expiresAt - 1 : null)
    case "to_expires":
      return clampForward(st.expiresAt)
    case "thirty_days":
      return st.now + PERIOD_MS
  }
}

describe("CloudGift heavy stateful differential fuzzer", () => {
  it(
    "matches the pure Lean-mirroring reference model and preserves every invariant across random command traces",
    async () => {
      const executions = Math.max(1, DEFAULT_EXECUTIONS)
      const report = await Effect.runPromise(
        Fuzz.run(
          Arbitrary.schema(ScenarioSchema),
          (scenario) =>
            Effect.gen(function*() {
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

              const unit = ceiling(900, scenario.overheadMicroUsd)
              // Ensure spendable(microUsd) >= units * unit (inverse of floor(x / 5) * 4).
              const minGrossFor = (units: number) => Math.ceil((units * unit) / 4) * 5
              const forkMicroUsd = minGrossFor(scenario.forkUnits) + scenario.forkDust
              const ciMicroUsd = minGrossFor(scenario.ciUnits) + scenario.ciDust
              const redeemBy = START_MS + scenario.redeemWindowHours * 3_600_000
              const activateBy = scenario.activateCapMode === "none"
                ? undefined
                : scenario.activateCapMode === "tight"
                ? redeemBy
                : scenario.activateCapMode === "medium"
                ? redeemBy + 2 * DAY_MS
                : redeemBy + 14 * DAY_MS

              const code = Buffer.from(
                digest(`fuzz-code:${scenario.forkUnits}:${scenario.ciUnits}:${scenario.overheadMicroUsd}`),
                "hex"
              ).toString("base64url")
              const wrongCode = (code[0] === "A" ? "B" : "A") + code.slice(1)
              const offer = {
                team: "FuzzTeam",
                repo: "example/sdk",
                members: ["alice", "bob"],
                fundingId: "fuzz-pilot",
                codeHash: digest(code),
                redeemBy,
                forkMicroUsd,
                ciMicroUsd,
                overheadMicroUsd: scenario.overheadMicroUsd,
                isolatedSfsView: scenario.isolatedSfsView,
                ...(activateBy === undefined ? {} : { activateBy })
              }
              const rawOffer = JSON.stringify(offer)
              const cfg = makeModelConfig(offer)
              const st = makeInitialModel(START_MS)
              const scope = digest(JSON.stringify([offer.team, offer.repo]))

              const admission = {
                isApproved: () => st.approved,
                canProvision: () => true
              }
              let gifts = cloudGifts(sql, rawOffer, admission, transaction)
              expect(gifts).toBeDefined()
              if (!gifts) return false

              let prevPhase = modelPhase(cfg, st)
              let prevForks = 0
              let prevReservedCi = 0
              let pinnedOwner: string | null = null
              let pinnedExpires: number | null = null

              for (const cmd of scenario.commands) {
                switch (cmd.op) {
                  case "redeem": {
                    const rawCode = cmd.codeKind === "valid"
                      ? code
                      : cmd.codeKind === "wrong43"
                      ? wrongCode
                      : cmd.codeKind === "short"
                      ? "short"
                      : cmd.codeKind === "badchars"
                      ? "!".repeat(43)
                      : code + "x"
                    const wasRedeemed = st.redeemed
                    const expected = modelRedeem(cfg, st, cmd.actor, cmd.codeKind === "valid")
                    const actual = gifts.redeem(cmd.actor, rawCode, st.now)
                    expect(actual).toBe(expected)
                    if (actual) yield* Fuzz.observe("redeemed")
                    else if (wasRedeemed) yield* Fuzz.observe("duplicate_redeem_blocked")
                    else if (cmd.actor === "eve") yield* Fuzz.observe("theft_redeem_blocked")
                    break
                  }
                  case "recordCheck": {
                    const opts = cmd.asOperator ? { operator: true } : { person: cmd.actor }
                    const prevExpires = st.expiresAt
                    const expected = modelRecordCheck(cfg, st, cmd.check, opts)
                    const actual = gifts.recordCheck(cmd.check, st.now, opts)
                    expect(actual).toBe(expected)
                    if (actual && prevExpires === null && st.expiresAt !== null) {
                      yield* Fuzz.observe("activated_by_checks")
                    } else if (actual && cmd.check === "local_agent") {
                      yield* Fuzz.observe("local_ready_only")
                    } else if (actual && cmd.check === "hosted_github") {
                      yield* Fuzz.observe("hosted_ready_only")
                    }
                    break
                  }
                  case "recordLocalAgentCheck": {
                    const targetFunding = cmd.validFundingId ? cfg.fundingId : "gift/other"
                    const expected = cmd.validFundingId
                      ? modelRecordCheck(cfg, st, "local_agent", { operator: true })
                      : false
                    const actual = gifts.recordLocalAgentCheck(targetFunding, st.now)
                    expect(actual).toBe(expected)
                    break
                  }
                  case "activate": {
                    const expected = modelActivate(cfg, st)
                    const actual = gifts.activate(st.now)
                    expect(actual).toBe(expected)
                    if (actual) yield* Fuzz.observe("activated_by_operator")
                    break
                  }
                  case "reserveFork": {
                    const repo = cmd.repo === "match" ? offer.repo : "example/other"
                    const expected = modelReserveFork(cfg, st, cmd.actor, repo)
                    let inserted: readonly [string, number | undefined] | undefined
                    const actual = gifts.reserve(cmd.actor, repo, st.now, (id, end) => {
                      inserted = [id, end]
                    })
                    expect(actual).toBe(expected.ok)
                    expect(inserted).toEqual(expected.inserted)
                    if (actual) {
                      if (st.forks === cfg.forkLimit) yield* Fuzz.observe("fork_limit_reached")
                    } else if (
                      st.redeemed && st.forks < cfg.forkLimit && st.approved && cfg.members.includes(cmd.actor)
                    ) {
                      yield* Fuzz.observe("fork_window_or_expiry_blocked")
                    }
                    break
                  }
                  case "settleFork": {
                    const repo = cmd.repo === "match" ? offer.repo : "example/other"
                    const expectedCi = modelReserveCiCheck(cfg, st, cmd.actor, repo)
                    const grant = gifts.funding(cfg.fundingId, cmd.actor, repo, st.now)
                    let actualCi = false
                    if (grant) {
                      const budgetExpires = grant.expiresAt ?? 0
                      actualCi = transaction(() => {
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
                    expect(actualCi).toBe(expectedCi)
                    if (actualCi && st.reservedCi + cfg.unit > cfg.ciSpendable) {
                      yield* Fuzz.observe("ci_budget_exhausted")
                    }
                    // Passing CI check triggers onGiftCheckPassed -> recordLocalAgentCheck.
                    if (actualCi && cmd.ciPassed) {
                      const expectedAuto = modelRecordCheck(cfg, st, "local_agent", { operator: true })
                      const actualAuto = gifts.recordLocalAgentCheck(cfg.fundingId, st.now)
                      expect(actualAuto).toBe(expectedAuto)
                      if (actualAuto && st.expiresAt !== null) {
                        yield* Fuzz.observe("auto_activated_by_passing_ci")
                      }
                    }
                    break
                  }
                  case "advanceClock": {
                    const nextNow = computeTargetClock(cmd.jump, cfg, st)
                    expect(nextNow).toBeGreaterThanOrEqual(st.now)
                    st.now = nextNow
                    const p = modelPhase(cfg, st)
                    if (p === "expired" && st.expiresAt === null && st.redeemed) {
                      yield* Fuzz.observe("pending_expired")
                    } else if (p === "expired" && st.expiresAt !== null) {
                      yield* Fuzz.observe("active_expired")
                    }
                    break
                  }
                  case "toggleApproval": {
                    st.approved = cmd.approved
                    if (!cmd.approved) yield* Fuzz.observe("repo_withdrawn")
                    break
                  }
                  case "restartHub": {
                    const reopened = cloudGifts(sql, rawOffer, admission, transaction)
                    expect(reopened).toBeDefined()
                    if (!reopened) return false
                    gifts = reopened
                    yield* Fuzz.observe("hub_restarted")
                    break
                  }
                }

                // ---- Post-step Differential Oracle Checks ----
                for (const who of ["alice", "bob", "eve"] as const) {
                  expect(gifts.status(who, st.now, false)).toEqual(modelStatus(cfg, st, who, false))
                }
                expect(gifts.status("operator", st.now, true)).toEqual(modelStatus(cfg, st, "operator", true))

                for (const who of ["alice", "bob", "eve"] as const) {
                  for (const repo of [offer.repo, "example/other"] as const) {
                    expect(gifts.funding(cfg.fundingId, who, repo, st.now)).toEqual(
                      modelFunding(cfg, st, cfg.fundingId, who, repo)
                    )
                  }
                }
                expect(gifts.funding("gift/wrong", "alice", offer.repo, st.now)).toBeUndefined()

                // ---- Formal Invariant Assertions (direct SQLite audit) ----
                const currPhase = modelPhase(cfg, st)
                // 1. Monotonicity & irreversibility
                expect(PHASE_RANK[currPhase]).toBeGreaterThanOrEqual(PHASE_RANK[prevPhase])
                if (prevPhase === "expired") expect(currPhase).toBe("expired")
                if (prevPhase === "active") expect(currPhase).not.toBe("pending_activation")
                prevPhase = currPhase

                // 2. Direct SQLite table audit: at most 1 row, secret never persisted
                const giftRows = db.prepare("SELECT * FROM sh_ci_gifts").all() as Array<Record<string, unknown>>
                expect(giftRows.length).toBe(st.redeemed ? 1 : 0)
                expect(JSON.stringify(giftRows)).not.toContain(code)

                if (st.redeemed) {
                  const row = giftRows[0]!
                  // 3. Single-use redemption & immutable owner
                  if (pinnedOwner === null) pinnedOwner = String(row.redeemed_by)
                  else expect(String(row.redeemed_by)).toBe(pinnedOwner)

                  // 4. Deferred 30-day clock & immutable expiry
                  const dbExpires = row.expires != null && Number(row.expires) > 0 ? Number(row.expires) : null
                  expect(dbExpires).toBe(st.expiresAt)
                  if (pinnedExpires !== null) {
                    expect(dbExpires).toBe(pinnedExpires)
                  } else if (dbExpires !== null) {
                    pinnedExpires = dbExpires
                    expect(dbExpires).toBe(Number(row.activated) + PERIOD_MS)
                  }
                  if (row.local_ready != null && row.hosted_ready != null) {
                    expect(dbExpires).not.toBeNull()
                  }
                  if (dbExpires === null && cfg.activateBy !== undefined && st.now >= cfg.activateBy) {
                    // Pending expiry enforcement
                    expect(gifts.funding(cfg.fundingId, "alice", offer.repo, st.now)).toBeUndefined()
                  }

                  // 5. Fork limit & spendable holdback safety (monotone, never exceeds cap)
                  const dbForks = Number(row.forks)
                  expect(dbForks).toBe(st.forks)
                  expect(dbForks).toBeGreaterThanOrEqual(prevForks)
                  expect(dbForks).toBeLessThanOrEqual(cfg.forkLimit)
                  expect(dbForks * cfg.unit).toBeLessThanOrEqual(cfg.forkSpendable)
                  expect(dbForks * cfg.unit).toBeLessThanOrEqual(cfg.forkMicroUsd)
                  prevForks = dbForks
                } else {
                  expect(prevForks).toBe(0)
                  expect(prevReservedCi).toBe(0)
                }

                // 6. CI budget holdback & expiry alignment audit
                const budgetRows = db.prepare("SELECT * FROM sh_ci_budget").all() as Array<Record<string, unknown>>
                expect(budgetRows.length).toBeLessThanOrEqual(1)
                if (budgetRows.length === 1) {
                  const b = budgetRows[0]!
                  const dbReserved = Number(b.reserved)
                  expect(dbReserved).toBe(st.reservedCi)
                  expect(dbReserved).toBeGreaterThanOrEqual(prevReservedCi)
                  expect(dbReserved).toBeLessThanOrEqual(cfg.ciSpendable)
                  expect(dbReserved).toBeLessThanOrEqual(cfg.ciMicroUsd)
                  expect(dbReserved % cfg.unit).toBe(0)
                  expect(dbReserved / cfg.unit).toBeLessThanOrEqual(cfg.checkLimit)
                  expect(Number(b.expires)).toBe(st.expiresAt ?? 0)
                  prevReservedCi = dbReserved
                }
              }

              db.close()
              return true
            }),
          { seed: DEFAULT_SEED, executions }
        )
      )
      expect(Fuzz.formatReport(report)).toBeUndefined()
    },
    60_000
  )

  it("enforces Cost.ts 20% holdback bounds and fail-closed offer parsing / pin tampering", async () => {
    const executions = Math.max(1, DEFAULT_EXECUTIONS)
    const CostAndOfferSchema = Schema.Struct({
      amount: intBetween(0, 1_000_000_000),
      seconds: intBetween(0, 86_400),
      overhead: intBetween(1, 100_000),
      tamperField: Schema.Literals([
        "team",
        "repo",
        "fundingId",
        "redeemBy",
        "activateBy",
        "forkMicroUsd",
        "ciMicroUsd",
        "overheadMicroUsd",
        "isolatedSfsView",
        "codeHash"
      ]),
      invalidCase: Schema.Literals([
        "non_string",
        "bad_json",
        "extra_key",
        "zero_overhead",
        "zero_forks",
        "zero_ci",
        "activate_before_redeem",
        "activate_too_far",
        "redeem_too_far",
        "empty_members",
        "bad_slug",
        "bad_hash"
      ])
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(CostAndOfferSchema),
        ({ amount, seconds, overhead, tamperField, invalidCase }) =>
          Effect.sync(() => {
            // Holdback & ceiling invariants
            const sp = spendable(amount)
            expect(sp).toBeGreaterThanOrEqual(0)
            expect(sp).toBeLessThanOrEqual(amount)
            expect(5 * sp).toBeLessThanOrEqual(4 * amount)
            expect(amount - sp).toBeGreaterThanOrEqual(Math.floor(amount / 5))

            const ceil = ceiling(seconds, overhead)
            const unit = ceiling(900, overhead)
            expect(ceil).toBeGreaterThan(0)
            expect(unit).toBeGreaterThan(0)
            const limit = Math.floor(sp / unit)
            expect(limit * unit).toBeLessThanOrEqual(sp)
            expect(limit * unit).toBeLessThanOrEqual(amount)

            // Offer parsing fail-closed & pin-tampering resistance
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
            const admission = { isApproved: () => true, canProvision: () => true }
            const code = Buffer.from(digest(`offer-code:${overhead}:${amount}`), "hex").toString("base64url")
            const baseOffer = {
              team: "Alpha",
              repo: "example/sdk",
              members: ["alice", "bob"],
              fundingId: "pilot",
              codeHash: digest(code),
              redeemBy: START_MS + DAY_MS,
              activateBy: START_MS + 5 * DAY_MS,
              forkMicroUsd: Math.ceil(unit / 4) * 5,
              ciMicroUsd: Math.ceil(unit / 4) * 5,
              overheadMicroUsd: overhead,
              isolatedSfsView: false
            }

            // Invalid offer must always return undefined
            const badRaw: unknown = (() => {
              switch (invalidCase) {
                case "non_string":
                  return 42
                case "bad_json":
                  return "{broken"
                case "extra_key":
                  return JSON.stringify({ ...baseOffer, rogue: 1 })
                case "zero_overhead":
                  return JSON.stringify({ ...baseOffer, overheadMicroUsd: 0 })
                case "zero_forks":
                  return JSON.stringify({ ...baseOffer, forkMicroUsd: unit - 1 })
                case "zero_ci":
                  return JSON.stringify({ ...baseOffer, ciMicroUsd: unit - 1 })
                case "activate_before_redeem":
                  return JSON.stringify({ ...baseOffer, activateBy: baseOffer.redeemBy - 1 })
                case "activate_too_far":
                  return JSON.stringify({ ...baseOffer, activateBy: MAX_TIME + 1 })
                case "redeem_too_far":
                  return JSON.stringify({ ...baseOffer, redeemBy: MAX_TIME + 1 })
                case "empty_members":
                  return JSON.stringify({ ...baseOffer, members: [] })
                case "bad_slug":
                  return JSON.stringify({ ...baseOffer, repo: "Example/SDK" })
                case "bad_hash":
                  return JSON.stringify({ ...baseOffer, codeHash: "not-a-sha256" })
              }
            })()
            expect(cloudGifts(sql, badRaw, admission, transaction)).toBeUndefined()

            // Redeem valid offer, then tamper with any pinned field -> must fail closed!
            const valid = cloudGifts(sql, JSON.stringify(baseOffer), admission, transaction)
            expect(valid).toBeDefined()
            if (!valid) return false
            expect(valid.redeem("alice", code, START_MS)).toBe(true)

            const tamperedOffer = {
              ...baseOffer,
              ...(tamperField === "team"
                ? { team: "Beta" }
                : tamperField === "repo"
                ? { repo: "example/other" }
                : tamperField === "fundingId"
                ? { fundingId: "pilot-2" }
                : tamperField === "redeemBy"
                ? { redeemBy: baseOffer.redeemBy + 1 }
                : tamperField === "activateBy"
                ? { activateBy: baseOffer.activateBy + 1 }
                : tamperField === "forkMicroUsd"
                ? { forkMicroUsd: baseOffer.forkMicroUsd + 10_000 }
                : tamperField === "ciMicroUsd"
                ? { ciMicroUsd: baseOffer.ciMicroUsd + 10_000 }
                : tamperField === "overheadMicroUsd"
                ? { overheadMicroUsd: baseOffer.overheadMicroUsd + 1 }
                : tamperField === "isolatedSfsView"
                ? { isolatedSfsView: true }
                : { codeHash: digest("other-" + code) })
            }
            const tampered = cloudGifts(sql, JSON.stringify(tamperedOffer), admission, transaction)
            if (tampered) {
              expect(tampered.status("alice", START_MS, true)).toBeUndefined()
              expect(tampered.recordCheck("local_agent", START_MS, { operator: true })).toBe(false)
              expect(tampered.activate(START_MS)).toBe(false)
              expect(tampered.funding("gift/" + tamperedOffer.fundingId, "alice", tamperedOffer.repo, START_MS))
                .toBeUndefined()
              expect(tampered.reserve("alice", tamperedOffer.repo, START_MS, () => {})).toBe(false)
            }

            db.close()
            return true
          }),
        { seed: DEFAULT_SEED + 1, executions }
      )
    )
    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)

  it("never bills the customer wallet across full HTTP cloudSessions + agentCi + cloudGifts fuzz traces", async () => {
    const executions = Math.max(1, Math.min(120, Math.floor(DEFAULT_EXECUTIONS / 3)))
    const HttpOpSchema = Schema.Union([
      Schema.Struct({
        op: Schema.Literal("redeem"),
        who: Schema.Literals(["alice", "bob", "eve"]),
        badCode: Schema.Boolean
      }),
      Schema.Struct({
        op: Schema.Literal("check"),
        kind: CheckKindSchema,
        who: Schema.Literals(["alice", "bob", "eve", "operator"])
      }),
      Schema.Struct({ op: Schema.Literal("activate"), who: Schema.Literals(["alice", "operator"]) }),
      Schema.Struct({
        op: Schema.Literal("fork"),
        who: Schema.Literals(["alice", "bob", "eve"]),
        bootOk: Schema.Boolean
      }),
      Schema.Struct({ op: Schema.Literal("runCi"), exitCode: Schema.Literals([0, 1]), sameKey: Schema.Boolean }),
      Schema.Struct({ op: Schema.Literal("advance"), kind: Schema.Literals(["minute", "day", "week", "month"]) }),
      Schema.Struct({ op: Schema.Literal("withdraw") })
    ])
    const TraceSchema = Schema.Struct({
      multiplier: intBetween(1, 3),
      hasActivateBy: Schema.Boolean,
      ops: Schema.Array(HttpOpSchema).check(Schema.isMinLength(6), Schema.isMaxLength(20))
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(TraceSchema),
        (trace) =>
          Effect.promise(async () => {
            const seed = await fixture()
            const offer = {
              ...seed.offer,
              forkMicroUsd: 94200 * trace.multiplier,
              ciMicroUsd: 94200 * trace.multiplier,
              ...(trace.hasActivateBy ? { activateBy: seed.start + 5 * DAY_MS } : {})
            }
            const raw = JSON.stringify(offer)
            let hub = seed.restart(raw, true)
            let lastBox: { readonly id: string; readonly actor: string } | undefined
            let keyCounter = 0
            const nextUuid = () => `00000000-0000-4000-8000-${String(++keyCounter).padStart(12, "0")}`
            let lastKey = nextUuid()
            let prevRank = 0
            let prevForks = 0
            let prevChecks = 0
            let pinnedExpires: number | null = null

            const rankOf = (s: CloudGiftState | undefined) =>
              s === "available" ? 0 : s === "pending_activation" ? 1 : s === "active" ? 2 : 3

            for (const step of trace.ops) {
              switch (step.op) {
                case "redeem": {
                  await hub.redeem(step.who, step.badCode ? "z".repeat(43) : seed.code)
                  break
                }
                case "check": {
                  await hub.confirmCheck(step.kind, step.who)
                  break
                }
                case "activate": {
                  await hub.activateGift(step.who)
                  break
                }
                case "fork": {
                  if (!step.bootOk) {
                    const failing = seed.restart(raw, false)
                    await failing.fork(step.who)
                    hub = seed.restart(raw, true)
                  } else {
                    const res = await hub.fork(step.who)
                    if (res.status === 201) {
                      const body = (await res.json()) as { id: string }
                      lastBox = { id: body.id, actor: "gh:" + step.who }
                    }
                  }
                  break
                }
                case "runCi": {
                  if (lastBox) {
                    const key = step.sameKey ? lastKey : nextUuid()
                    lastKey = key
                    try {
                      await hub.run(lastBox.id, key, offer.repo, lastBox.actor, step.exitCode)
                      await Promise.all(seed.work)
                    } catch {
                      // Expected when budget exhausted, fork expired, or repo withdrawn.
                    }
                  }
                  break
                }
                case "advance": {
                  seed.advance(
                    step.kind === "minute"
                      ? 60_000
                      : step.kind === "day"
                      ? DAY_MS
                      : step.kind === "week"
                      ? 7 * DAY_MS
                      : PERIOD_MS
                  )
                  break
                }
                case "withdraw": {
                  seed.withdraw()
                  break
                }
              }

              // Customer wallet must NEVER be touched by sponsored gifts!
              expect(seed.wallet).toEqual([])

              const st = await hub.status("alice")
              if (st) {
                const r = rankOf(st.state)
                expect(r).toBeGreaterThanOrEqual(prevRank)
                prevRank = r
                expect(st.dueMicroUsd).toBe(0)
                expect(st.forks).toBeGreaterThanOrEqual(prevForks)
                expect(st.forks).toBeLessThanOrEqual(st.forkLimit)
                expect(st.checks).toBeGreaterThanOrEqual(prevChecks)
                expect(st.checks).toBeLessThanOrEqual(st.checkLimit)
                prevForks = st.forks
                prevChecks = st.checks
                if (st.state === "active" && st.expiresAt !== null) {
                  if (pinnedExpires === null) pinnedExpires = st.expiresAt
                  else expect(st.expiresAt).toBe(pinnedExpires)
                }
              }
            }

            seed.db.close()
            return true
          }),
        { seed: DEFAULT_SEED + 2, executions }
      )
    )
    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)

  it("preserves legacy v1 active clocks and fork limits across in-place schema migration", async () => {
    const executions = Math.max(1, Math.min(250, DEFAULT_EXECUTIONS))
    const LegacyOpSchema = Schema.Union([
      Schema.Struct({ op: Schema.Literal("redeem"), actor: ActorSchema }),
      Schema.Struct({ op: Schema.Literal("recordCheck"), check: CheckKindSchema, actor: ActorSchema }),
      Schema.Struct({ op: Schema.Literal("activate") }),
      Schema.Struct({ op: Schema.Literal("reserveFork"), actor: ActorSchema }),
      Schema.Struct({ op: Schema.Literal("advance"), deltaMs: intBetween(0, 15 * DAY_MS) }),
      Schema.Struct({ op: Schema.Literal("restart") })
    ])
    const LegacySchema = Schema.Struct({
      forkUnits: intBetween(1, 4),
      initialForks: intBetween(0, 4),
      overheadMicroUsd: intBetween(1, 5_000),
      ops: Schema.Array(LegacyOpSchema).check(Schema.isMinLength(8), Schema.isMaxLength(32))
    })

    const report = await Effect.runPromise(
      Fuzz.run(
        Arbitrary.schema(LegacySchema),
        (scenario) =>
          Effect.sync(() => {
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

            // Seed exact legacy v1 schema (expires INTEGER NOT NULL, no activation columns).
            db.exec(`CREATE TABLE sh_ci_gifts (
              funding TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL,
              team TEXT NOT NULL, repo TEXT NOT NULL, redeemed_by TEXT NOT NULL,
              redeemed INTEGER NOT NULL, expires INTEGER NOT NULL, forks INTEGER NOT NULL DEFAULT 0,
              unit INTEGER NOT NULL, fork_budget INTEGER NOT NULL, ci_budget INTEGER NOT NULL)`)

            const unit = ceiling(900, scenario.overheadMicroUsd)
            const forkMicroUsd = Math.ceil((scenario.forkUnits * unit) / 4) * 5
            const forkLimit = Math.floor(spendable(forkMicroUsd) / unit)
            const startingForks = Math.min(scenario.initialForks, forkLimit)
            const code = Buffer.from(
              digest(`legacy-code:${scenario.forkUnits}:${scenario.overheadMicroUsd}`),
              "hex"
            ).toString("base64url")
            const offer = {
              team: "LegacyTeam",
              repo: "example/sdk",
              members: ["alice", "bob"],
              fundingId: "legacy-pilot",
              codeHash: digest(code),
              redeemBy: START_MS + DAY_MS,
              forkMicroUsd,
              ciMicroUsd: forkMicroUsd,
              overheadMicroUsd: scenario.overheadMicroUsd
            }
            const pin = digest(
              JSON.stringify([
                offer.team,
                offer.repo,
                offer.codeHash,
                offer.redeemBy,
                offer.forkMicroUsd,
                offer.ciMicroUsd,
                offer.overheadMicroUsd,
                unit,
                false
              ])
            )
            const legacyExpires = START_MS + PERIOD_MS
            db.prepare(
              `INSERT INTO sh_ci_gifts
                (funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,forks,unit,fork_budget,ci_budget)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
            ).run(
              "gift/" + offer.fundingId,
              offer.codeHash,
              pin,
              offer.team,
              offer.repo,
              "alice",
              START_MS,
              legacyExpires,
              startingForks,
              unit,
              offer.forkMicroUsd,
              offer.ciMicroUsd
            )

            const admission = { isApproved: () => true, canProvision: () => true }
            const raw = JSON.stringify(offer)
            let gifts = cloudGifts(sql, raw, admission, transaction)
            expect(gifts).toBeDefined()
            if (!gifts) return false

            let now = START_MS
            let expectedForks = startingForks
            for (const step of scenario.ops) {
              switch (step.op) {
                case "redeem":
                  expect(gifts.redeem(step.actor, code, now)).toBe(false)
                  break
                case "recordCheck":
                  expect(
                    gifts.recordCheck(step.check, now, { person: step.actor, operator: step.actor === "operator" })
                  )
                    .toBe(false)
                  break
                case "activate":
                  expect(gifts.activate(now)).toBe(false)
                  break
                case "reserveFork": {
                  const canReserve = (step.actor === "alice" || step.actor === "bob") &&
                    now < legacyExpires &&
                    legacyExpires - now >= FORK_WINDOW_MS &&
                    expectedForks < forkLimit
                  const ok = gifts.reserve(step.actor, offer.repo, now, () => {})
                  expect(ok).toBe(canReserve)
                  if (ok) expectedForks += 1
                  break
                }
                case "advance":
                  now += step.deltaMs
                  break
                case "restart": {
                  const reopened = cloudGifts(sql, raw, admission, transaction)
                  expect(reopened).toBeDefined()
                  if (!reopened) return false
                  gifts = reopened
                  break
                }
              }

              const st = gifts.status("alice", now)
              expect(st).toBeDefined()
              expect(st?.activatedAt).toBe(START_MS)
              expect(st?.expiresAt).toBe(legacyExpires)
              expect(st?.state).toBe(now >= legacyExpires ? "expired" : "active")
              expect(st?.forks).toBe(expectedForks)
              expect(st?.forks).toBeLessThanOrEqual(forkLimit)
            }

            // Fresh gift in the same migrated DB must enter pending_activation with expires = NULL.
            const nextCode = Buffer.from(digest(`fresh-after-legacy:${scenario.overheadMicroUsd}`), "hex")
              .toString("base64url")
            const nextOffer = {
              ...offer,
              fundingId: "after-migration",
              codeHash: digest(nextCode),
              redeemBy: now + DAY_MS
            }
            const nextGifts = cloudGifts(sql, JSON.stringify(nextOffer), admission, transaction)
            expect(nextGifts).toBeDefined()
            expect(nextGifts?.redeem("bob", nextCode, now)).toBe(true)
            expect(nextGifts?.status("bob", now)).toMatchObject({
              state: "pending_activation",
              activatedAt: null,
              expiresAt: null
            })

            db.close()
            return true
          }),
        { seed: DEFAULT_SEED + 3, executions }
      )
    )
    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 60_000)
})
