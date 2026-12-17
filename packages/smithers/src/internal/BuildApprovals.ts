/**
 * Approval lookup shared by the command worker and full CLI.
 * @since 1.0.0
 */

import type { TargetApprovals as BuildTargetApprovals } from "@smthrs/build-cli/PackageExec"

/**
 * Load durable approval storage only for targets requiring approval.
 *
 * @category services
 * @since 1.0.0
 */
export const lazyTargetApprovals: BuildTargetApprovals = {
  granted: async (request) => (await import("../cli/TargetApprovals.ts")).store.granted(request)
}
