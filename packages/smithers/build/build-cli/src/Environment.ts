/**
 * Explicit access to the build host's process environment.
 *
 * @since 0.1.0
 */

import * as Data from "effect/Data"
import * as NodePath from "node:path"

/**
 * Reads the ambient process environment by deliberate host choice.
 *
 * Using this gives up a caller-scoped, hermetic environment. Keep it at host
 * tool-discovery boundaries; execution paths with a configured environment
 * pass that value instead.
 *
 * @category accessors
 * @since 0.1.0
 */
export const ambientEnvironment = (): Readonly<Record<string, string | undefined>> => process.env

/**
 * Resolves relative `PATH` entries against the launch directory and drops
 * empty ones, in place.
 *
 * Launchers such as `pnpm exec` prepend `./node_modules/.bin`. Action-backed
 * targets refuse a relative lookup directory because package-directory probes
 * could select other executable bytes, so the process entry fixes each entry
 * to the directory the command was started in. Absolute entries, their order,
 * and a missing `PATH` stay unchanged.
 *
 * @category mutations
 * @since 1.0.0
 */
export const anchorSearchPath = (env: Record<string, string | undefined>, cwd: string): void => {
  const searchPath = env["PATH"]
  if (searchPath === undefined) return
  const entries = searchPath.split(NodePath.delimiter)
  if (entries.every((entry) => NodePath.isAbsolute(entry))) return
  env["PATH"] = entries
    .filter((entry) => entry !== "")
    .map((entry) => NodePath.isAbsolute(entry) ? entry : NodePath.resolve(cwd, entry))
    .join(NodePath.delimiter)
}

class InvalidCacheConnection
  extends Data.TaggedError("smithers-build/InvalidCacheConnection")<{ readonly message: string }>
{}

/** An invocation's split credentials. No serializable field holds a token.
 * @category models
 * @since 1.0.0
 */
export interface CacheHost {
  readonly peer: boolean
  readonly loginRepo?: string | undefined
  readonly read: () => string | undefined
  readonly write: () => string | undefined
}

/** Capture the host binding before any workspace module is imported.
 * @category mutations
 * @since 1.0.0
 */
export const takeCache = (env: Record<string, string | undefined>) => {
  const cacheToken = env["SMITHERS_CACHE_TOKEN"]
  const cacheUrl = env["SMITHERS_CACHE_URL"]
  const read = env["SMITHERS_CACHE_READ_TOKEN"]
  const write = env["SMITHERS_CACHE_WRITE_TOKEN"]
  const packet = env["SMITHERS_CACHE_PEER"]
  const cacheLogin = [cacheUrl, cacheToken, read, write, packet].every((value) => value === undefined)
    ? env["SMITHERS_CACHE_LOGIN"]
    : undefined
  for (
    const name of [
      "SMITHERS_CACHE_TOKEN",
      "SMITHERS_CACHE_URL",
      "SMITHERS_CACHE_READ_TOKEN",
      "SMITHERS_CACHE_WRITE_TOKEN",
      "SMITHERS_CACHE_LOGIN",
      "SMITHERS_CACHE_PEER"
    ]
  ) delete env[name]
  if (packet !== undefined) {
    // The handoff is sent over stdin by smithers-ci. Never include parser diagnostics,
    // even on malformed packets. Only the host, never the workspace, can set this URL.
    try {
      if (packet.length <= 81920) {
        const value: unknown = JSON.parse(packet)
        if (typeof value === "object" && value !== null && "url" in value && "read" in value) {
          const writer = "write" in value ? value.write : undefined
          const reader = value.read
          if (
            typeof value.url === "string" && value.url.trim() !== "" &&
            typeof reader === "string" && reader.trim() !== "" &&
            (writer === undefined || typeof writer === "string")
          ) {
            return {
              cacheLogin: undefined,
              cacheUrl: value.url,
              cacheHost: { peer: true, read: () => reader, write: () => writer }
            }
          }
        }
      }
    } catch {
      // A syntax error may echo the packet.
    }
    throw new InvalidCacheConnection({ message: "Invalid cache connection" })
  }
  return { cacheLogin, cacheUrl, cacheToken, cacheHost: { peer: false, read: () => read, write: () => write } }
}
