/**
 * The few operations a file tree needs, as plain data, and Effect's
 * `FileSystem` over them. A step's draft, the live workspace and a tab's remote
 * view are all a {@link Volume}, so one adapter serves all three.
 */
import * as ByteSize from "effect/ByteSize"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import * as Stream from "effect/Stream"

export type Kind = "file" | "dir" | "link"

/** What is known about one path. */
export interface Stat {
  readonly kind: Kind
  readonly mode: number
  readonly mtime: number
  readonly size: number
}

/** A refusal, by its errno and path: plain data, so it crosses a channel unchanged. */
export class VolumeError {
  readonly _tag = "VolumeError"
  readonly code: string
  readonly path: string
  constructor(code: string, path: string) {
    this.code = code
    this.path = path
  }
}

export type Result<A> = Effect.Effect<A, VolumeError>

export interface Volume {
  /** `follow: false` describes a final link itself. */
  readonly stat: (path: string, follow: boolean) => Result<Stat>
  /** The bytes from `offset`, at most `length` of them. */
  readonly read: (path: string, offset?: number, length?: number) => Result<Uint8Array>
  readonly list: (path: string) => Result<ReadonlyArray<{ readonly name: string; readonly kind: Kind }>>
  readonly readLink: (path: string) => Result<string>
  readonly realPath: (path: string) => Result<string>
  readonly write: (path: string, bytes: Uint8Array, flag: string, mode?: number) => Result<void>
  readonly truncate: (path: string, length: number) => Result<void>
  readonly makeDirectory: (path: string, recursive: boolean, mode?: number) => Result<void>
  readonly symlink: (target: string, path: string) => Result<void>
  readonly remove: (path: string, recursive: boolean, force: boolean) => Result<void>
  readonly rename: (from: string, to: string) => Result<void>
  readonly copy: (from: string, to: string, recursive: boolean) => Result<void>
  readonly chmod: (path: string, mode: number) => Result<void>
  readonly utimes: (path: string, mtime: number) => Result<void>
}

/** The operations that change a tree. */
export const mutations = [
  "write",
  "truncate",
  "makeDirectory",
  "symlink",
  "remove",
  "rename",
  "copy",
  "chmod",
  "utimes"
] as const satisfies ReadonlyArray<keyof Volume>

/** The operations that only read one. */
export const queries = ["stat", "read", "list", "readLink", "realPath"] as const satisfies ReadonlyArray<keyof Volume>

/** The same tags `@smthrs/platform-browser`'s adapter gives a backend's codes. */
const tags: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  EACCES: "PermissionDenied",
  EBUSY: "Busy",
  EEXIST: "AlreadyExists",
  EISDIR: "BadResource",
  ELOOP: "BadResource",
  ENOENT: "NotFound",
  ENOTDIR: "BadResource",
  EPERM: "PermissionDenied",
  ENOTSUP: "PermissionDenied"
}

export const platformError = (method: string) => (error: VolumeError): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: tags[error.code] ?? "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: error.path,
    description: `${error.code}: ${method} ${error.path}`,
    cause: error
  })

const types: Readonly<Record<Kind, FileSystem.File.Type>> = { file: "File", dir: "Directory", link: "SymbolicLink" }
const formats: Readonly<Record<Kind, number>> = { file: 0o100000, dir: 0o040000, link: 0o120000 }

const infoOf = (stat: Stat): FileSystem.File.Info => ({
  type: types[stat.kind],
  mtime: Option.some(new Date(stat.mtime)),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: formats[stat.kind] | stat.mode,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(stat.size),
  blksize: Option.none(),
  blocks: Option.none()
})

const millis = (time: Date | number): number => typeof time === "number" ? time * 1000 : time.getTime()

/** How a `FileSystem` watches, which only a live tree can. */
export type Watch = FileSystem.FileSystem["watch"]

