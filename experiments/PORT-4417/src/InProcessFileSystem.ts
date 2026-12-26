/**
 * The guarded host filesystem of `@smthrs/platform-node`, answered inside the
 * Node process instead of by one `smithers-jj-export` process per question.
 *
 * It implements the kernel's published `AtomicFileSystem` extension, so the
 * unmodified `@smthrs/kernel` still asks every grant question and still resolves
 * each path before and after the grant. The refusals are the helper's: a link in
 * any component, a hard-linked or special file, `..`, and a root that is no
 * longer the composed directory.
 *
 * Two layers:
 *
 * - `layer` is a drop-in for `AtomicFileSystem.layer`: the same operations and
 *   the same limits.
 * - `layerAt(root)` also answers `open`, `stream`, `sink`, `copyFile`,
 *   `truncate`, `utimes` and `access`. Today those are refused, because a helper
 *   process cannot hand a live descriptor back to Node.
 *
 * `glob`, `remove`, `chmod` and `chown` still go to the helper.
 */

import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import { NodeHost } from "@smthrs/platform-node"
import { Effect, FileSystem, Layer, Option, PlatformError, type Scope, Stream } from "effect"
import * as ByteSize from "effect/ByteSize"
import { createHash } from "node:crypto"
import type { BigIntStats } from "node:fs"
import * as fs from "node:fs"
import { promisify } from "node:util"
import * as PinnedFile from "./PinnedFile.ts"
import * as Proc from "./ProcDirectory.ts"

const { O_APPEND, O_CREAT, O_EXCL, O_RDONLY, O_RDWR, O_WRONLY } = fs.constants

const maxEntries = 100_000
const maxDepth = 512
/** Files up to this size are read inline; larger ones use the thread pool. */
const inlineBytes = 256 * 1024
/** Directories whose own size says they are long are read on the thread pool. */
const inlineDirectoryBytes = 64 * 1024
/** How long this module may hold the event loop before other work gets a turn. */
const sliceMs = 4

export interface Limits {
  /** Bytes one `readFile` or `writeFile` may carry. Streams are not bounded by it. */
  readonly content: number
  readonly batchSize: number
}

export const defaultLimits: Limits = {
  content: NodeHost.AtomicFileSystem.defaultLimits.content,
  batchSize: NodeHost.AtomicFileSystem.defaultLimits.batchSize
}

// ---------------------------------------------------------------------------
// Failures: the same typed reasons the helper's answers decode to.
// ---------------------------------------------------------------------------

const reasons: Record<string, PlatformError.SystemErrorTag> = {
  EACCES: "PermissionDenied",
  EBUSY: "Busy",
  EEXIST: "AlreadyExists",
  EFBIG: "BadResource",
  EISDIR: "BadResource",
  ELOOP: "BadResource",
  ENOENT: "NotFound",
  ENOTDIR: "BadResource",
  ENXIO: "BadResource",
  EPERM: "PermissionDenied",
  EINVAL: "Unknown"
}

const syscalls: Record<string, string> = {
  readFile: "open",
  readFileString: "open",
  writeFile: "open",
  writeFileString: "open",
  digest: "open",
  exists: "access",
  readLink: "readlink",
  realPath: "realpath",
  resolve: "lstat",
  makeDirectory: "mkdir",
  readDirectory: "scandir"
}

const operand = (request: object): string | undefined =>
  "path" in request ? String(request.path) : "from" in request ? String(request.from) : undefined

const openFlags = new Set(["r", "r+", "w", "w+", "wx", "wx+", "a", "a+", "ax", "ax+"])

const failure = (request: { readonly operation: string }, cause: unknown): PlatformError.PlatformError => {
  const observed = (cause as NodeJS.ErrnoException).code
  const code = observed !== undefined && Object.hasOwn(reasons, observed) ? observed : "EIO"
  const message = cause instanceof Error ? cause.message : String(cause)
  const flag = (request as { options?: { flag?: string } }).options?.flag ?? "w"
  if (code === "EINVAL" && request.operation.startsWith("writeFile") && !openFlags.has(flag)) {
    return PlatformError.badArgument({ module: "AtomicFileSystem", method: request.operation, description: message, cause })
  }
  const syscall = syscalls[request.operation] ?? request.operation
  return PlatformError.systemError({
    _tag: reasons[code] ?? "Unknown",
    module: "AtomicFileSystem",
    method: request.operation,
    pathOrDescriptor: operand(request),
    syscall,
    description: message,
    cause: Object.assign(new Error(message, { cause }), { code, syscall })
  })
}

const attempt = <A>(request: { readonly operation: string }, run: () => A): Effect.Effect<A, PlatformError.PlatformError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(run())
    } catch (cause) {
      return Effect.fail(failure(request, cause))
    }
  })

/**
 * Runs an operation that leaves the event loop. It is not interruptible: its
 * work is bounded by the content limit, and a write that outlived its fiber
 * could land after the caller had moved on.
 */
