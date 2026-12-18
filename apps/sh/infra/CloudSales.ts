import { cloudSalesEnabled } from "../src/protocol/CloudAccess.ts"

/** Vite reads the build environment directly. Both Workers must agree with it. */
export function deploymentSales(config: string, build: string | undefined, siteOnly: boolean) {
  const enabled = cloudSalesEnabled(config)
  if (enabled !== cloudSalesEnabled(build)) {
    throw new Error("SH_CLOUD_SALES must agree between the Vite build and Alchemy")
  }
  if (enabled && siteOnly) {
    throw new Error("Enabling SH_CLOUD_SALES requires deploying ShApi and the site together")
  }
  return enabled ? "enabled" : "waitlist"
}
