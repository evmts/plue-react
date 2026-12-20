/**
 * Connector workflows and GitHub and Telegram adapters over
 * the Smithers control plane, and OpenAPI operation bindings.
 *
 * Import a provider through its own subpath (`@smthrs/integrations/github`)
 * when you only need one. This entry point is the aggregate.
 *
 * @since 1.0.0
 */

/**
 * @category constructors
 * @since 1.0.0
 */
export * as Core from "./core.ts"

/**
 * @category constructors
 * @since 1.0.0
 */
export * as GitHub from "./github.ts"

/**
 * @category constructors
 * @since 1.0.0
 */
export * as OpenApi from "./OpenApi.ts"

/**
 * @category constructors
 * @since 1.0.0
 */
export * as Telegram from "./telegram.ts"

/**
 * @category constructors
 * @since 1.0.0
 */
export * as Connectors from "./Connectors.ts"
