/**
 * TypeScript project invalidation. Record positive reads, failed resolution
 * probes and the directories enumerated by config globs. Only file content
 * reads hash bytes. Looking up a name does not depend on its contents.
 *
 * @since 1.0.0
 * @private
 */

import * as Schema from "effect/Schema"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { containedRelative } from "./Path.ts"
import { byCodeUnit, posix, sha256Hex } from "./Text.ts"

/**
 * Stored compiler observation with a workspace-relative path and digest.
 *
 * @since 1.0.0
 * @private
 */
export const Input = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["read", "probe", "list"]),
  digest: Schema.String
})

/**
 * One file, lookup or directory observation.
 *
 * @since 1.0.0
 * @private
 */
export type Input = typeof Input.Type

const absent = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")

const fingerprint = (root: string, path: string, kind: Input["kind"]): string | undefined => {
  const absolute = Path.resolve(root, path)
  if (containedRelative(root, absolute) === undefined) return undefined
  try {
    const real = Fs.realpathSync(absolute)
    const relative = containedRelative(root, real)
    if (relative === undefined) return undefined
    const stat = Fs.statSync(real)
    const type = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : undefined
    if (type === undefined) return undefined
    let payload = ""
    if (kind === "read" && type === "file") {
      if (stat.size > 8 * 1024 * 1024) return undefined
      payload = sha256Hex(Fs.readFileSync(real))
    }
    if (kind === "list" && type === "dir") {
      const children = Fs.readdirSync(real, { withFileTypes: true })
      // A symlink's kind may change without any change to the listing.
      if (children.some((child) => child.isSymbolicLink())) return undefined
      payload = JSON.stringify(
        children.map((child) => [child.name, child.isDirectory() ? "dir" : child.isFile() ? "file" : "other"]).sort((
          a,
          b
        ) => byCodeUnit(a[0]!, b[0]!))
      )
    }
    return sha256Hex(JSON.stringify([posix(relative), type, payload]))
  } catch (error) {
    return absent(error) ? "missing" : undefined
  }
}

/**
 * Validates a recorded set without invoking TypeScript.
 *
 * @since 1.0.0
 * @private
 */
export const unchanged = (root: string, inputs: ReadonlyArray<Input>): boolean =>
  inputs.length > 0 && inputs.every((input) => fingerprint(root, input.path, input.kind) === input.digest)

/**
 * Collects observations during a single compiler pass. Unverifiable inputs disable publication.
 *
 * @since 1.0.0
 * @private
 */
export const record = (root: string) => {
  const inputs = new Map<string, Input>()
  let complete = true
  const observe = (absolute: string, kind: Input["kind"]): void => {
    const rel = containedRelative(root, Path.resolve(absolute))
    if (rel === undefined) {
      complete = false
      return
    }
    const path = posix(rel)
    const key = kind + "\0" + path
    if (!complete || inputs.has(key)) return
    const digest = fingerprint(root, path, kind)
    if (digest === undefined) complete = false
    else inputs.set(key, { path, kind, digest })
  }
  return { observe, snapshot: () => complete ? [...inputs.values()] : [] }
}
