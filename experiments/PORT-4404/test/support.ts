import type { Jj, JjFailure } from "@smthrs/jj"
import type { PlatformError } from "effect/PlatformError"
import * as Effect from "effect/Effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as EmbeddedJj from "../src/EmbeddedJj.ts"

/** A new directory under `TMPDIR`. Nothing here deletes one. */
export const fresh = (name: string): string => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), `${name}-`)))

/** Writes a file, making its directories; `{ link }` makes a symbolic link. */
export const put = (root: string, path: string, content: string | Buffer | { readonly link: string }, mode = 0o644) => {
  const file = join(root, path)
  fs.mkdirSync(dirname(file), { recursive: true })
  if (typeof content === "object" && "link" in content) return fs.symlinkSync(content.link, file)
  if (fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined) fs.unlinkSync(file)
  fs.writeFileSync(file, content, { mode })
}

/** Waits until a restore in `root` has written down what it is about to do, which is just before its first change. */
export const begun = async (root: string): Promise<void> => {
  while (!pending(root)) await new Promise((resolve) => setImmediate(resolve))
}
export const pending = (root: string): boolean =>
  fs.readdirSync(join(root, ".flows/snapshots")).some((name) => name.startsWith("pending-") && name.endsWith(".json"))

/** Everything under `root` as `path: kind:content`, without Smithers' own directory. */
export const tree = (root: string, skip: ReadonlyArray<string> = [".flows"]): Record<string, string> => {
  const found: Record<string, string> = {}
  const visit = (prefix: string): void => {
    for (const entry of fs.readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name, file = join(root, path)
      if (skip.includes(path)) continue
      if (entry.isDirectory()) visit(`${path}/`)
      else if (entry.isSymbolicLink()) found[path] = `link:${fs.readlinkSync(file)}`
      else {
        const executable = (fs.statSync(file).mode & 0o100) !== 0 ? "x" : "-"
        found[path] = `${executable}:${createHash("sha1").update(fs.readFileSync(file)).digest("hex")}`
      }
    }
  }
  visit("")
  return found
}

type Failure = JjFailure | PlatformError

/** The paths two trees disagree on, which reads better in a failure than two trees. */
export const differing = (a: Record<string, string>, b: Record<string, string>): Array<string> =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((path) => a[path] !== b[path]).slice(0, 5)

export const run = <A>(effect: Effect.Effect<A, Failure>): Promise<A> => Effect.runPromise(effect)
/** The error an operation fails with; an unexpected success throws. */
export const refusal = (effect: Effect.Effect<unknown, Failure>): Promise<Failure> =>
  Effect.runPromise(Effect.flip(effect))
export const open = (root: string): Required<Jj> => EmbeddedJj.make({ root }) as Required<Jj>
