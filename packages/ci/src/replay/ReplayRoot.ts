/**
 * Select the replay directory once so the planner and the process creating
 * the private checkout agree even if TMPDIR changes during a replay.
 *
 * @since 1.0.0
 */

import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute } from "node:path"

/**
 * The original short root for process supervision on macOS.
 * @category constants
 * @since 1.0.0
 */
export const socketRoot = { directory: "/private/tmp", prefix: "smithers-ci-replay-" }
const short = "sci-"
const maxVolumeBytes = Buffer.byteLength(socketRoot.directory + socketRoot.prefix) - Buffer.byteLength(short)

/**
 * Keep disk recovery instructions in sync with the planner socket limit.
 * @throws {never}
 * @category rendering
 * @since 1.0.0
 */
export const scratchAdvice = (platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin"
    ? `. On macOS use a writable folder under /Volumes/ whose resolved path is at most ${maxVolumeBytes} bytes`
    : ""

/**
 * A macOS planner socket fits under the original root. A short prefix lets a
 * mounted scratch volume fit the same byte budget after resolving symlinks.
 *
 * @throws {never}
 * @category resolution
 * @since 1.0.0
 */
export const macReplayRoot = (
  platform: NodeJS.Platform,
  temp: string,
  resolve: (path: string) => string = realpathSync
) => {
  if (platform !== "darwin" || !isAbsolute(temp)) return socketRoot
  try {
    const directory = resolve(temp)
    if (directory.startsWith("/Volumes/") && Buffer.byteLength(directory) <= maxVolumeBytes) {
      return { directory, prefix: short }
    }
  } catch {
    // An unavailable volume must not prevent importing the CLI.
  }
  return socketRoot
}

/**
 * Only the selected root's mkdtemp children may contain a planner lease.
 * @throws {never}
 * @category resolution
 * @since 1.0.0
 */
export const isPlannerLease = (path: string, root: typeof socketRoot): boolean => {
  const prefix = root.directory + "/" + root.prefix
  return path.startsWith(prefix) && /^[a-zA-Z0-9]{6}\/planner-machines$/.test(path.slice(prefix.length))
}

/**
 * The socket-safe base shared by the macOS replay and its planner.
 * @category constants
 * @since 1.0.0
 */
export const macRoot = macReplayRoot(process.platform, tmpdir())