const attemptAsync = <A>(
  request: { readonly operation: string },
  run: () => Promise<A>
): Effect.Effect<A, PlatformError.PlatformError> =>
  Effect.uninterruptible(Effect.tryPromise({ try: run, catch: (cause) => failure(request, cause) }))

// ---------------------------------------------------------------------------
// Turns: answers complete without leaving the event loop, so a long run of them
// would starve timers and sockets that a helper process never delayed.
// ---------------------------------------------------------------------------

const nextTurn = (): Promise<void> => new Promise((resume) => setImmediate(resume))

let turnStarted: number | undefined

/** Runs `effect` now, or on the next turn once this one has been held for a slice. */
const fair = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    const now = performance.now()
    if (turnStarted === undefined) {
      turnStarted = now
      setImmediate(() => {
        turnStarted = undefined
      })
    }
    return now - turnStarted < sliceMs ? effect : Effect.flatMap(Effect.promise(nextTurn), () => effect)
  })

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** The root a batch keeps open for all of its members, as the helper does. */
const heldRoot: unique symbol = Symbol("port-4417/heldRoot")
type Rooted = KernelFileSystem.AtomicRoot & { readonly [heldRoot]?: Proc.Fd }
/** What a failure needs to know about the operation it reports. */
type Named = { readonly operation: string; readonly path: string }
const splitRoots = new Map<string, ReadonlyArray<string>>()

/** Components of a root. A host has a handful of roots and asks for them constantly. */
const rootParts = (path: string): ReadonlyArray<string> => {
  let parts = splitRoots.get(path)
  if (parts === undefined) {
    parts = Proc.components(path)
    if (splitRoots.size >= 64) splitRoots.clear()
    splitRoots.set(path, parts)
  }
  return parts
}

/** `path` as components below whichever spelling of the root it uses. */
const confined = (request: Rooted, path: string): Array<string> => {
  const parts = Proc.components(path)
  for (const root of [request.logicalRoot, request.boundaryRoot]) {
    if (root === undefined) continue
    const base = rootParts(root)
    if (base.length <= parts.length && base.every((part, index) => part === parts[index])) return parts.slice(base.length)
  }
  throw new Proc.Refusal("EPERM", "path outside pinned root")
}

/** Opens the pinned root, runs `use`, and closes everything `use` did not release. */
const rooted = <A>(request: Rooted, use: (pins: Proc.Pins, root: Proc.Fd) => A): A => {
  const pins = new Proc.Pins()
  try {
    return use(pins, request[heldRoot] ?? Proc.openRoot(pins, rootParts(request.boundaryRoot ?? ""), request.rootIdentity))
  } finally {
    pins.close()
  }
}

/** The pinned directory holding `path`, and its last component. */
const parentOf = (pins: Proc.Pins, root: Proc.Fd, request: Rooted, path: string): readonly [Proc.Fd, string] => {
  const parts = confined(request, path)
  const name = parts.pop()
  if (name === undefined) throw new Proc.Refusal("EPERM", "refusing root mutation")
  return [Proc.walk(pins, root, parts), name]
}

/** One entry's metadata. The helper refuses links and hard-linked files here too. */
const entryStat = (request: Rooted, path: string): { readonly parts: ReadonlyArray<string>; readonly info: BigIntStats } =>
  rooted(request, (pins, root) => {
    const parts = confined(request, path)
    if (parts.length === 0) return { parts, info: Proc.stat(root) }
    const directory = Proc.walk(pins, root, parts.slice(0, -1))
    return { parts, info: Proc.lstat(directory, parts[parts.length - 1]!) }
  })

const refuseLink = (info: BigIntStats): void => {
  if (info.isSymbolicLink()) throw new Proc.Refusal("ELOOP", "symlink denied")
}

