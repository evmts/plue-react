/** Wait for an observable change in file status time on the fixture volume. */
import * as Fs from "node:fs/promises"
import { dirname, join } from "node:path"
import { expect } from "vitest"

/**
 * The digest fixtures simulate a later invocation by advancing the index clock.
 * Let the real filesystem advance too. A fixed delay can still fall inside one
 * HFS+ timestamp tick. Probe a sibling without touching the file under test.
 */
export const waitForStatusTick = async (path: string): Promise<void> => {
  const { ctimeNs } = await Fs.stat(path, { bigint: true })
  const scratch = await Fs.mkdtemp(join(dirname(path), ".status-tick-"))
  const probe = join(scratch, "probe")
  try {
    await expect.poll(async () => {
      await Fs.appendFile(probe, "x")
      return (await Fs.stat(probe, { bigint: true })).ctimeNs
    }, { interval: 20, timeout: 5_000 }).toBeGreaterThan(ctimeNs)
  } finally {
    await Fs.rm(scratch, { recursive: true, force: true })
  }
}
