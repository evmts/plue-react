/**
 * Node-specific process observation helpers.
 * @since 1.0.0
 */

/**
 * Process table readers use only the system path.
 *
 * @category constants
 * @since 1.0.0
 */
export const launcherEnvironment = { PATH: "/usr/bin:/bin" } as const

/**
 * Host platform for selecting the native process table.
 * @throws {never}
 * @category accessors
 * @since 1.0.0
 */
export const thisHost = (): string => process.platform

/**
 * Signal a verified process without launching a separate kill program. The process may already have exited.
 * @throws {never}
 * @category running
 * @since 0.1.0
 */
export const killProcess = (pid: number): void => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // The process disappeared or the kernel denied the signal.
  }
}