const refuseHardLink = (info: BigIntStats): void => {
  if (info.isFile() && info.nlink > 1n) throw new Proc.Refusal("EPERM", "hard-linked file denied")
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

const typeOf = (info: BigIntStats): FileSystem.File.Type =>
  info.isFile()
    ? "File"
    : info.isDirectory()
    ? "Directory"
    : info.isSymbolicLink()
    ? "SymbolicLink"
    : info.isFIFO()
    ? "FIFO"
    : info.isSocket()
    ? "Socket"
    : info.isBlockDevice()
    ? "BlockDevice"
    : info.isCharacterDevice()
    ? "CharacterDevice"
    : "Unknown"

const toInfo = (info: BigIntStats): FileSystem.File.Info => ({
  type: typeOf(info),
  mtime: Option.some(new Date(Number(info.mtimeNs) / 1e6)),
  atime: Option.some(new Date(Number(info.atimeNs) / 1e6)),
  birthtime: info.birthtimeNs === 0n ? Option.none() : Option.some(new Date(Number(info.birthtimeNs) / 1e6)),
  dev: info.dev,
  ino: Option.some(info.ino),
  mode: Number(info.mode),
  nlink: Option.some(info.nlink),
  uid: Option.some(Number(info.uid)),
  gid: Option.some(Number(info.gid)),
  rdev: Option.some(info.rdev),
  size: ByteSize.bytes(info.size),
  blksize: Option.some(ByteSize.bytes(info.blksize)),
  blocks: Option.some(info.blocks)
})

const stat = (request: Rooted & { readonly path: string }): FileSystem.File.Info => {
  const { info } = entryStat(request, request.path)
  refuseLink(info)
  refuseHardLink(info)
  return toInfo(info)
}

const exists = (request: Rooted & { readonly path: string }): boolean => {
  try {
    refuseLink(entryStat(request, request.path).info)
    return true
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false
    throw cause
  }
}

const realPath = (request: Rooted & { readonly path: string }): string => {
  const { info, parts } = entryStat(request, request.path)
  refuseLink(info)
  refuseHardLink(info)
  return parts.length === 0 ? request.boundaryRoot! : `${request.boundaryRoot}/${parts.join("/")}`
}

const readLink = (request: Rooted & { readonly path: string }): string =>
  rooted(request, (pins, root) => {
    if (confined(request, request.path).length === 0) throw new Proc.Refusal("EINVAL", "root is not a link")
    const [directory, name] = parentOf(pins, root, request, request.path)
    return fs.readlinkSync(Proc.entry(directory, name))
  })

/**
 * Where a path leads below the root, for authorization: the walk stops at the
 * first link and reports its text, and keeps the requested spelling from the
 * first missing component on. Linux names are exact, so an existing component
 * is already in its on-disk spelling.
 */
const resolveBelow = (pins: Proc.Pins, root: Proc.Fd, request: Rooted, path: string): KernelFileSystem.Resolution => {
  const parts = confined(request, path)
  const boundary = request.boundaryRoot === "/" ? "" : request.boundaryRoot
  const upTo = (count: number) => count === 0 ? request.boundaryRoot! : `${boundary}/${parts.slice(0, count).join("/")}`
  let current = root
  for (const [index, part] of parts.entries()) {
    let info: BigIntStats
    try {
      info = Proc.lstat(current, part)
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ENOTDIR") break
      throw cause
    }
    if (info.isSymbolicLink()) {
      return { path: upTo(index + 1), target: fs.readlinkSync(Proc.entry(current, part)) }
    }
    if (!info.isDirectory()) break
    if (index + 1 < parts.length) current = Proc.openDirectory(pins, current, part)
  }
  return { path: upTo(parts.length), target: null }
}

const resolve = (request: Rooted & { readonly path: string }): KernelFileSystem.Resolution =>
  rooted(request, (pins, root) => resolveBelow(pins, root, request, request.path))

// ---------------------------------------------------------------------------
// Directories
// ---------------------------------------------------------------------------

/** Code point order, which is the byte order of UTF-8. JavaScript's own is UTF-16 order. */
const compareNames = (a: string, b: string): number => {
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index++) {
    const left = a.charCodeAt(index)
    const right = b.charCodeAt(index)
    if (left === right) continue
    const highLeft = left >= 0xd800 && left <= 0xdfff
    const highRight = right >= 0xd800 && right <= 0xdfff
    return highLeft === highRight ? left - right : highLeft ? 1 : -1
  }
  return a.length - b.length
}

/** Sorts names as the helper does. The two orders differ only where surrogates occur. */
const sortNames = (names: Array<string>): Array<string> =>
  names.some((name) => /[\ud800-\udfff]/.test(name)) ? names.sort(compareNames) : names.sort()

/** What a listing waits for, or nothing when it only offers its turn. */
type Listing<A> = Generator<Promise<Array<fs.Dirent>> | undefined, A, Array<fs.Dirent> | undefined>

/** Lists one pinned tree, giving up its turn at each `yield`. */
function* listing(pins: Proc.Pins, directory: Proc.Fd, recursive: boolean): Listing<Array<string>> {
  const out: Array<string> = []
  const visit = function*(current: Proc.Fd, prefix: string, depth: number): Listing<void> {
    if (depth > maxDepth) throw new Proc.Refusal("EFBIG", "directory is too deep")
    const entries = Proc.stat(current).size > inlineDirectoryBytes
      ? (yield fs.promises.readdir(Proc.self(current), { withFileTypes: true }))!
      : fs.readdirSync(Proc.self(current), { withFileTypes: true })
    if (out.length + entries.length > maxEntries) throw new Proc.Refusal("EFBIG", "directory listing too large")
    const directories = new Set<string>()
    if (recursive) for (const child of entries) if (child.isDirectory()) directories.add(child.name)
    const names = sortNames(entries.map((child) => child.name))
    if (names.length > 1000) yield
    for (const name of names) {
      const path = prefix === "" ? name : `${prefix}/${name}`
      out.push(path)
      if (!directories.has(name)) continue
      const below = new Proc.Pins()
      try {
        yield* visit(Proc.openDirectory(below, current, name), path, depth + 1)
      } finally {
        below.close()
      }
      yield
    }
  }
  try {
    yield* visit(directory, "", 0)
    return out
  } finally {
    pins.close()
  }
}
/** Runs a listing to its end, letting the event loop turn every few milliseconds. */
const sliced = async <A>(work: Listing<A>): Promise<A> => {
  try {
    let until = performance.now() + sliceMs
    let step = work.next()
    while (step.done !== true) {
      let answer: Array<fs.Dirent> | undefined
      if (step.value !== undefined) answer = await step.value
      if (performance.now() >= until) {
        await nextTurn()
        until = performance.now() + sliceMs
      }
      step = work.next(answer)
    }
    return step.value
  } finally {
    // Also runs when a read failed: the generator closes what it still holds.
    work.return(undefined as never)
  }
}

