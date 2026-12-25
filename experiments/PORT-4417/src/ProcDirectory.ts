/**
 * `openat(2)` for a Node process that has no `openat`: on Linux the kernel
 * resolves `/proc/self/fd/<n>/<name>` by jumping straight to the inode that
 * descriptor `n` pins and looking up one name in it. That is the lookup
 * `openat(n, name)` performs, so a directory swapped after it was opened cannot
 * redirect anything that follows.
 *
 * Every function here is synchronous, takes one path component at a time and
 * refuses to follow a link in it. Nothing in this module knows about Effect,
 * grants or workspaces.
 */

import type { BigIntStats } from "node:fs"
import * as fs from "node:fs"

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants
/** Linux values Node does not export. Both are the same on x64 and arm64. */
const O_PATH = 0o10000000
const O_CLOEXEC = 0o2000000

export type Fd = number

/** A refusal this module decides on its own, spelled with the errno it means. */
export class Refusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "Refusal"
    this.code = code
  }
}

/** The descriptors one request holds. Whatever is not released is closed. */
export class Pins {
  private readonly held: Array<Fd> = []
  add(fd: Fd): Fd {
    this.held.push(fd)
    return fd
  }
  /** Hands `fd` to the caller, who closes it. */
  release(fd: Fd): Fd {
    const at = this.held.indexOf(fd)
    if (at >= 0) this.held.splice(at, 1)
    return fd
  }
  close(): void {
    while (this.held.length > 0) fs.closeSync(this.held.pop()!)
  }
}

/** The path of one entry of a pinned directory. `name` is a single component. */
export const entry = (directory: Fd, name: string): string => `/proc/self/fd/${directory}/${name}`
/** The path of the pinned inode itself, whatever its name is now. */
export const self = (fd: Fd): string => `/proc/self/fd/${fd}`

export const identity = (stats: BigIntStats): string => `${stats.dev}:${stats.ino}`
export const stat = (fd: Fd): BigIntStats => fs.fstatSync(fd, { bigint: true })
/** `fstatat(directory, name, AT_SYMLINK_NOFOLLOW)`. */
export const lstat = (directory: Fd, name: string): BigIntStats => fs.lstatSync(entry(directory, name), { bigint: true })

const directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC

export const openDirectory = (pins: Pins, directory: Fd, name: string): Fd =>
  pins.add(fs.openSync(entry(directory, name), directoryFlags))

/** Opens `parts` one by one below the pinned directory `from`. */
export const walk = (pins: Pins, from: Fd, parts: ReadonlyArray<string>): Fd => {
  let current = from
  for (const part of parts) current = openDirectory(pins, current, part)
  return current
}

/**
 * Splits an absolute path into components. `.` disappears and `..` is refused,
 * so no component that reaches the kernel can climb.
 */
export const components = (path: string): Array<string> => {
  if (!path.startsWith("/")) throw new Refusal("EINVAL", "path must be absolute")
  if (path.includes("\0")) throw new Refusal("EINVAL", "NUL in path")
  const parts: Array<string> = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") throw new Refusal("EPERM", "parent traversal denied")
    parts.push(part)
  }
  return parts
}

/**
 * Opens the canonical workspace root from `/`, refusing a link in any component,
 * and checks that the opened directory is still the one that was composed.
 */
export const openRoot = (pins: Pins, parts: ReadonlyArray<string>, expected: string | undefined): Fd => {
  let root: Fd
  try {
    root = walk(pins, pins.add(fs.openSync("/", directoryFlags)), parts)
  } catch {
    throw new Refusal("EPERM", "atomic root unavailable")
  }
  if (identity(stat(root)) !== expected) throw new Refusal("EPERM", "root identity changed")
  return root
}

/** Refuses everything but a regular file with exactly one name. */
export const requirePlainFile = (stats: BigIntStats): void => {
  if (!stats.isFile()) throw new Refusal("EPERM", "only regular files carry content")
  if (stats.nlink > 1n) throw new Refusal("EPERM", "hard-linked file denied")
}

/**
 * Opens one entry without following a link or waiting on a FIFO, then checks
 * its kind on the opened descriptor, where it can no longer change.
 */
export const openFile = (pins: Pins, directory: Fd, name: string, flags: number, mode?: number): Fd => {
  const fd = pins.add(fs.openSync(entry(directory, name), flags | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, mode))
  requirePlainFile(stat(fd))
  return fd
}

/** Pins an entry without asking for permission to read it. */
export const pinFile = (pins: Pins, directory: Fd, name: string): Fd => openFile(pins, directory, name, O_PATH)

/**
 * Whether this host resolves `/proc/self/fd` the way this module needs: a real
 * procfs whose links name this process's own descriptors. Anything else, such
 * as macOS or a container without `/proc`, must use another executor.
 */
export const available = (procfs = "/proc/self/fd"): boolean => {
  if (process.platform !== "linux") return false
  const pins = new Pins()
  try {
    // PROC_SUPER_MAGIC: a directory that only looks like procfs is refused.
    if (fs.statfsSync(procfs).type !== 0x9fa0) return false
    const fd = pins.add(fs.openSync("/", directoryFlags))
    return identity(fs.statSync(`${procfs}/${fd}/.`, { bigint: true })) === identity(stat(fd))
  } catch {
    return false
  } finally {
    pins.close()
  }
}
