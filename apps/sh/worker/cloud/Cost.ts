import { CLOUD_FORK_INSTANCE, CLOUDFLARE_USD_PER_SECOND, MICRO_USD_PER_USD } from "../../../mvp/src/features/billing/contract.ts"

// Use the same CPU, memory and disk limits as the container. Reserve a full extra
// three minutes for setup and teardown. The fork is already funded, so this
// deliberately overstates the incremental container cost. Hold back 20% of
// net revenue. Unpriced overhead, including egress, disables admission.
const rates = CLOUDFLARE_USD_PER_SECOND
const providerMax = Math.ceil(MICRO_USD_PER_USD * (
  CLOUD_FORK_INSTANCE.vcpu * rates.vcpuSecond +
  CLOUD_FORK_INSTANCE.memoryMib / 1024 * rates.memoryGibSecond +
  CLOUD_FORK_INSTANCE.diskMb / 1000 * rates.diskGbSecond
))
export const ceiling = (seconds: number, overhead: number) => (seconds + 180) * providerMax + overhead
export const spendable = (amount: number) => Math.floor(amount / 5) * 4
