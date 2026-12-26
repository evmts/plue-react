/**
 * A step's private copy of the tree: reads come from one immutable snapshot,
 * writes stay here until the step ends. Dropping the draft undoes the step.
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { type Kind, type Result, type Stat, type Volume, VolumeError } from "./Volume.ts"

/** A file's bytes: held here, or a stored blob of `size` bytes. */
export type Content = { readonly bytes: Uint8Array } | { readonly blob: number; readonly size: number }

export interface Node {
  readonly kind: Kind
  readonly mode: number
  readonly mtime: number
  readonly content: Content
  /** Where a link points. */
  readonly target: string
}

/** The immutable tree a draft starts from. */
export interface Snapshot<E = never> {
  /** What `path` holds, and `version`, which changes whenever that does. */
  readonly lookup: (path: string) => Effect.Effect<{ readonly node: Node; readonly version: number } | undefined, E>
  readonly list: (path: string) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly kind: Kind }>, E>
  readonly read: (blob: number, offset: number, length: number) => Effect.Effect<Uint8Array, E>
}

export interface Draft extends Volume {
  /** Every path this draft changed; `undefined` where it left nothing. */
  readonly changes: ReadonlyMap<string, Node | undefined>
  /** The version of every path it looked at, or `undefined` where nothing was. */
  readonly observed: ReadonlyMap<string, number | undefined>
}

const none: Content = { bytes: new Uint8Array(0) }
const root: Node = { kind: "dir", mode: 0o755, mtime: 0, content: none, target: "" }

export const sizeOf = (content: Content): number => "bytes" in content ? content.bytes.length : content.size

export const parentOf = (path: string): string => path.slice(0, Math.max(1, path.lastIndexOf("/")))
export const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1)
const join = (parent: string, name: string): string => parent === "/" ? `/${name}` : `${parent}/${name}`
const segments = (path: string): Array<string> => path.split("/").filter((part) => part !== "" && part !== ".")

const fail = (code: string, path: string) => Effect.fail(new VolumeError(code, path))

