import { timingSafeEqual } from "node:crypto"
import { Buffer } from "node:buffer"
import type { CloudGift, CloudGiftCheck } from "../../src/protocol/CloudGift.ts"
import { canonicalSlug } from "../../src/protocol/Repository.ts"
import type { RepositoryAdmission } from "../RepositoryAdmission.ts"
import { digest, type Sql } from "./Cache.ts"
import { ceiling, spendable } from "./Cost.ts"

const forkWindow = (900 + 180) * 1000
const period = 30 * 24 * 60 * 60 * 1000
const maxTime = 8_640_000_000_000_000 - period
const id = /^[a-zA-Z0-9_.:-]{1,128}$/
const usd = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000
interface Offer {
  team: string
  repo: string
  members: string[]
  fundingId: string
  codeHash: string
  redeemBy: number
  forkMicroUsd: number
  ciMicroUsd: number
  overheadMicroUsd: number
  isolatedSfsView?: boolean
  activateBy?: number
}

function parse(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 16384) return
  try {
    const p: Offer = JSON.parse(raw)
    const [owner, name] = p.repo.split("/")
    const optionalKeys = (p.isolatedSfsView === undefined ? 0 : 1) + (p.activateBy === undefined ? 0 : 1)
    if (Object.keys(p).length !== 9 + optionalKeys ||
      (p.isolatedSfsView !== undefined && typeof p.isolatedSfsView !== "boolean") ||
      (p.activateBy !== undefined && (!Number.isSafeInteger(p.activateBy) || p.activateBy < p.redeemBy || p.activateBy > maxTime)) ||
      canonicalSlug(owner, name) !== p.repo ||
      typeof p.team !== "string" || !id.test(p.team) || typeof p.fundingId !== "string" || !id.test(p.fundingId) ||
      typeof p.codeHash !== "string" || !/^[a-f0-9]{64}$/.test(p.codeHash) ||
      !Array.isArray(p.members) || !p.members.length || p.members.length > 128 ||
      !p.members.every(m => typeof m === "string" && id.test(m)) ||
      !Number.isSafeInteger(p.redeemBy) || p.redeemBy <= 0 || p.redeemBy > maxTime ||
      !usd(p.forkMicroUsd) || !usd(p.ciMicroUsd) || !usd(p.overheadMicroUsd)) return
    const unit = ceiling(900, p.overheadMicroUsd)
    const forkLimit = Math.floor(spendable(p.forkMicroUsd) / unit)
    const checkLimit = Math.floor(spendable(p.ciMicroUsd) / unit)
    if (!forkLimit || !checkLimit) return
    // Slash cannot occur in a paid allocation ID.
    const fundingId = "gift/" + p.fundingId
    const pin = digest(JSON.stringify([p.team, p.repo, p.codeHash, p.redeemBy,
      p.forkMicroUsd, p.ciMicroUsd, p.overheadMicroUsd, unit, p.isolatedSfsView === true,
      ...(p.activateBy === undefined ? [] : [p.activateBy])]))
    return { ...p, fundingId, pin, unit, forkLimit, checkLimit }
  } catch { return }
}

export type GiftFunding = (id: string, person: string, repo: string, now: number) => {
  team: string
  fundingId: string
  expiresAt: number | null
  windowEndsAt: number | null
  sponsorBudget: number
  overheadMicroUsd: number
  isolatedSfsView: boolean
} | undefined

/** One private offer per Hub. A unique digest also prevents reissuing a used
 * code under a new allocation. Redemption enters pending_activation; the 30-day
 * clock starts once both local agent checks and hosted GitHub checks work.
 * Never release uncertain provider reservations. */
