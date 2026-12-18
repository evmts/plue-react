/**
 * Alchemy stack specification for the Smithers Release Review App + R2 demo
 * media bucket (`smithers-release-demos`).
 *
 * Follows repository Alchemy conventions (never Wrangler). Importing this
 * module deploys nothing; run via `alchemy plan` / `alchemy deploy` when live
 * Cloudflare credentials are configured.
 *
 * @since 1.0.0
 */

export interface ReleaseReviewAlchemyConfig {
  readonly stackName: string
  readonly workerName: string
  readonly bucketName: string
  readonly prefix: string
  readonly assetsDirectory: string
  readonly workerEntry: string
  readonly compatibilityDate: string
  readonly publicBaseUrl: string
}

/**
 * Resolves the canonical Alchemy Cloudflare stack configuration for deploying
 * the Release Review App Worker and its R2 bucket binding.
 *
 * @since 1.0.0
 */
export const createReleaseReviewAlchemyConfig = (
  env: Readonly<Record<string, string | undefined>> = process.env
): ReleaseReviewAlchemyConfig => ({
  stackName: env["REVIEW_APP_STACK_NAME"] ?? "smithers-release-review",
  workerName: env["REVIEW_APP_WORKER_NAME"] ?? "smithers-release-review",
  bucketName: env["R2_BUCKET_NAME"] ?? "smithers-release-demos",
  prefix: env["R2_PREFIX"] ?? "release-review",
  assetsDirectory: "demos/out/review-app",
  workerEntry: "demos/review-app/worker.ts",
  compatibilityDate: "2026-11-01",
  publicBaseUrl: env["R2_PUBLIC_BASE_URL"] ?? "https://demos.smithers.sh"
})
