/**
 * Local checks can share confined results with another authenticated machine.
 * The parent owns the endpoint. A checkout, a planner and a command found on
 * PATH never receive the connection. Only the installed CLI gets the pipe.
 * @since 1.0.0
 */

import { smthrsWithToken } from "../cli/Install.ts"
import type { Environment } from "../cli/Restart.ts"
import type { Stage } from "../predictive/Contract.ts"

/** Capability that can be consumed only by the monitored build child.
 * @category models
 * @since 1.0.0
 */
export interface CachePipe {
  readonly command: readonly [string, ...Array<string>]
  readonly payload: () => string
}

/** Select an existing host connection. Generic tokens have no implicit destination.
 * @throws {never}
 * @category selection
 * @since 1.0.0
 */
export const eligible = (
  environment: Environment,
  stage: Stage,
  disabled: boolean,
  node: string
): boolean =>
  !(
    stage !== "local" || disabled || node === "smthrs" ||
    [
      "CI",
      "GITHUB_ACTIONS",
      "GITHUB_EVENT_NAME",
      "GITHUB_REF",
      "SMITHERS_AGENT",
      "SMTHRS_AGENT_FAKE",
      "SMITHERS_DELEGATE_ACT"
    ].some((key) => environment[key] !== undefined) ||
    environment["SMITHERS_CACHE_NAMESPACE"]?.trim() ||
    environment["SMITHERS_CACHE_DISCOVERY"] === "0"
  )

/** Select an existing host connection.
 * @throws {never}
 * @category selection
 * @since 1.0.0
 */
export const cachePipe = (
  environment: Environment,
  stage: Stage,
  disabled: boolean,
  node: string,
  starter = smthrsWithToken
): CachePipe | undefined => {
  if (!eligible(environment, stage, disabled, node)) return undefined
  const url = environment["SMITHERS_CACHE_URL"]?.trim() ||
    (environment["SMITHERS_CACHE_DISCOVERY"] === "1" ? "https://build.smithers.sh" : undefined)
  if (!url || url.length > 4096) return undefined
  const reader = environment["SMITHERS_CACHE_READ_TOKEN"]
  const writer = environment["SMITHERS_CACHE_WRITE_TOKEN"]
  const legacy = environment["SMITHERS_CACHE_TOKEN"]
  // A partial split is intentional. Never resurrect a legacy writer for a reader.
  const split = reader !== undefined || writer !== undefined
  const read = split ? reader || writer : legacy
  const write = split ? writer : legacy
  if (!read?.trim() || read.length > 4096 || (write?.length ?? 0) > 4096) return undefined
  const command = starter(undefined, node)
  if (!command) return undefined
  return { command, payload: () => JSON.stringify({ url, read, write }) }
}

/** Only a canonical GitHub origin can select the signed-in account route.
 * Credentials, ports, aliases, additional segments and URL parameters fail closed.
 * @category selection
 * @throws {never}
 * @since 1.0.0
 */
export const githubRepository = (remote: string): string | undefined => {
  const match =
    /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}?)\/?$/i
      .exec(remote.trim())
  return match?.[1]?.replace(/\.git$/i, "").toLowerCase()
}