export function cloudGifts(sql: Sql, raw: unknown, admission: RepositoryAdmission,
  transaction: <A>(body: () => A) => A) {
  const p = parse(raw)
  if (!p) return
  const [owner, name] = p.repo.split("/")
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_ci_gifts (
    funding TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL,
    team TEXT NOT NULL, repo TEXT NOT NULL, redeemed_by TEXT NOT NULL,
    redeemed INTEGER NOT NULL, expires INTEGER, forks INTEGER NOT NULL DEFAULT 0,
    unit INTEGER NOT NULL, fork_budget INTEGER NOT NULL, ci_budget INTEGER NOT NULL,
    local_ready INTEGER, hosted_ready INTEGER, activated INTEGER)`)
  const columns = new Map(sql.exec("PRAGMA table_info(sh_ci_gifts)").toArray().map(c => [String(c.name), c]))
  if (Number(columns.get("expires")?.notnull ?? 0) === 1) {
    transaction(() => {
      const current = new Map(sql.exec("PRAGMA table_info(sh_ci_gifts)").toArray().map(c => [String(c.name), c]))
      if (Number(current.get("expires")?.notnull ?? 0) !== 1) return
      sql.exec(`CREATE TABLE sh_ci_gifts_next (
        funding TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL,
        team TEXT NOT NULL, repo TEXT NOT NULL, redeemed_by TEXT NOT NULL,
        redeemed INTEGER NOT NULL, expires INTEGER, forks INTEGER NOT NULL DEFAULT 0,
        unit INTEGER NOT NULL, fork_budget INTEGER NOT NULL, ci_budget INTEGER NOT NULL,
        local_ready INTEGER, hosted_ready INTEGER, activated INTEGER)`)
      const localExpr = current.has("local_ready") ? "local_ready" : "NULL"
      const hostedExpr = current.has("hosted_ready") ? "hosted_ready" : "NULL"
      const activatedExpr = current.has("activated")
        ? "COALESCE(activated, CASE WHEN expires IS NOT NULL AND expires > 0 THEN redeemed ELSE NULL END)"
        : "CASE WHEN expires IS NOT NULL AND expires > 0 THEN redeemed ELSE NULL END"
      sql.exec(`INSERT INTO sh_ci_gifts_next
        (funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,forks,unit,fork_budget,ci_budget,local_ready,hosted_ready,activated)
        SELECT funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,forks,unit,fork_budget,ci_budget,${localExpr},${hostedExpr},${activatedExpr}
        FROM sh_ci_gifts`)
      sql.exec("DROP TABLE sh_ci_gifts")
      sql.exec("ALTER TABLE sh_ci_gifts_next RENAME TO sh_ci_gifts")
    })
  } else {
    for (const col of ["local_ready", "hosted_ready", "activated"] as const) {
      if (!columns.has(col)) sql.exec(`ALTER TABLE sh_ci_gifts ADD COLUMN ${col} INTEGER`)
    }
  }
  const hasBudgetTable = () =>
    sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sh_ci_budget'").toArray().length > 0
  const member = (person: string) => p.members.includes(person) && admission.isApproved(owner!, name!)
  const row = () => sql.exec("SELECT * FROM sh_ci_gifts WHERE funding=? OR code_hash=?", p.fundingId, p.codeHash).toArray()[0]
  const rowExpires = (r: Record<string, unknown>) =>
    r.expires != null && Number(r.expires) > 0 ? Number(r.expires) : null
  const rowActivated = (r: Record<string, unknown>, expiresAt: number | null) =>
    r.activated != null && Number(r.activated) > 0 ? Number(r.activated) : expiresAt !== null ? Number(r.redeemed) : null
  const pendingExpired = (expiresAt: number | null, now: number) =>
    expiresAt === null && p.activateBy !== undefined && now >= p.activateBy
  const pinBudgetExpiry = (expires: number) => {
    if (hasBudgetTable()) {
      sql.exec("UPDATE sh_ci_budget SET expires=? WHERE funding=? AND expires=0", expires, p.fundingId)
    }
  }
  const status = (person: string, now: number, operator = false): CloudGift | undefined => {
    if (!admission.isApproved(owner!, name!) || (!operator && !p.members.includes(person))) return
    const r = row()
    if (r ? r.pin !== p.pin || r.funding !== p.fundingId : now >= p.redeemBy) return
    const expiresAt = r ? rowExpires(r) : null
    const activatedAt = r ? rowActivated(r, expiresAt) : null
    const timedOutPending = !!r && pendingExpired(expiresAt, now)
    const effectiveExpires = timedOutPending ? p.activateBy! : expiresAt
    const state = !r
      ? "available"
      : effectiveExpires === null
        ? "pending_activation"
        : now >= effectiveExpires
          ? "expired"
          : "active"
    const windowEndsAt = state === "pending_activation" ? (p.activateBy ?? null) : effectiveExpires
    const reserved = r && hasBudgetTable()
      ? sql.exec("SELECT reserved FROM sh_ci_budget WHERE funding=?", p.fundingId).toArray()[0]?.reserved : 0
    return {
      team: p.team,
      repo: p.repo,
      state,
      redeemBy: p.redeemBy,
      activateBy: p.activateBy ?? null,
      activatedAt,
      expiresAt: effectiveExpires,
      checksReady: {
        localAgent: r?.local_ready != null,
        hostedGitHub: r?.hosted_ready != null,
      },
      dueMicroUsd: 0,
      forks: Number(r?.forks ?? 0),
      forkLimit: p.forkLimit,
      canStart: (state === "pending_activation" || state === "active") &&
        Number(r?.forks ?? 0) < p.forkLimit &&
        (windowEndsAt === null || windowEndsAt - now >= forkWindow),
      checks: Number(reserved ?? 0) / p.unit,
      checkLimit: p.checkLimit,
    }
  }
  const redeem = (person: string, code: string, now: number) => {
    if (!member(person) || now >= p.redeemBy || !/^[a-zA-Z0-9_-]{43}$/.test(code) ||
      !timingSafeEqual(Buffer.from(digest(code), "hex"), Buffer.from(p.codeHash, "hex"))) return false
    return sql.exec(`INSERT OR IGNORE INTO sh_ci_gifts
      (funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,unit,fork_budget,ci_budget,local_ready,hosted_ready,activated)
      VALUES(?,?,?,?,?,?,?,NULL,?,?,?,NULL,NULL,NULL) RETURNING funding`,
      p.fundingId, p.codeHash, p.pin, p.team, p.repo, person, now, p.unit, p.forkMicroUsd, p.ciMicroUsd).toArray().length === 1
  }
  const recordCheck = (kind: CloudGiftCheck, now: number, opts?: { person?: string; operator?: boolean }) =>
    transaction(() => {
      if (!admission.isApproved(owner!, name!)) return false
      if (!opts?.operator && (opts?.person === undefined || !p.members.includes(opts.person))) return false
      const r = row()
      if (!r || r.pin !== p.pin || r.funding !== p.fundingId) return false
      if (rowExpires(r) !== null || pendingExpired(null, now)) return false
      const column = kind === "local_agent" ? "local_ready" : "hosted_ready"
      if (r[column] != null) return false
      const otherReady = kind === "local_agent" ? r.hosted_ready != null : r.local_ready != null
      const activated = otherReady ? now : null
      const expires = otherReady ? now + period : null
      const updated = sql.exec(
        `UPDATE sh_ci_gifts SET ${column}=?, activated=?, expires=?
         WHERE funding=? AND ${column} IS NULL AND activated IS NULL AND (expires IS NULL OR expires<=0)
         RETURNING funding`,
        now, activated, expires, p.fundingId,
      ).toArray()
      if (!updated.length) return false
      if (expires !== null) pinBudgetExpiry(expires)
      return true
    })
  const recordLocalAgentCheck = (fundingId: string, now: number) =>
    fundingId === p.fundingId ? recordCheck("local_agent", now, { operator: true }) : false
  const activate = (now: number) =>
    transaction(() => {
      if (!admission.isApproved(owner!, name!)) return false
      const r = row()
      if (!r || r.pin !== p.pin || r.funding !== p.fundingId) return false
      if (rowExpires(r) !== null || pendingExpired(null, now)) return false
      const expires = now + period
      const updated = sql.exec(
        `UPDATE sh_ci_gifts SET activated=?, expires=?
         WHERE funding=? AND activated IS NULL AND (expires IS NULL OR expires<=0)
         RETURNING funding`,
        now, expires, p.fundingId,
      ).toArray()
      if (!updated.length) return false
      pinBudgetExpiry(expires)
      return true
    })
  const funding: GiftFunding = (id, person, repo, now) => {
    if (id !== p.fundingId || repo !== p.repo || !member(person)) return
    const r = row()
    if (!r || r.pin !== p.pin || r.funding !== id) return
    const expiresAt = rowExpires(r)
    if (expiresAt !== null && expiresAt <= now) return
    if (pendingExpired(expiresAt, now)) return
    return {
      team: p.team,
      fundingId: id,
      expiresAt,
      windowEndsAt: expiresAt ?? p.activateBy ?? null,
      sponsorBudget: spendable(p.ciMicroUsd),
      overheadMicroUsd: p.overheadMicroUsd,
      isolatedSfsView: p.isolatedSfsView === true,
    }
  }
  const reserve = (person: string, repo: string, now: number, insert: (id: string, expires: number | undefined) => void) =>
    transaction(() => {
      const grant = funding(p.fundingId, person, repo, now)
      if (!grant) return false
      if (grant.windowEndsAt !== null && grant.windowEndsAt - now < forkWindow) return false
      if (!sql.exec("UPDATE sh_ci_gifts SET forks=forks+1 WHERE funding=? AND forks<? RETURNING forks",
        p.fundingId, p.forkLimit).toArray().length) return false
      insert(p.fundingId, grant.windowEndsAt ?? undefined)
      return true
    })
  return { status, redeem, recordCheck, recordLocalAgentCheck, activate, funding, reserve }
}
