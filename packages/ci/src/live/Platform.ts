/**
 * Node adapters for checkout identity and command line parsing.
 * @since 1.0.0
 */

import { createHash } from "node:crypto"
import { createReadStream, lstatSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

/**
 * Git status alone misses a second edit to an already modified file.
 * Read changed files only, in bounded chunks, without following symlinks.
 * @category verification
 * @since 1.0.0
 */
export async function fingerprint(root: string, status: string): Promise<string> {
  const hash = createHash("sha256").update(status)
  for (const entry of status.split("\0")) {
    if (!entry) continue
    const path = join(root, entry.slice(3))
    const info = lstatSync(path, { throwIfNoEntry: false })
    hash.update("\0" + (info?.mode ?? "absent") + "\0")
    if (info?.isSymbolicLink()) hash.update(readlinkSync(path, "buffer"))
    else if (info?.isFile()) {
      const file = createHash("sha256")
      for await (const chunk of createReadStream(path)) file.update(chunk)
      hash.update(file.digest())
    }
  }
  return hash.digest("hex")
}

/** Read the operating system used for the check.
 * @category configuration
 * @since 1.0.0
 */
export const platform = () => process.platform

/** Parse flags with the same strict rules as the Node launcher.
 * @category commands
 * @since 1.0.0
 */
export const parse = (args: ReadonlyArray<string>) =>
  parseArgs({
    args: [...args],
    options: {
      base: { type: "string" },
      jobs: { type: "string" },
      fast: { type: "boolean" },
      predict: { type: "boolean" },
      shadow: { type: "boolean" },
      stage: { type: "string" },
      remote: { type: "string" },
      "no-cache": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" }
    }
  }).values
