/**
 * Successful Node checks shared by the targets of one execution.
 *
 * @since 1.0.0
 */

import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { accessSync, constants, statSync } from "node:fs"

/**
 * A package execution owns the set. Direct target runs retain their own probe.
 *
 * @category services
 * @since 1.0.0
 */
export const Verified = Context.Reference<Set<string> | undefined>("@smthrs/build-cli/VerifiedNode", {
  defaultValue: () => undefined
})

/**
 * Limit reuse to Node hosts where procfs identifies the running image.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (platform = process.platform, versions = process.versions): Set<string> | undefined =>
  platform === "linux" && versions["bun"] === undefined && versions["electron"] === undefined
    ? new Set<string>()
    : undefined

// Only reuse a check of the running Linux interpreter itself. A wrapper can
// depend on arbitrary files in cwd. Resolve PATH again even on a hit, stopping
// at the first candidate and preserving symlink/.. traversal as exec does.
const runningNode = (path: string, current: string): boolean => {
  try {
    const running = statSync(current, { bigint: true })
    for (const directory of path.split(":")) {
      if (!directory.startsWith("/")) return false
      const candidate = directory + "/node"
      const file = statSync(candidate, { bigint: true, throwIfNoEntry: false })
      if (file === undefined) continue
      accessSync(candidate, constants.X_OK)
      return file.dev === running.dev && file.ino === running.ino
    }
  } catch {
    // A missing procfs or ambiguous lookup must still take the real probe.
  }
  return false
}

/**
 * Keep only a completed, successful check for this exact requirement.
 * Recheck identity after the child exits. Neither failures nor interruption
 * affect the next attempt, and concurrent cold probes remain independent.
 *
 * @category execution
 * @since 1.0.0
 */
export const verify = <E, R>(
  probe: Effect.Effect<string, E, R>,
  requirement: string,
  path: string | undefined,
  current = "/proc/self/exe"
): Effect.Effect<string, E, R> =>
  Effect.flatMap(Verified, (verified) => {
    if (verified === undefined || path === undefined || !runningNode(path, current)) return probe
    if (verified.has(requirement)) return Effect.succeed(process.versions.node)
    return Effect.tap(probe, (version) =>
      Effect.sync(() => {
        if (version === process.versions.node && runningNode(path, current)) verified.add(requirement)
      }))
  })
