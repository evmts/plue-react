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
    // With -uall, a directory entry can represent a dirty gitlink. Its
    // mode and porcelain status cannot identify edits inside the checkout.
    if (info?.isDirectory()) throw new Error("Cannot verify a changed submodule or directory")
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
      workers: { type: "string" },
      "no-cache": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" }
    }
  }).values

/**
 * Keep rerun order, falling back to the final result for single-attempt receipts.
 * @category verification
 * @since 1.0.0
 * @throws {never}
 */
export const attemptOutcomes = (
  attempts: ReadonlyArray<{ readonly passed: boolean }> | undefined,
  passed: boolean
): Array<boolean> =>
  attempts !== undefined && attempts.length > 0 ? attempts.map((attempt) => attempt.passed) : [passed]

/**
 * Preserve a complete UTF-8 prefix within the runner's first 100 labels.
 * @category verification
 * @since 1.0.0
 * @throws {never}
 */
export const packPriorityEnv = (ordered: ReadonlyArray<string>, limitBytes = 16000): string => {
  const kept: Array<string> = []
  let bytes = 0
  for (const label of ordered.slice(0, 100)) {
    const next = bytes + Buffer.byteLength(label) + (kept.length === 0 ? 0 : 1)
    if (next >= limitBytes) break
    kept.push(label)
    bytes = next
  }
  return kept.join("\n")
}

/**
 * Whether validated exact labels fit safely on one command line without risking platform argv limits.
 * @category verification
 * @since 1.0.0
 * @throws {never}
 */
export const canPassLabels = (
  labels: ReadonlyArray<string>,
  maxCount = 256,
  maxBytes = 16000
): boolean => {
  if (labels.length === 0 || labels.length > maxCount) return false
  let bytes = 0
  for (const label of labels) {
    bytes += Buffer.byteLength(label) + 1
    if (bytes > maxBytes) return false
  }
  return true
}

/** Runtime identity for reproducing a local failure.
 * @category verification
 * @since 1.0.0
 */
export const runtimeIdentity = () => [process.platform, process.arch, process.version].join("/")