/** Opens the listed directory now, so the listing starts from the path as it is now. */
const startListing = (request: Rooted & { readonly path: string }, recursive: boolean) =>
  rooted(request, (pins, root) => {
    const own = new Proc.Pins()
    const parts = confined(request, request.path)
    // The listing closes what it lists, and the root may belong to a batch.
    const directory = parts.length === 0 ? Proc.openDirectory(pins, root, ".") : Proc.walk(pins, root, parts)
    own.add(pins.release(directory))
    return listing(own, directory, recursive)
  })

const readDirectory = (request: Extract<KernelFileSystem.AtomicRequest, { readonly operation: "readDirectory" }>) =>
  attemptAsync(request, async () => sliced(startListing(request, request.options?.recursive === true)))

const makeDirectory = (request: Extract<KernelFileSystem.AtomicRequest, { readonly operation: "makeDirectory" }>): void =>
  rooted(request, (pins, root) => {
    const recursive = request.options?.recursive === true
    const mode = request.options?.mode ?? 0o777
    const parts = confined(request, request.path)
    const name = parts.pop()
    if (name === undefined) {
      if (recursive) return
      throw new Proc.Refusal("EEXIST", "root exists")
    }
    let current = root
    for (const part of parts) {
      try {
        current = Proc.openDirectory(pins, current, part)
      } catch (cause) {
        if (!recursive || (cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
        try {
          fs.mkdirSync(Proc.entry(current, part), { mode })
        } catch (raced) {
          if ((raced as NodeJS.ErrnoException).code !== "EEXIST") throw raced
        }
        current = Proc.openDirectory(pins, current, part)
      }
    }
    try {
      fs.mkdirSync(Proc.entry(current, name), { mode })
    } catch (cause) {
      if (!recursive || (cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
      const existing = Proc.lstat(current, name)
      if (existing.isDirectory()) return
      throw new Proc.Refusal(existing.isSymbolicLink() ? "ELOOP" : "EEXIST", "existing entry is not a directory")
    }
  })

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

const readAt = promisify(fs.read)
const writeAt = promisify(fs.write)
const syncFile = promisify(fs.fsync)

/** Opens a file for reading and hands its descriptor over. */
const openForReading = (request: Rooted, path: string): { readonly fd: Proc.Fd; readonly info: BigIntStats } =>
  rooted(request, (pins, root) => {
    const [directory, name] = parentOf(pins, root, request, path)
    const fd = Proc.openFile(pins, directory, name, O_RDONLY)
    return { fd: pins.release(fd), info: Proc.stat(fd) }
  })

const tooLarge = () => new Proc.Refusal("EFBIG", "file exceeds content limit")

/** Reads to the end of the file as it is now, one byte past the size to notice growth. */
const readInline = (fd: Proc.Fd, size: number, limit: number): Uint8Array => {
  let buffer = Buffer.allocUnsafeSlow(size + 1)
  let length = 0
  for (;;) {
    if (length > limit) throw tooLarge()
    if (length === buffer.length) buffer = Buffer.concat([buffer], buffer.length * 2)
    const read = fs.readSync(fd, buffer, length, buffer.length - length, length)
    if (read === 0) return new Uint8Array(buffer.buffer, 0, length)
    length += read
  }
}

const readPooled = async (fd: Proc.Fd, size: number, limit: number): Promise<Uint8Array> => {
  let buffer = Buffer.allocUnsafeSlow(size + 1)
  let length = 0
  for (;;) {
    if (length > limit) throw tooLarge()
    if (length === buffer.length) buffer = Buffer.concat([buffer], buffer.length * 2)
    const { bytesRead } = await readAt(fd, buffer, length, Math.min(buffer.length - length, 1024 * 1024), length)
    if (bytesRead === 0) return new Uint8Array(buffer.buffer, 0, length)
    length += bytesRead
  }
}

const readContent = (
  request: Rooted & { readonly operation: string; readonly path: string },
  limit: number
): Effect.Effect<Uint8Array, PlatformError.PlatformError> =>
  Effect.suspend(() => {
    let opened: ReturnType<typeof openForReading>
    try {
      // A plain read calls the root a directory; a digest refuses it as a target.
      if (confined(request, request.path).length === 0) throw new Proc.Refusal("EISDIR", "root is a directory")
      opened = openForReading(request, request.path)
    } catch (cause) {
      return Effect.fail(failure(request, cause))
    }
    const { fd, info } = opened
    if (info.size > BigInt(limit)) {
      fs.closeSync(fd)
      return Effect.fail(failure(request, tooLarge()))
    }
    if (info.size <= inlineBytes) {
      return attempt(request, () => {
        try {
          return readInline(fd, Number(info.size), limit)
        } finally {
          fs.closeSync(fd)
        }
      })
    }
    return attemptAsync(request, async () => {
      try {
        return await readPooled(fd, Number(info.size), limit)
      } finally {
        fs.closeSync(fd)
      }
    })
  })

interface OpenMode {
  readonly flags: number
  readonly truncate: boolean
}

const openMode = (flag: string): OpenMode => {
  const exclusive = flag.includes("x")
  const both = flag.endsWith("+")
  switch (flag) {
    case "r":
      return { flags: O_RDONLY, truncate: false }
    case "r+":
      return { flags: O_RDWR, truncate: false }
    case "w":
    case "w+":
    case "wx":
    case "wx+":
    case "a":
    case "a+":
    case "ax":
    case "ax+":
      return {
        flags: (both ? O_RDWR : O_WRONLY) | O_CREAT | (exclusive ? O_EXCL : 0) | (flag.startsWith("a") ? O_APPEND : 0),
        truncate: flag.startsWith("w") && !exclusive
      }
    default:
      throw new Proc.Refusal("EINVAL", "unknown file open flag")
  }
}

/** Opens, and if the flag asks for it creates or truncates, one file. */
const openForWriting = (request: Rooted, path: string, flag: string, mode: number): Proc.Fd =>
  rooted(request, (pins, root) => {
    if (confined(request, path).length === 0) throw new Proc.Refusal("EISDIR", "root is a directory")
    const how = openMode(flag)
    const [directory, name] = parentOf(pins, root, request, path)
    const fd = Proc.openFile(pins, directory, name, how.flags, mode)
    // Never O_TRUNC: the kind and link count are checked before a byte is lost.
    if (how.truncate) fs.ftruncateSync(fd, 0)
    return pins.release(fd)
  })

const writeContent = (
  request: Rooted & {
    readonly operation: string
    readonly path: string
    readonly options?: { readonly flag?: string | undefined; readonly mode?: number | undefined } | undefined
  },
  bytes: Uint8Array,
  limit: number
): Effect.Effect<void, PlatformError.PlatformError> =>
  attemptAsync(request, async () => {
    if (bytes.byteLength > limit) throw new Proc.Refusal("EFBIG", "payload exceeds content limit")
    const fd = openForWriting(request, request.path, request.options?.flag ?? "w", request.options?.mode ?? 0o666)
    try {
      for (let offset = 0; offset < bytes.byteLength;) {
        offset += (await writeAt(fd, bytes, offset, bytes.byteLength - offset, null)).bytesWritten
      }
      // The helper syncs before it answers, so a completed write is durable.
      await syncFile(fd)
    } finally {
      fs.closeSync(fd)
    }
  })

const rename = (request: Extract<KernelFileSystem.AtomicRequest, { readonly operation: "rename" }>) =>
  attemptAsync(request, async () => {
    const pins = new Proc.Pins()
    try {
      const root = Proc.openRoot(pins, rootParts(request.boundaryRoot ?? ""), request.rootIdentity)
      const ends = [request.from, request.to].map((path) => parentOf(pins, root, request, path))
      for (const [directory, name] of ends) {
        try {
          if (Proc.lstat(directory, name).isSymbolicLink()) throw new Proc.Refusal("ELOOP", "symlink rename denied")
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
        }
      }
      const [from, to] = ends as [readonly [Proc.Fd, string], readonly [Proc.Fd, string]]
      fs.renameSync(Proc.entry(...from), Proc.entry(...to))
      await syncFile(from[0])
      await syncFile(to[0])
    } finally {
      pins.close()
    }
  })

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

const fingerprint = (info: BigIntStats): string =>
  [info.dev, info.ino, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":")

/** A digest of one file that did not change while it was read. */
const digest = (
  request: Rooted & { readonly operation: "digest"; readonly path: string; readonly content?: boolean | undefined },
  limit: number
): Effect.Effect<KernelFileSystem.AtomicBatchValue, PlatformError.PlatformError> =>
  Effect.suspend(() => {
    let opened: ReturnType<typeof openForReading>
    try {
      opened = openForReading(request, request.path)
    } catch (cause) {
      return Effect.fail(failure(request, cause))
    }
    const { fd, info: before } = opened
    const finish = (bytes: Uint8Array): KernelFileSystem.AtomicBatchValue => {
      let named: BigIntStats
      try {
        named = entryStat(request, request.path).info
      } catch {
        throw new Proc.Refusal("EBUSY", "entry changed during measurement")
      }
      const expected = fingerprint(before)
      if (fingerprint(Proc.stat(fd)) !== expected || fingerprint(named) !== expected) {
        throw new Proc.Refusal("EBUSY", "entry changed during measurement")
      }
      return {
        operation: "digest",
        digest: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.byteLength,
        ...(request.content === true ? { bytes } : {})
      }
    }
    if (before.size > BigInt(limit)) {
      fs.closeSync(fd)
      return Effect.fail(failure(request, tooLarge()))
    }
    if (before.size <= inlineBytes) {
      return attempt(request, () => {
        try {
          return finish(readInline(fd, Number(before.size), limit))
        } finally {
          fs.closeSync(fd)
        }
      })
    }
    return attemptAsync(request, async () => {
      try {
        return finish(await readPooled(fd, Number(before.size), limit))
      } finally {
        fs.closeSync(fd)
      }
    })
  })

type Execute = KernelFileSystem.AtomicFileSystem["execute"]
type BatchOf = Extract<KernelFileSystem.AtomicRequest, { readonly operation: "batch" }>

const batchOf = (request: BatchOf, execute: Execute, limits: Limits) =>
  Effect.gen(function*() {
    if (!Array.isArray(request.requests) || request.requests.length === 0 || request.requests.length > limits.batchSize) {
      return yield* Effect.fail(PlatformError.badArgument({
        module: "AtomicFileSystem",
        method: "batch",
        description: `atomic batch must contain 1 to ${limits.batchSize} operations`
      }))
    }
    const pins = new Proc.Pins()
    yield* Effect.addFinalizer(() => Effect.sync(() => pins.close()))
    // A lost root is one failure of the whole batch, not one per member.
    const held = yield* attempt(request, () => rooted(request, (opened, fd) => pins.add(opened.release(fd))))
    const root = {
      boundaryRoot: request.boundaryRoot,
      logicalRoot: request.logicalRoot,
      rootIdentity: request.rootIdentity,
      [heldRoot]: held
    }
    const member = (
      item: KernelFileSystem.AtomicBatchRequest
    ): Effect.Effect<KernelFileSystem.AtomicBatchValue, PlatformError.PlatformError> => {
      switch (item.operation) {
        case "digest":
          return digest({ ...item, ...root }, limits.content)
        case "stat":
          return Effect.map(execute({ ...root, operation: "stat", path: item.path }), (info) => ({ operation: "stat", info }))
        case "resolve":
          return Effect.map(execute({ ...root, operation: "resolve", path: item.path }), (resolution) => ({
            operation: "resolve",
            resolution
          }))
        case "readDirectory":
          return Effect.map(
            execute({ ...root, operation: "readDirectory", path: item.path, options: item.options }),
            (paths) => ({ operation: "readDirectory", paths: paths.sort() })
          )
        case "glob":
          return Effect.map(
            execute({ ...root, operation: "glob", pattern: item.path, root: item.root, options: item.options }),
            (paths) => ({ operation: "glob", paths: paths.sort() })
          )
      }
    }
    const entries: Array<KernelFileSystem.AtomicBatchResponse["entries"][number]> = []
    for (const [index, item] of request.requests.entries()) {
      entries.push({ index, path: item.path, result: yield* Effect.result(fair(member(item))) })
    }
    entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.index - b.index)
    return { rootIdentity: request.rootIdentity!, entries } satisfies KernelFileSystem.AtomicBatchResponse
  }).pipe(Effect.scoped)

// ---------------------------------------------------------------------------
// The executor
// ---------------------------------------------------------------------------

/** Answers a request here when this module implements it, and by `helper` otherwise. */
export const executor = (helper: Execute, limits: Limits = defaultLimits): Execute => {
  const answer = (request: KernelFileSystem.AtomicRequest): Effect.Effect<unknown, PlatformError.PlatformError> => {
    switch (request.operation) {
      case "resolve":
        return attempt(request, () => resolve(request))
      case "stat":
        return attempt(request, () => stat(request))
      case "exists":
        return attempt(request, () => exists(request))
      case "realPath":
        return attempt(request, () => realPath(request))
      case "readLink":
        return attempt(request, () => readLink(request))
      case "readDirectory":
        return readDirectory(request)
      case "makeDirectory":
        return attempt(request, () => makeDirectory(request))
      case "readFile":
        return readContent(request, limits.content)
      case "readFileString":
        return Effect.flatMap(readContent(request, limits.content), (bytes) =>
          Effect.try({
            try: () => new TextDecoder(request.encoding).decode(bytes),
            catch: (cause) =>
              PlatformError.badArgument({
                module: "FileSystem",
                method: "readFileString",
                description: "invalid encoding",
                cause
              })
          }))
      case "writeFile":
        return Effect.suspend(() => writeContent(request, Buffer.from(request.data, "base64"), limits.content))
      case "writeFileString":
        return Effect.suspend(() => writeContent(request, Buffer.from(request.data, "utf8"), limits.content))
      case "rename":
        return rename(request)
      case "batch":
        return batchOf(request, answer as Execute, limits)
      default:
        return helper(request)
    }
  }
  return ((request) => fair(answer(request))) as Execute
}

const atomicOf = (host: FileSystem.FileSystem): KernelFileSystem.AtomicFileSystem =>
  (host as KernelFileSystem.AtomicHostFileSystem)[KernelFileSystem.AtomicFileSystemTypeId]

/** The helper's own bounds on a limit, so a bad value is refused the same way. */
const usable = (limits: Limits): boolean =>
  Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0 && value <= 256 * 1024 * 1024) &&
  limits.batchSize <= KernelFileSystem.maxBatchSize

/**
 * Whether this process may answer for the helper. An operator who names a
 * helper in the environment has asked for that helper, and a host whose
 * `/proc/self/fd` cannot pin a directory has no other way to answer.
 */
const answersHere = (limits: Limits): boolean =>
  process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY === undefined && usable(limits) && Proc.available()

/**
 * A drop-in for `AtomicFileSystem.layer`. Whatever {@link answersHere} turns
 * away is the packaged layer, unchanged, including how it refuses a bad limit.
 */
export const layerWith = (limits: Partial<Limits> = {}): Layer.Layer<FileSystem.FileSystem> => {
  const settled = { ...defaultLimits, ...limits }
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (host) => {
      if (!answersHere(settled)) return host
      const atomic = atomicOf(host)
      return KernelFileSystem.withAtomicFileSystem({ ...host }, {
        ...atomic,
        execute: executor(atomic.execute, settled)
      })
    })
  ).pipe(Layer.provide(NodeHost.AtomicFileSystem.layerWith({ limits })))
}

