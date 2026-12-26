/**
 * The other half of the best this stack can do: tabs reach the leader's ZenFS
 * mount through the candidate's tab protocol instead of each mounting the
 * store, so they see new files and can watch. The list of changes lives in the
 * leader's memory, and there is no history to rewind to.
 */
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type { PlatformError } from "effect/PlatformError"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import type { Change, Commit } from "../../src/Store.ts"
import { type Kind, type Result, type Volume, VolumeError } from "../../src/Volume.ts"
import type { Service } from "../../src/Workspace.ts"

const kinds: Readonly<Record<string, Kind>> = { File: "file", Directory: "dir", SymbolicLink: "link" }
const codes: Readonly<Record<string, string>> = {
  NotFound: "ENOENT",
  AlreadyExists: "EEXIST",
  PermissionDenied: "EACCES",
  BadResource: "ENOTDIR",
  InvalidData: "EINVAL"
}

export const make = Effect.fnUntraced(function*(fs: FileSystem.FileSystem) {
  const commits: Array<Commit> = []
  const published = yield* PubSub.unbounded<Commit>()
  const notify = (label: string, changes: ReadonlyArray<Change>) =>
    Effect.suspend(() => {
      const commit = { seq: commits.length + 1, key: "", label, at: Date.now(), result: "null", changes }
      commits.push(commit)
      return PubSub.publish(published, commit)
    })
  const on = <A>(effect: Effect.Effect<A, PlatformError>): Result<A> =>
    Effect.mapError(effect, (error) =>
      new VolumeError(codes[error.reason._tag] ?? "EIO", String("pathOrDescriptor" in error.reason ? error.reason.pathOrDescriptor : "")))
  /** Runs one change and tells every tab what it did to `path`. */
  const changing = (path: string, effect: Effect.Effect<unknown, PlatformError>): Result<void> =>
    on(Effect.gen(function*() {
      const existed = yield* fs.exists(path)
      yield* effect
      yield* notify("change", [[existed ? "update" : "create", path]])
    }))
  const refuse = (path: string) => Effect.fail(new VolumeError("ENOTSUP", path))
  const volume: Volume = {
    stat: (path, follow) =>
      on(Effect.map(follow ? fs.stat(path) : fs.lstat(path), (info) => ({
        kind: kinds[info.type]!,
        mode: info.mode & 0o7777,
        mtime: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
        size: Number(info.size)
      }))),
    read: (path, offset = 0, length = Infinity) =>
      Effect.map(on(fs.readFile(path)), (bytes) => bytes.slice(offset, offset + length)),
    list: (path) =>
      on(Effect.flatMap(fs.readDirectory(path), Effect.forEach((name) =>
        Effect.map(fs.lstat(`${path === "/" ? "" : path}/${name}`), (info) => ({ name, kind: kinds[info.type]! }))))),
    readLink: (path) => on(fs.readLink(path)),
    realPath: (path) => on(fs.realPath(path)),
    write: (path, bytes, flag, mode) =>
      changing(path, fs.writeFile(path, bytes, { flag: flag as FileSystem.OpenFlag, ...(mode === undefined ? {} : { mode }) })),
    truncate: (path) => refuse(path),
    makeDirectory: (path, recursive, mode) =>
      changing(path, fs.makeDirectory(path, { recursive, ...(mode === undefined ? {} : { mode }) })),
    symlink: (_, path) => refuse(path),
    remove: (path, recursive, force) =>
      on(Effect.andThen(fs.remove(path, { recursive, force }), notify("remove", [["remove", path]]))),
    rename: (from, to) =>
      on(Effect.andThen(fs.rename(from, to), notify("rename", [["remove", from], ["create", to]]))),
    copy: (_, to) => refuse(to),
    chmod: (path, mode) => changing(path, fs.chmod(path, mode)),
    utimes: (path) => refuse(path)
  }
  const service = {
    files: fs,
    at: (seq?: number) => seq === undefined ? Effect.succeed(volume) : refuse(`commit ${seq}`),
    change: (_key: string, _label: string, change: (volume: Volume) => Result<void>) => change(volume),
    log: (seq: number) => Effect.sync(() => commits.slice(seq)),
    commits: Stream.fromPubSub(published),
    rewind: (seq: number) => refuse(`commit ${seq}`),
    prune: () => Effect.void
  } as unknown as Service
  return { service, notify, volume }
})
