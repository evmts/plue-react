/** Public projection only. Funding identifiers and membership stay in the Hub. */
export interface CloudGift {
  team: string
  repo: string
  state: "available" | "active" | "expired"
  redeemBy: number
  expiresAt: number | null
  forks: number
  forkLimit: number
  canStart: boolean
  checks: number
  checkLimit: number
  dueMicroUsd: 0
}

export const redeemGiftPath = "/api/cloud/gift"
export const giftForkPath = "/api/cloud/gift/fork"