export const layer: Layer.Layer<FileSystem.FileSystem> = layerWith()

// ---------------------------------------------------------------------------
// Live handles
// ---------------------------------------------------------------------------

const refused = (method: string, path: string): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    description: "operation is not confined by this host"
  })

/**
 * A filesystem whose every method is confined to one root, including the ones
 * that return a live handle. A handle is the descriptor this module opened and
 * checked; `access`, `truncate` and `utimes` go through Effect's Node adapter,
 * naming the pinned descriptor and never the path.
 */
const confinedView = (
  raw: FileSystem.FileSystem,
  execute: Execute,
  root: Required<{ readonly [K in keyof KernelFileSystem.AtomicRoot]: string }>,
  limits: Limits
): FileSystem.FileSystem => {
  const pinned = <R extends KernelFileSystem.AtomicRequest>(request: R) => execute<R>({ ...request, ...root })
  const spelled = (path: string) => path.startsWith("/") ? path : `${root.logicalRoot}/${path}`

  /** Holds a descriptor for as long as `use` runs, then closes it. */
  const holding = <A, E, R>(
    method: string,
    path: string,
    acquire: () => Proc.Fd,
    use: (fd: Proc.Fd) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlatformError.PlatformError, R> =>
    Effect.acquireUseRelease(
      attempt({ operation: method, path } as Named, acquire),
      use,
      (fd) => Effect.sync(() => fs.closeSync(fd))
    )

  const pinEntry = (path: string): Proc.Fd =>
    rooted(root, (pins, top) => {
      const [directory, name] = parentOf(pins, top, root, path)
      return pins.release(Proc.pinFile(pins, directory, name))
    })

  const open = (
    path: string,
    options?: Parameters<FileSystem.FileSystem["open"]>[1]
  ): Effect.Effect<FileSystem.File, PlatformError.PlatformError, Scope.Scope> => {
    const flag = options?.flag ?? "r"
    const describe = (method: string, cause: unknown) => failure({ operation: method, path } as Named, cause)
    // Uninterruptible until the scope owns the descriptor, so none can leak.
    return Effect.uninterruptible(
      Effect.flatMap(
        attempt({ operation: "open", path } as Named, () =>
          openForWriting(root, spelled(path), flag, options?.mode ?? 0o666)),
        (fd) => PinnedFile.make(fd, flag.startsWith("a"), () => toInfo(Proc.stat(fd)), describe)
      )
    )
  }

  const copyFile = (from: string, to: string): Effect.Effect<void, PlatformError.PlatformError> =>
    holding("copyFile", from, () => openForReading(root, spelled(from)).fd, (source) =>
      holding("copyFile", to, () => {
        // Compared before truncation: copying a file onto itself must not empty it.
        const target = openForWriting(root, spelled(to), "a", 0o666)
        if (Proc.identity(Proc.stat(target)) !== Proc.identity(Proc.stat(source))) return target
        fs.closeSync(target)
        throw new Proc.Refusal("EINVAL", "source and destination are the same file")
      }, (target) =>
        Effect.uninterruptible(Effect.tryPromise({
          try: async () => {
            // Both names are descriptors, so the kernel copies inode to inode.
            await fs.promises.copyFile(Proc.self(source), Proc.self(target), fs.constants.COPYFILE_FICLONE)
            await syncFile(target)
          },
          catch: (cause) => failure({ operation: "copyFile", path: to } as Named, cause)
        }))))

  const view: FileSystem.FileSystem = FileSystem.make({
    access: (path, options) =>
      holding("access", path, () => pinEntry(spelled(path)), (fd) => raw.access(Proc.self(fd), options)),
    chmod: (path, mode) => pinned({ operation: "chmod", path: spelled(path), options: { mode } }),
    chown: (path, uid, gid) => pinned({ operation: "chown", path: spelled(path), options: { uid, gid } }),
    copy: (from) => Effect.fail(refused("copy", from)),
    copyFile,
    link: (from) => Effect.fail(refused("link", from)),
    lstat: (path) => pinned({ operation: "stat", path: spelled(path) }),
    makeDirectory: (path, options) => pinned({ operation: "makeDirectory", path: spelled(path), options }),
    makeTempDirectory: () => Effect.fail(refused("makeTempDirectory", root.logicalRoot)),
    makeTempDirectoryScoped: () => Effect.fail(refused("makeTempDirectoryScoped", root.logicalRoot)),
    makeTempFile: () => Effect.fail(refused("makeTempFile", root.logicalRoot)),
    makeTempFileScoped: () => Effect.fail(refused("makeTempFileScoped", root.logicalRoot)),
    open,
    readDirectory: (path, options) => pinned({ operation: "readDirectory", path: spelled(path), options }),
    readDirectoryEntries: (path) =>
      Effect.map(
        pinned({ operation: "readDirectory", path: spelled(path) }),
        (names) => names.map((name) => ({ name, type: "Unknown" as const }))
      ),
    readFile: (path) => pinned({ operation: "readFile", path: spelled(path) }),
    readLink: (path) => pinned({ operation: "readLink", path: spelled(path) }),
    realPath: (path) => pinned({ operation: "realPath", path: spelled(path) }),
    remove: (path, options) => pinned({ operation: "remove", path: spelled(path), options }),
    rename: (from, to) => pinned({ operation: "rename", from: spelled(from), to: spelled(to) }),
    stat: (path) => pinned({ operation: "stat", path: spelled(path) }),
    symlink: (_from, to) => Effect.fail(refused("symlink", to)),
    truncate: (path, length) =>
      holding("truncate", path, () => openForWriting(root, spelled(path), "r+", 0), (fd) => raw.truncate(Proc.self(fd), length)),
    utimes: (path, atime, mtime) =>
      holding("utimes", path, () => pinEntry(spelled(path)), (fd) => raw.utimes(Proc.self(fd), atime, mtime)),
    watch: (path) => Stream.fail(refused("watch", path)),
    writeFile: (path, bytes, options) =>
      bytes.byteLength > limits.content
        ? Effect.fail(PlatformError.badArgument({
          module: "FileSystem",
          method: "writeFile",
          description:
            `writeFile payload of ${bytes.byteLength} bytes exceeds the ${limits.content} byte limit advertised by the host`
        }))
        : writeContent({ operation: "writeFile", path: spelled(path), options, ...root }, bytes, limits.content)
  })
  return {
    ...view,
    exists: (path) => pinned({ operation: "exists", path: spelled(path) }),
    readFileString: (path, encoding) => pinned({ operation: "readFileString", path: spelled(path), encoding }),
    glob: (pattern, options) =>
      pinned({
        operation: "glob",
        pattern: spelled(pattern),
        root: options?.root ?? root.logicalRoot,
        options: { exclude: options?.exclude ?? [] }
      })
  }
}

/**
 * The confined filesystem of one workspace, live handles included.
 *
 * The service is confined on its own, before the kernel wraps it: `isolated` is
 * the kernel's name for the surface it may delegate handles to, and here that
 * surface is rooted at `root` and pins every path it is given.
 */
export const layerAt = (
  root: string,
  limits: Partial<Limits> = {}
): Layer.Layer<FileSystem.FileSystem, PlatformError.PlatformError> => {
  const settled = { ...defaultLimits, ...limits }
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function*() {
      const host = yield* FileSystem.FileSystem
      if (!answersHere(settled)) return host
      const atomic = atomicOf(host)
      const boundaryRoot = yield* host.realPath(root)
      const rootIdentity = yield* atomic.identifyRoot!(boundaryRoot)
      const execute = executor(atomic.execute, settled)
      const raw = yield* Effect.provide(FileSystem.FileSystem, NodeHost.NodeFileSystem.layer)
      const view = confinedView(raw, execute, { boundaryRoot, logicalRoot: root, rootIdentity }, settled)
      return KernelFileSystem.withAtomicFileSystem(view, {
        ...atomic,
        execute,
        isolated: view
      })
    })
  ).pipe(Layer.provide(NodeHost.AtomicFileSystem.layerWith({ limits })))
}
