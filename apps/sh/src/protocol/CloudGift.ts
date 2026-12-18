/** Public projection only. Funding identifiers and membership stay in the Hub. */
export type CloudGiftState = "available" | "pending_activation" | "active" | "expired"
export type CloudGiftCheck = "local_agent" | "hosted_github"

export interface CloudGift {
  team: string
  repo: string
  state: CloudGiftState
  redeemBy: number
  activateBy: number | null
  activatedAt: number | null
  expiresAt: number | null
  checksReady: {
    localAgent: boolean
    hostedGitHub: boolean
  }
  forks: number
  forkLimit: number
  canStart: boolean
  checks: number
  checkLimit: number
  dueMicroUsd: 0
}

export const redeemGiftPath = "/api/cloud/gift"
export const giftForkPath = "/api/cloud/gift/fork"
export const giftActivatePath = "/api/cloud/gift/activate"
