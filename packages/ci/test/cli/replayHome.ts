import { mkdtempSync, rmSync } from "node:fs"
import { userInfo } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * In a confined Smithers run the account and HOME both point to /smthrs/home.
 * A nested replay therefore masks /home/runner as another user's home, even
 * when the CLI itself lives there. Give just this test invocation a private
 * home in the runner's disposable workspace layer. The replay still masks
 * the outer home and restores only its normal tool paths.
 */
export const needsReplayHome = (root: string, home: string | undefined, account: string): boolean =>
  home === "/smthrs/home" && account === home && root.startsWith("/home/")

export default function setup() {
  const root = dirname(fileURLToPath(new URL("../../vitest.part-cli.config.ts", import.meta.url)))
  const previous = process.env.HOME
  if (process.platform !== "linux" || !needsReplayHome(root, previous, userInfo().homedir)) return
  const home = mkdtempSync(join(root, "node_modules", ".replay-home-"))
  process.env.HOME = home
  return () => {
    process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}