/** Effect's `FileSystem` over `volume`. What no volume here serves is refused by name, as the package's adapter does. */
export const fileSystem = (volume: Volume, watch?: Watch): FileSystem.FileSystem => {
  const refuse = (method: string) => Effect.fail(platformError(method)(new VolumeError("ENOTSUP", method)))
  const on = <A>(method: string, result: Result<A>) => Effect.mapError(result, platformError(method))
  const decode = (method: string, bytes: Uint8Array, encoding?: string) =>
    Effect.try({
      try: () => new TextDecoder(encoding).decode(bytes),
      catch: (cause) =>
        PlatformError.badArgument({ module: "FileSystem", method, description: "invalid encoding", cause })
    })
  const walk = (path: string, prefix: string): Result<Array<string>> =>
    Effect.gen(function*() {
      const found: Array<string> = []
      for (const { kind, name } of yield* volume.list(path)) {
        found.push(prefix + name)
        if (kind === "dir") found.push(...yield* walk(`${path}/${name}`, `${prefix}${name}/`))
      }
      return found
    })
  const write = (method: string, path: string, bytes: Uint8Array, options?: { readonly flag?: string | undefined; readonly mode?: number | undefined }) =>
    on(method, volume.write(path, new Uint8Array(bytes), options?.flag ?? "w", options?.mode))
  return FileSystem.makeNoop({
    access: (path, options) =>
      Effect.flatMap(on("access", volume.stat(path, true)), ({ mode }) =>
        (options?.readable === true && (mode & 0o444) === 0) || (options?.writable === true && (mode & 0o222) === 0)
          ? Effect.fail(platformError("access")(new VolumeError("EACCES", path)))
          : Effect.void),
    chmod: (path, mode) => on("chmod", volume.chmod(path, mode & 0o7777)),
    chown: () => refuse("chown"),
    copy: (from, to) => on("copy", volume.copy(from, to, true)),
    copyFile: (from, to) => on("copyFile", volume.copy(from, to, false)),
    exists: (path) =>
      volume.stat(path, true).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          error.code === "ENOENT" ? Effect.succeed(false) : Effect.fail(platformError("exists")(error))
        )
      ),
    glob: () => refuse("glob"),
    link: () => refuse("link"),
    lstat: (path) => Effect.map(on("lstat", volume.stat(path, false)), infoOf),
    makeDirectory: (path, options) =>
      on("makeDirectory", volume.makeDirectory(path, options?.recursive === true, options?.mode)),
    makeTempDirectory: () => refuse("makeTempDirectory"),
    makeTempDirectoryScoped: () => refuse("makeTempDirectoryScoped"),
    makeTempFile: () => refuse("makeTempFile"),
    makeTempFileScoped: () => refuse("makeTempFileScoped"),
    open: () => refuse("open"),
    readDirectory: (path, options) =>
      on(
        "readDirectory",
        options?.recursive === true
          ? walk(path, "")
          : Effect.map(volume.list(path), (entries) => entries.map(({ name }) => name))
      ),
    readDirectoryEntries: (path) =>
      Effect.map(
        on("readDirectoryEntries", volume.list(path)),
        (entries) => entries.map(({ kind, name }) => ({ name, type: types[kind] }))
      ),
    readFile: (path) => on("readFile", volume.read(path)),
    readFileString: (path, encoding) =>
      Effect.flatMap(on("readFile", volume.read(path)), (bytes) => decode("readFileString", bytes, encoding)),
    readLink: (path) => on("readLink", volume.readLink(path)),
    realPath: (path) => on("realPath", volume.realPath(path)),
    remove: (path, options) => on("remove", volume.remove(path, options?.recursive === true, options?.force === true)),
    rename: (from, to) => on("rename", volume.rename(from, to)),
    stat: (path) => Effect.map(on("stat", volume.stat(path, true)), infoOf),
    stream: (path, options) => {
      const count = (input: ByteSize.Input | undefined, otherwise: number): number =>
        input === undefined ? otherwise : Number(Option.getOrUndefined(ByteSize.fromInput(input)))
      const size = count(options?.chunkSize, 65536)
      const start = count(options?.offset, 0)
      const end = start + count(options?.bytesToRead, Infinity)
      if (!(size >= 1) || !Number.isSafeInteger(start) || Number.isNaN(end)) {
        return Stream.fail(platformError("stream")(new VolumeError("EINVAL", path)))
      }
      return Stream.unwrap(Effect.as(
        on("stream", volume.stat(path, true)),
        Stream.unfold(start, (offset) =>
          offset >= end
            ? Effect.undefined
            : Effect.map(
              on("stream", volume.read(path, offset, Math.min(size, end - offset))),
              (bytes) => bytes.length === 0 ? undefined : [bytes, offset + bytes.length] as const
            ))
      ))
    },
    symlink: (target, path) => on("symlink", volume.symlink(target, path)),
    truncate: (path, length) => on("truncate", volume.truncate(path, Number(length ?? 0))),
    utimes: (path, _atime, mtime) => on("utimes", volume.utimes(path, millis(mtime))),
    watch: watch ?? (() => Stream.fail(platformError("watch")(new VolumeError("ENOTSUP", "watch")))),
    writeFile: (path, data, options) => write("writeFile", path, data, options),
    writeFileString: (path, data, options) => write("writeFile", path, new TextEncoder().encode(data), options)
  })
}
