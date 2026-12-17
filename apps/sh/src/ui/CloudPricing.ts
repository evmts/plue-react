import { cloudForkChargeMicroUsd, MICRO_USD_PER_USD } from "@smthrs/mvp/contracts/billing"

// The calculator and the authenticated launch controls offer the same sessions.
export const sessionMinutes = [15, 60] as const
export const money = (micro: number) =>
  (micro < 0 ? "-$" : "$") + (Math.abs(micro) / MICRO_USD_PER_USD).toFixed(6).replace(/0{1,4}$/, "")

export function quote(limitMinutes: number, elapsedMinutes: number) {
  const held = cloudForkChargeMicroUsd(limitMinutes * 60)
  const used = cloudForkChargeMicroUsd(Math.min(limitMinutes, elapsedMinutes) * 60)
  return { held: money(held), used: money(used), returned: money(held - used) }
}
