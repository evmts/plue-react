/**
 * An Effect `File` over a descriptor that was opened and checked elsewhere.
 *
 * The descriptor is the authority: nothing here names a path, so a rename or a
 * swapped directory cannot move what an open handle reads or writes. Positions
 * are kept here and passed to every call, which is how Effect's own Node
 * adapter behaves; an append handle leaves the position to the kernel.
 */

import { Effect, FileSystem, Option, PlatformError, type Scope } from "effect"
import * as fs from "node:fs"
import { promisify } from "node:util"

const readAt = promisify(fs.read)
const writeAt = promisify(fs.write)
const syncFile = promisify(fs.fsync)
const truncateFile = promisify(fs.ftruncate)
const closeFile = promisify(fs.close)

type Fail = (method: string, cause: unknown) => PlatformError.PlatformError

const badArgument = (method: string, description: string): PlatformError.PlatformError =>
  PlatformError.badArgument({ module: "FileSystem", method, description })

/** Closes `fd` with the scope, and from then on answers for it. */
export const make = (
  fd: number,
  append: boolean,
  info: () => FileSystem.File.Info,
  fail: Fail
): Effect.Effect<FileSystem.File, never, Scope.Scope> => {
  let position = 0n
  const call = <A>(method: string, run: () => Promise<A>): Effect.Effect<A, PlatformError.PlatformError> =>
    Effect.uninterruptible(Effect.tryPromise({ try: run, catch: (cause) => fail(method, cause) }))

  const readInto = (method: string, buffer: Uint8Array, options?: FileSystem.File.ReadOptions) =>
    Effect.suspend(() => {
      const explicit = options?.position
      const from = explicit ?? position
      if (from < 0n) return Effect.fail(badArgument(method, "Cannot read before the start of the file"))
      return Effect.map(
        call(method, () => readAt(fd, buffer, 0, buffer.byteLength, from as unknown as number)),
        ({ bytesRead }) => {
          if (explicit === undefined) position = from + BigInt(bytesRead)
          return bytesRead
        }
      )
    })

  const writeSome = (method: string, buffer: Uint8Array) =>
    Effect.suspend(() => {
      const from = position
      if (!append && from > BigInt(Number.MAX_SAFE_INTEGER)) {
        return Effect.fail(badArgument(method, "Cannot write past the largest safe integer position"))
      }
      return Effect.map(
        call(method, () => writeAt(fd, buffer, 0, buffer.byteLength, append ? null : Number(from))),
        ({ bytesWritten }) => {
          if (!append) position = from + BigInt(bytesWritten)
          return bytesWritten
        }
      )
    })

  const file: FileSystem.File = {
    [FileSystem.FileTypeId]: FileSystem.FileTypeId,
    stat: Effect.try({ try: info, catch: (cause) => fail("stat", cause) }),
    sync: call("sync", () => syncFile(fd)),
    seek: (offset, from) =>
      Effect.suspend(() => {
        const next = from === "start" ? offset : position + offset
        if (next < 0n) return Effect.fail(badArgument("seek", "Cannot seek before the start of the file"))
        position = next
        return Effect.succeed(next)
      }),
    read: (buffer, options) => readInto("read", buffer, options),
    readAlloc: (size, options) =>
      Effect.suspend(() => {
        if (!Number.isInteger(size) || size < 0) {
          return Effect.fail(badArgument("readAlloc", "size must be a non-negative integer"))
        }
        const buffer = Buffer.allocUnsafeSlow(size)
        return Effect.map(readInto("readAlloc", buffer, options), (read) =>
          read === 0
            ? Option.none()
            : Option.some(read === size ? buffer : new Uint8Array(buffer.subarray(0, read))))
      }),
    truncate: (length) =>
      Effect.map(call("truncate", () => truncateFile(fd, length ?? 0)), () => {
        if (!append && position > BigInt(length ?? 0)) position = BigInt(length ?? 0)
      }),
    write: (buffer) => writeSome("write", buffer),
    writeAll: (buffer) => {
      const rest = (left: Uint8Array): Effect.Effect<void, PlatformError.PlatformError> =>
        left.byteLength === 0
          ? Effect.void
          : Effect.flatMap(writeSome("writeAll", left), (written) => rest(left.subarray(written)))
      return Effect.suspend(() => rest(buffer))
    }
  }
  return Effect.as(Effect.addFinalizer(() => Effect.promise(() => closeFile(fd).catch(() => undefined))), file)
}