/** Starts a draft on `snapshot`. */
export const make = <E>(snapshot: Snapshot<E>): Draft => {
  const changes = new Map<string, Node | undefined>()
  const observed = new Map<string, number | undefined>()
  const seen = new Map<string, Node | undefined>()

  // A snapshot that cannot be read is a broken store, not an answer about a path.
  const lookup = (path: string): Effect.Effect<Node | undefined> =>
    Effect.suspend(() => {
      if (path === "/") return Effect.succeed(root)
      if (changes.has(path)) return Effect.succeed(changes.get(path))
      if (seen.has(path)) return Effect.succeed(seen.get(path))
      return Effect.map(Effect.orDie(snapshot.lookup(path)), (found) => {
        observed.set(path, found?.version)
        seen.set(path, found?.node)
        return found?.node
      })
    })

  /** Walks `path` from the root, through links; the final link too when `follow`. The last name may be missing. */
  const resolve = (path: string, follow: boolean): Result<{ readonly path: string; readonly node: Node | undefined }> =>
    Effect.gen(function*() {
      const pending = segments(path).reverse()
      const trailing = path.length > 1 && path.endsWith("/")
      let at = "/"
      let links = 0
      let node: Node | undefined = root
      while (pending.length > 0) {
        const part = pending.pop()!
        if (node === undefined) return yield* fail("ENOENT", path)
        if (node.kind !== "dir") return yield* fail("ENOTDIR", path)
        if (part === "..") {
          at = parentOf(at)
          node = yield* lookup(at)
          continue
        }
        const next = join(at, part)
        node = yield* lookup(next)
        if (node?.kind === "link" && (follow || pending.length > 0 || trailing)) {
          if (++links > 40) return yield* fail("ELOOP", path)
          pending.push(...segments(node.target).reverse())
          if (node.target.startsWith("/")) at = "/"
          node = at === "/" ? root : yield* lookup(at)
          continue
        }
        at = next
      }
      if (trailing && node !== undefined && node.kind !== "dir") return yield* fail("ENOTDIR", path)
      return { path: at, node }
    })

  const existing = (path: string, follow: boolean) =>
    Effect.flatMap(resolve(path, follow), (found) =>
      found.node === undefined
        ? fail("ENOENT", path)
        : Effect.succeed({ path: found.path, node: found.node }))

  const put = (path: string, node: Omit<Node, "mtime" | "target"> & Partial<Node>) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      changes.set(path, { mtime: now, target: "", ...node })
    })

  const childrenOf = (path: string) =>
    Effect.map(Effect.orDie(snapshot.list(path)), (stored) => {
      const kinds = new Map(stored.map(({ kind, name }) => [name, kind]))
      for (const [changed, node] of changes) {
        if (changed === "/" || parentOf(changed) !== path) continue
        if (node === undefined) kinds.delete(nameOf(changed))
        else kinds.set(nameOf(changed), node.kind)
      }
      return Array.from(kinds, ([name, kind]) => ({ name, kind })).sort((a, b) => a.name < b.name ? -1 : 1)
    })

  /** `path` and everything under it, parents first. */
  const subtree = (path: string, node: Node): Effect.Effect<Array<readonly [string, Node]>> =>
    Effect.gen(function*() {
      const found: Array<readonly [string, Node]> = [[path, node]]
      for (let i = 0; i < found.length; i++) {
        const [at, { kind }] = found[i]!
        if (kind !== "dir") continue
        for (const { name } of yield* childrenOf(at)) {
          const child = join(at, name)
          const childNode = yield* lookup(child)
          if (childNode !== undefined) found.push([child, childNode])
        }
      }
      return found
    })

  const bytesOf = (content: Content, offset = 0, length = Infinity): Effect.Effect<Uint8Array> => {
    const end = Math.min(sizeOf(content), offset + length)
    if (end <= offset) return Effect.succeed(new Uint8Array(0))
    return "bytes" in content
      ? Effect.sync(() => content.bytes.slice(offset, end))
      : Effect.orDie(snapshot.read(content.blob, offset, end - offset))
  }

  const fileAt = (path: string) =>
    Effect.flatMap(existing(path, true), (found) => found.node.kind === "dir" ? fail("EISDIR", path) : Effect.succeed(found))

  const makeDirectory: Volume["makeDirectory"] = (path, recursive, mode = 0o755) =>
    Effect.gen(function*() {
      if (!recursive) {
        const found = yield* resolve(path, false)
        if (found.node !== undefined) return yield* fail("EEXIST", path)
        return yield* put(found.path, { kind: "dir", mode, content: none })
      }
      const parts = segments(path)
      let at = "/"
      for (const [index, part] of parts.entries()) {
        const named = yield* resolve(join(at, part), false)
        // A link to nowhere is in the way; it does not say where to make the directory.
        const found = named.node?.kind === "link" ? yield* resolve(named.path, true) : named
        if (named.node === undefined) yield* put(found.path, { kind: "dir", mode, content: none })
        else if (found.node?.kind !== "dir") {
          return yield* fail(index < parts.length - 1 ? "ENOTDIR" : found.node === undefined ? "ENOENT" : "EEXIST", path)
        }
        at = found.path
      }
    })

  return {
    changes,
    observed,
    stat: (path, follow) =>
      Effect.map(existing(path, follow), ({ node }): Stat => ({
        kind: node.kind,
        mode: node.mode,
        mtime: node.mtime,
        size: node.kind === "link" ? new TextEncoder().encode(node.target).length : sizeOf(node.content)
      })),
    read: (path, offset, length) => Effect.flatMap(fileAt(path), ({ node }) => bytesOf(node.content, offset, length)),
    list: (path) =>
      Effect.flatMap(existing(path, true), (found) =>
        found.node.kind === "dir" ? childrenOf(found.path) : fail("ENOTDIR", path)),
    readLink: (path) =>
      Effect.flatMap(existing(path, false), ({ node }) =>
        node.kind === "link" ? Effect.succeed(node.target) : fail("EINVAL", path)),
    realPath: (path) => Effect.map(existing(path, true), (found) => found.path),
    write: (path, bytes, flag, mode = 0o644) =>
      Effect.gen(function*() {
        const exclusive = flag.includes("x")
        const found = yield* resolve(path, !exclusive)
        if (found.node === undefined) {
          if (flag.startsWith("r")) return yield* fail("ENOENT", path)
          if (path.endsWith("/")) return yield* fail("EISDIR", path)
          return yield* put(found.path, { kind: "file", mode, content: { bytes } })
        }
        if (exclusive) return yield* fail("EEXIST", path)
        if (found.node.kind === "dir") return yield* fail("EISDIR", path)
        let next = bytes
        if (flag.startsWith("a") || flag === "r+") {
          const before = yield* bytesOf(found.node.content)
          const at = flag.startsWith("a") ? before.length : 0
          next = new Uint8Array(Math.max(before.length, at + bytes.length))
          next.set(before)
          next.set(bytes, at)
        }
        return yield* put(found.path, { kind: "file", mode: found.node.mode, content: { bytes: next } })
      }),
    truncate: (path, length) =>
      Effect.gen(function*() {
        const found = yield* fileAt(path)
        const bytes = new Uint8Array(length)
        bytes.set(yield* bytesOf(found.node.content, 0, length))
        return yield* put(found.path, { kind: "file", mode: found.node.mode, content: { bytes } })
      }),
    makeDirectory,
    symlink: (target, path) =>
      Effect.flatMap(resolve(path, false), (found) =>
        found.node === undefined
          ? put(found.path, { kind: "link", mode: 0o777, content: none, target })
          : fail("EEXIST", path)),
    remove: (path, recursive, force) =>
      Effect.gen(function*() {
        const found = yield* resolve(path, false).pipe(
          Effect.catch((error) =>
            force && error.code === "ENOENT" ? Effect.succeed({ path, node: undefined }) : Effect.fail(error)
          )
        )
        if (found.node === undefined) return yield* (force ? Effect.void : fail("ENOENT", path))
        if (found.path === "/") return yield* fail("EBUSY", path)
        if (found.node.kind === "dir" && !recursive) return yield* fail("ERR_FS_EISDIR", path)
        for (const [at] of yield* subtree(found.path, found.node)) changes.set(at, undefined)
      }),
    rename: (from, to) =>
      Effect.gen(function*() {
        const found = yield* resolve(from, false)
        const target = yield* resolve(to, false)
        if (found.node === undefined) return yield* fail("ENOENT", from)
        const source = { path: found.path, node: found.node }
        if (source.path === target.path) return
        if (source.path === "/" || target.path === "/") return yield* fail("EBUSY", from)
        if (target.path.startsWith(`${source.path}/`)) return yield* fail("EINVAL", from)
        if (source.path.startsWith(`${target.path}/`)) return yield* fail("ENOTEMPTY", from)
        if (target.node !== undefined) {
          if (source.node.kind === "dir" && target.node.kind !== "dir") return yield* fail("ENOTDIR", from)
          if (source.node.kind !== "dir" && target.node.kind === "dir") return yield* fail("EISDIR", from)
          if (target.node.kind === "dir" && (yield* childrenOf(target.path)).length > 0) {
            return yield* fail("ENOTEMPTY", from)
          }
        }
        for (const [at, node] of yield* subtree(source.path, source.node)) {
          changes.set(at, undefined)
          const moved = target.path + at.slice(source.path.length)
          yield* lookup(moved)
          changes.set(moved, node)
        }
      }),
    copy: (from, to, recursive) =>
      Effect.gen(function*() {
        const source = yield* existing(from, true)
        if (source.node.kind === "dir" && !recursive) return yield* fail("EISDIR", from)
        const target = yield* resolve(to, true)
        if (source.path === target.path && source.node.kind !== "dir") return
        if (source.path === target.path || target.path.startsWith(`${source.path}/`)) return yield* fail("EINVAL", from)
        if (target.node !== undefined && (target.node.kind === "dir") !== (source.node.kind === "dir")) {
          return yield* fail(target.node.kind === "dir" ? "EISDIR" : "ENOTDIR", to)
        }
        // The bytes are shared, never copied: a copy costs one row whatever the file's size.
        for (const [at, node] of yield* subtree(source.path, source.node)) {
          const copied = target.path + at.slice(source.path.length)
          const before = yield* lookup(copied)
          if (before?.kind === "dir" && node.kind === "dir") continue
          yield* put(copied, { kind: node.kind, mode: node.mode, content: node.content, target: node.target })
        }
      }),
    chmod: (path, mode) =>
      Effect.map(existing(path, true), (found) => {
        changes.set(found.path, { ...found.node, mode })
      }),
    utimes: (path, mtime) =>
      Effect.map(existing(path, true), (found) => {
        changes.set(found.path, { ...found.node, mtime })
      })
  }
}
