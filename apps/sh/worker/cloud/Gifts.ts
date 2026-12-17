import { timingSafeEqual } from "node:crypto"
import { Buffer } from "node:buffer"
import type { CloudGift } from "../../src/protocol/CloudGift.ts"
import { canonicalSlug } from "../../src/protocol/Repository.ts"
import type { RepositoryAdmission } from "../RepositoryAdmission.ts"
import { digest, type Sql } from "./Cache.ts"
import { ceiling, spendable } from "./Cost.ts"

const forkWindow = (900 + 180) * 1000
const period = 30 * 24 * 60 * 60 * 1000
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
}

function parse(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 16384) return
  try {
    const p: Offer = JSON.parse(raw)
    const [owner, name] = p.repo.split("/")
    if (Object.keys(p).length !== (p.isolatedSfsView === undefined ? 9 : 10) ||
      (p.isolatedSfsView !== undefined && typeof p.isolatedSfsView !== "boolean") ||
      canonicalSlug(owner, name) !== p.repo ||
      typeof p.team !== "string" || !id.test(p.team) || typeof p.fundingId !== "string" || !id.test(p.fundingId) ||
      typeof p.codeHash !== "string" || !/^[a-f0-9]{64}$/.test(p.codeHash) ||
      !Array.isArray(p.members) || !p.members.length || p.members.length > 128 ||
      !p.members.every(m => typeof m === "string" && id.test(m)) ||
      !Number.isSafeInteger(p.redeemBy) || p.redeemBy <= 0 || p.redeemBy > 8_640_000_000_000_000 - period ||
      !usd(p.forkMicroUsd) || !usd(p.ciMicroUsd) || !usd(p.overheadMicroUsd)) return
    const unit = ceiling(900, p.overheadMicroUsd)
    const forkLimit = Math.floor(spendable(p.forkMicroUsd) / unit)
    const checkLimit = Math.floor(spendable(p.ciMicroUsd) / unit)
    if (!forkLimit || !checkLimit) return
    // Slash cannot occur in a paid allocation ID.
    const fundingId = "gift/" + p.fundingId
    const pin = digest(JSON.stringify([p.team, p.repo, p.codeHash, p.redeemBy,
      p.forkMicroUsd, p.ciMicroUsd, p.overheadMicroUsd, unit, p.isolatedSfsView === true]))
    return { ...p, fundingId, pin, unit, forkLimit, checkLimit }
  } catch { return }
}

export type GiftFunding = (id: string, person: string, repo: string, now: number) => {
  team: string; fundingId: string; expiresAt: number; sponsorBudget: number; overheadMicroUsd: number; isolatedSfsView: boolean
} | undefined

/** One private offer per Hub. A unique digest also prevents reissuing a used
 * code under a new allocation. Never release uncertain provider reservations. */
export function cloudGifts(sql: Sql, raw: unknown, admission: RepositoryAdmission,
  transaction: <A>(body: () => A) => A) {
  const p = parse(raw)
  if (!p) return
  const [owner, name] = p.repo.split("/")
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_ci_gifts (
    funding TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL,
    team TEXT NOT NULL, repo TEXT NOT NULL, redeemed_by TEXT NOT NULL,
    redeemed INTEGER NOT NULL, expires INTEGER NOT NULL, forks INTEGER NOT NULL DEFAULT 0,
    unit INTEGER NOT NULL, fork_budget INTEGER NOT NULL, ci_budget INTEGER NOT NULL)`)
  const member = (person: string) => p.members.includes(person) && admission.isApproved(owner!, name!)
  const row = () => sql.exec("SELECT * FROM sh_ci_gifts WHERE funding=? OR code_hash=?", p.fundingId, p.codeHash).toArray()[0]
  const status = (person: string, now: number): CloudGift | undefined => {
    if (!member(person)) return
    const r = row()
    if (r ? r.pin !== p.pin || r.funding !== p.fundingId : now >= p.redeemBy) return
    const expiresAt = r ? Number(r.expires) : null
    const reserved = r ? sql.exec("SELECT reserved FROM sh_ci_budget WHERE funding=?", p.fundingId).toArray()[0]?.reserved : 0
    return { team: p.team, repo: p.repo, redeemBy: p.redeemBy, expiresAt, dueMicroUsd: 0,
      state: !r ? "available" : now >= Number(r.expires) ? "expired" : "active",
      forks: Number(r?.forks ?? 0), forkLimit: p.forkLimit,
      canStart: expiresAt !== null && expiresAt - now >= forkWindow && Number(r?.forks) < p.forkLimit,
      checks: Number(reserved ?? 0) / p.unit, checkLimit: p.checkLimit }
  }
  const redeem = (person: string, code: string, now: number) => {
    if (!member(person) || now >= p.redeemBy || !/^[a-zA-Z0-9_-]{43}$/.test(code) ||
      !timingSafeEqual(Buffer.from(digest(code), "hex"), Buffer.from(p.codeHash, "hex"))) return false
    return sql.exec(`INSERT OR IGNORE INTO sh_ci_gifts
      (funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,unit,fork_budget,ci_budget) VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING funding`,
      p.fundingId, p.codeHash, p.pin, p.team, p.repo, person, now, now + period, p.unit, p.forkMicroUsd, p.ciMicroUsd).toArray().length === 1
  }
  const funding: GiftFunding = (id, person, repo, now) => {
    if (id !== p.fundingId || repo !== p.repo || !member(person)) return
    const r = row()
    if (!r || r.pin !== p.pin || r.funding !== id || Number(r.expires) <= now) return
    return { team: p.team, fundingId: id, expiresAt: Number(r.expires),
      sponsorBudget: spendable(p.ciMicroUsd), overheadMicroUsd: p.overheadMicroUsd, isolatedSfsView: p.isolatedSfsView === true }
  }
  const reserve = (person: string, repo: string, now: number, insert: (id: string, expires: number) => void) =>
    transaction(() => {
      const grant = funding(p.fundingId, person, repo, now)
      if (!grant || grant.expiresAt - now < forkWindow) return false
      if (!sql.exec("UPDATE sh_ci_gifts SET forks=forks+1 WHERE funding=? AND forks<? RETURNING forks",
        p.fundingId, p.forkLimit).toArray().length) return false
      insert(p.fundingId, grant.expiresAt)
      return true
    })
  return { status, redeem, funding, reserve }
}
