/**
 * A machine: a private copy of the workspace with a home directory and a
 * temporary directory of its own, for the targets that name it.
 *
 * A CI system starts every job on a machine of its own: a fresh checkout, an
 * empty home, an empty temporary directory, and nothing another job did. The
 * targets that declare `machine: "<name>"` get the same in one build: they
 * share one copy, in the order they run, and no other target sees what they
 * write. The copy is made when the first of them has to run, so a build that
 * answers them all from the cache makes none.
 *
 * @since 1.0.0
 */

import type { SfsWorkspace } from "@smthrs/sandbox"
import * as Data from "effect/Data"
import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Net from "node:net"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import * as PackageTree from "../PackageTree.ts"
import * as ObservedReads from "./ObservedReads.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * One machine of a build: `tree` is its copy of the workspace, under the
 * workspace's own directory name, and `home` and `tmp` are its home and
 * temporary directories. All three are under `directory`.
 *
 * @category models
 * @since 1.0.0
 */
export interface Machine {
  readonly name: string
  readonly directory: string
  readonly tree: string
  readonly home: string
  readonly tmp: string
  readonly sfsLease?: SfsWorkspace.Lease | undefined
}

/**
 * What a fresh checkout of a workspace holds, from the workspace root: every
 * file and link, and every directory on the way to one.
 *
 * @category models
 * @since 1.0.0
 */
export interface Fresh {
  readonly files: ReadonlySet<string>
  readonly directories: ReadonlySet<string>
}

/**
 * Runs git in a directory and answers what it printed.
 *
 * @category models
 * @since 1.0.0
 */
export type Git = (root: string, args: ReadonlyArray<string>) => Promise<string>

/**
 * The variable that names the directory machines are kept in. Without it
 * they are under the user's cache directory.
 *
 * @category constants
 * @since 1.0.0
 */
export const holdingVariable = "SMTHRS_MACHINES"

/**
 * The variable that names the machines a build keeps when it ends, and
 * where: a JSON object from a machine's name to an absolute directory. A
 * kept machine's checkout is copied there as its targets left it, with what
 * each target answered from the cache left put back. A workflow that runs a
 * step after the build, such as an upload of what a job's tests wrote, finds
 * the job's files there.
 *
 * @category constants
 * @since 1.0.0
 */
export const keepVariable = "SMTHRS_KEEP_MACHINES"

/**
 * The machines `environment` asks a build to keep (`keepVariable`), by
 * name, with the directory each goes to; or why the value cannot be read.
 *
 * @category resolution
 * @since 1.0.0
 */
export const toKeep = (
  environment: Readonly<Record<string, string | undefined>>
): ReadonlyMap<string, string> | { readonly problem: string } => {
  const text = environment[keepVariable]
  if (text === undefined || text === "") return new Map()
  const wrong = { problem: `${keepVariable} is not a JSON object from machine names to absolute directories` }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return wrong
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return wrong
  const entries = Object.entries(parsed)
  return entries.every(([, directory]) => typeof directory === "string" && NodePath.isAbsolute(directory))
    ? new Map(entries as ReadonlyArray<readonly [string, string]>)
    : wrong
}

/**
 * Copies a machine's checkout to `directory`, replacing what was there,
 * with its links and the times of its files as they are.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const keep = async (machine: Machine, directory: string): Promise<void> => {
  await remove(directory)
  await Fs.mkdir(NodePath.dirname(directory), { recursive: true })
  await Fs.cp(machine.tree, directory, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
}

/**
 * The variable that names a directory whose contents every machine's home
 * starts with, as a CI image gives every runner the same home.
 *
 * @category constants
 * @since 1.0.0
 */
export const homeVariable = "SMTHRS_MACHINE_HOME"

/**
 * The variable a target on a machine finds the machine's temporary directory
 * by, also when the target sets `TMPDIR` itself. What a tool keeps there for
 * the later targets of its machine is gone with the machine, where a file
 * under `/tmp` would still be there for the next build.
 *
 * @category constants
 * @since 1.0.0
 */
export const temporaryVariable = "SMTHRS_MACHINE_TMP"

/**
 * The names of directories under which a tool run in a checkout no longer
 * reads the checkout as written. Biome 2.6.6 skips every nested `biome.json`
 * of a project that lies under a directory with one of these names, so a lint
 * a CI passes fails on a machine kept there. No part of the path of a
 * machine's checkout has one of them.
 *
 * @category constants
 * @since 1.0.0
 */
export const skippedNames: ReadonlyArray<string> = [".cache", ".git", ".hg", ".output", ".svn", ".yarn", "node_modules"]

/**
 * The first part of `path` that is one of {@link skippedNames}, if any.
 *
 * @category resolution
 * @since 1.0.0
 */
export const skippedPart = (path: string): string | undefined =>
  path.split(/[\\/]+/).find((part) => skippedNames.includes(part))

/** The XDG base directory the variable `name` names, when it names an absolute one. */
const xdg = (environment: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const value = environment[name]
  return value !== undefined && NodePath.isAbsolute(value) ? value : undefined
}

/**
 * The home directory an environment names, or the user's own where it names none, as a container started without
 * `HOME` does. Where the system knows no home either, the temporary directory stands in: machines are kept
 * somewhere, and a build never fails for want of a variable.
 */
const homeOf = (environment: Readonly<Record<string, string | undefined>>): string => {
  const named = environment["HOME"]
  if (named !== undefined && named !== "") return named
  try {
    const own = NodeOs.homedir()
    if (own !== "") return own
  } catch {
    // No home in the environment and none in the user database.
  }
  return NodeOs.tmpdir()
}

/** The directory inside `base`, named by the workspace's path, that holds the workspace's machines. */
const forWorkspace = (base: string, root: string): string =>
  NodePath.join(base, createHash("sha256").update(root).digest("hex").slice(0, 16))

/**
 * Where the machines of the workspace at `root` are kept: one directory for
 * the workspace, named by its path, outside the workspace. A tool that walks
 * up from a machine's copy so never finds a file of the workspace itself.
 * The directory is the same in every build of the workspace, because a
 * record of what a run read names the paths of its home.
 *
 * It is under the user's state directory (`$XDG_STATE_HOME/smthrs/machines`,
 * else `~/.local/state/smthrs/machines`), never the cache directory: Biome
 * does not read a checkout under `~/.cache` as written ({@link skippedNames}).
 *
 * @category resolution
 * @since 1.0.0
 */
export const holding = (root: string, environment: Readonly<Record<string, string | undefined>>): string =>
  forWorkspace(
    environment[holdingVariable] ??
      NodePath.join(
        xdg(environment, "XDG_STATE_HOME") ?? NodePath.join(homeOf(environment), ".local", "state"),
        "smthrs",
        "machines"
      ),
    root
  )

/**
 * Where builds kept the machines of the workspace at `root` before they
 * moved out of the user's cache directory, when the environment names one.
 *
 * @category resolution
 * @since 1.0.0
 */
export const formerHolding = (
  root: string,
  environment: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const cache = xdg(environment, "XDG_CACHE_HOME") ??
    (environment["HOME"] === undefined ? undefined : NodePath.join(environment["HOME"], ".cache"))
  return cache === undefined ? undefined : forWorkspace(NodePath.join(cache, "smthrs", "machines"), root)
}

/** A directory of machines with a part in its path under which a tool skips a project's configuration. */
class MachinesUnderSkipped extends Data.TaggedError("smithers-build/MachinesUnderSkipped")<{
  readonly message: string
}> {}

/** Fails when a part of `path`, the directory machines would be kept in, is one of {@link skippedNames}. */
const refuseSkipped = (path: string): void => {
  const part = skippedPart(path)
  if (part === undefined) return
  throw new MachinesUnderSkipped({
    message: `machines would be kept in ${path}, under a directory named ${part}, where tools such as Biome ` +
      `skip a project's own configuration files. Set ${holdingVariable} to a directory with no part named ` +
      `${skippedNames.join(", ")}.`
  })
}

/** Removes `kept`, and what a build set aside of it to be removed whose removal was stopped with the build's host. */
const clear = async (kept: string): Promise<void> => {
  await remove(kept)
  const beside = NodePath.dirname(kept)
  for (const name of await Fs.readdir(beside).catch(() => [])) {
    if (name.startsWith(`${NodePath.basename(kept)}${setAside}`)) await remove(NodePath.join(beside, name))
  }
}

type MountSupport = { readonly bwrap: string } | { readonly reason: string }

/** Mount setup belongs to the build holding this directory, from prepare through discard. */
const mountViews = new Map<string, {
  readonly path: string
  readonly support: MountSupport
  readonly root: string
  cache?: string
}>()

/** Keep the same workspace and cache paths visible on a fresh machine and one that already ran. */
const setViewCache = (start: Start): void => {
  const view = mountViews.get(start.kept)
  if (view !== undefined) view.cache = NodePath.join(start.root, ...start.cacheDirectory.split("/"))
}

/**
 * Makes the directory the machines of the workspace at `root` are kept in,
 * empty: what an earlier build left there, or in the place builds kept them
 * before ({@link formerHolding}), is removed. Answers its real path. Fails,
 * before anything is removed, when a part of the path is one of
 * {@link skippedNames}.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const prepare = async (
  root: string,
  environment: Readonly<Record<string, string | undefined>>
): Promise<string> => {
  const kept = holding(root, environment)
  refuseSkipped(kept)
  const former = formerHolding(root, environment)
  if (former !== undefined) await clear(former)
  await clear(kept)
  await Fs.mkdir(kept, { recursive: true })
  const real = await Fs.realpath(kept)
  refuseSkipped(real)
  const path = environment["PATH"] ?? ""
  const support = await probeMounts(environment, real, process.platform)
  mountViews.set(real, { root, path, support })
  return real
}

/**
 * What a build says when another build of the same workspace uses its
 * machines and it waits for that one to end ({@link hold}).
 *
 * @category constants
 * @since 1.0.0
 */
export const waitingLine = "smthrs: another run uses this checkout's machines; waiting for it to end"

/**
 * A build's hold on the machines of its workspace ({@link hold}).
 *
 * @category models
 * @since 1.0.0
 */
export interface Held {
  /** Ends the hold, and a build that waits for it goes on. */
  readonly release: () => Promise<void>
}

/** Machines kept where no hold on them can be named. */
class MachinesPathTooLong extends Data.TaggedError("smithers-build/MachinesPathTooLong")<{
  readonly message: string
}> {}

/**
 * Where the hold on the machines kept in `kept` is: a socket beside them,
 * which no build removes with them. A system takes a socket path of a little
 * over 100 bytes, and a build run on a machine keeps its own machines under
 * that machine's home, deeper than that: on Linux such a hold is a socket
 * named apart from the file system, and elsewhere the build fails and says
 * what to set. On Windows it is a named pipe.
 *
 * @category resolution
 * @since 1.0.0
 */
export const holdPath = (kept: string, platform: NodeJS.Platform = process.platform): string => {
  // Windows listens on a named pipe, never on a path of the file system.
  if (platform === "win32") return `\\\\.\\pipe\\smthrs-machines-${createHash("sha256").update(kept).digest("hex")}`
  const path = `${kept}.lock`
  if (Buffer.byteLength(path) <= (platform === "linux" ? 107 : 103)) return path
  if (platform === "linux") return `\0smthrs-machines-${createHash("sha256").update(kept).digest("hex")}`
  throw new MachinesPathTooLong({
    message: `machines would be kept in ${kept}, a path too long for a socket that holds them while a build ` +
      `uses them. Set ${holdingVariable} to a shorter directory.`
  })
}

/** Listens on the socket at `path`: the server, or nothing when the path is taken. */
const listen = (path: string): Promise<Net.Server | undefined> =>
  new Promise((resolve, reject) => {
    const server = Net.createServer()
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(undefined)
      else reject(error)
    })
    server.listen(path, () => resolve(server))
  })

/** The connection to whoever listens on the socket at `path`, or nothing when nobody does. */
const answering = (path: string): Promise<Net.Socket | undefined> =>
  new Promise((resolve) => {
    const socket = Net.connect(path)
    socket.once("connect", () => resolve(socket))
    // Also a reset once connected, which ends the connection as its close does.
    socket.once("error", () => resolve(undefined))
  })

/** Resolves once `connection` is closed: the build at its other end has released its hold or ended. */
const closed = (connection: Net.Socket, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve, reject) => {
    const stop = (): void => {
      connection.destroy()
      reject(signal!.reason)
    }
    signal?.addEventListener("abort", stop, { once: true })
    connection.once("close", () => {
      signal?.removeEventListener("abort", stop)
      resolve()
    })
  })

/** Why nobody answered at a socket's path: its error's code. */
const unanswered = (path: string): Promise<NodeJS.ErrnoException | undefined> =>
  new Promise((resolve) => {
    const socket = Net.connect(path)
    socket.once("connect", () => {
      socket.destroy()
      resolve(undefined)
    })
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error))
  })

const turnPollMs = 5
const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, turnPollMs))

/** A previous version used an empty file and left no owner to check when it died. */
const oldTurnStaleMs = 30_000

class UnrecognizedTurnOwner extends Data.TaggedError("smithers-build/UnrecognizedTurnOwner")<{
  readonly message: string
}> {}

/**
 * File-system operations used to acquire and recover a portable turn.
 *
 * @category models
 * @since 1.0.0
 */
export type TurnFilesystem = Pick<typeof Fs, "mkdir" | "writeFile" | "rename" | "unlink" | "rmdir" | "rm"> & {
  readonly lstat: (path: string) => Promise<NodeFs.Stats>
  readonly readdir: (path: string) => Promise<Array<string>>
}

const occupiedTurnErrors = new Set<string | undefined>(["ENOTEMPTY", "EEXIST"])
const directoryUnlinkErrors = new Set<string | undefined>(["EISDIR", "EPERM"])

/** Reap by the dead owner's unique marker name. A successor's marker has a different name. */
const reapTurn = async (turn: string, fs: TurnFilesystem): Promise<void> => {
  const entries = await fs.readdir(turn).catch(gone)
  for (const entry of entries ?? []) {
    if (!/^[1-9]\d*-[0-9a-f]{16}$/.test(entry)) {
      throw new UnrecognizedTurnOwner({ message: `unrecognized machine turn owner in ${turn}` })
    }
    try {
      process.kill(Number(entry.split("-")[0]), 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") continue
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      await fs.unlink(NodePath.join(turn, entry)).catch(gone)
    }
  }
}

/**
 * Runs `body` while no other build takes or clears the hold at `path`: the two are one turn at a time. A build
 * that cleared a hold nobody answered at, while another bound a new one in its place, would take away a live
 * hold, and two builds would then use the same machines.
 *
 * On Linux the turn is a socket named apart from the file system, which the system takes away when its build
 * ends, however it ends. Elsewhere each contender renames a directory holding its unique marker onto the lock
 * path. POSIX permits this only when the destination is absent or empty. A live owner keeps its marker for
 * the whole turn. A crashed owner can be reaped by its exact marker name without touching a successor. A hold that is
 * itself named apart from the file system (a pipe, a socket of Linux's own names) leaves nothing behind to clear,
 * and needs no turn.
 */
const inTurn = async <A>(
  path: string,
  body: () => Promise<A>,
  signal?: AbortSignal,
  platform = process.platform,
  fs: TurnFilesystem = Fs
): Promise<A> => {
  if (platform === "win32" || path.startsWith("\0")) return body()
  if (platform === "linux") {
    const name = `\0smthrs-machines-turn-${createHash("sha256").update(path).digest("hex")}`
    for (;;) {
      signal?.throwIfAborted()
      const server = await listen(name)
      if (server === undefined) {
        await nextTurn()
        continue
      }
      try {
        return await body()
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  }
  const turn = `${path}.turn`
  const owner = `${process.pid}-${randomBytes(8).toString("hex")}`
  const ready = `${turn}-${owner}`
  await fs.mkdir(ready)
  let acquired = false
  try {
    await fs.writeFile(NodePath.join(ready, owner), "")
    for (;;) {
      signal?.throwIfAborted()
      try {
        await fs.rename(ready, turn)
        acquired = true
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOTDIR") {
          // A legacy file lock can only be unlinked as a file. A successor publishes a directory.
          const old = await fs.lstat(turn).catch(gone)
          if (old && !old.isFile() && !old.isDirectory()) throw error
          if (old?.isFile() && Date.now() - old.mtimeMs > oldTurnStaleMs) {
            await fs.unlink(turn).catch(async (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return
              // POSIX permits either of these errors when a successor published its directory first.
              if (
                directoryUnlinkErrors.has(error.code) && (await fs.lstat(turn).catch(gone))?.isDirectory() !== false
              ) {
                return
              }
              throw error
            })
          }
        } else if (occupiedTurnErrors.has(code)) await reapTurn(turn, fs)
        else throw error
      }
      await nextTurn()
    }
    return await body()
  } finally {
    if (acquired) {
      await fs.unlink(NodePath.join(turn, owner))
      // Another contender can replace the empty directory before this rmdir. Its nonempty turn stays put.
      await fs.rmdir(turn).catch((error: NodeJS.ErrnoException) => {
        if (!occupiedTurnErrors.has(error.code)) gone(error)
      })
    } else await fs.rm(ready, { recursive: true, force: true })
  }
}

/**
 * Takes away a hold at `path` whose build ended without releasing it, as one that was killed does: its socket
 * is still there and nobody listens on it. It is asked once more inside the turn every build takes a hold in
 * ({@link inTurn}), and taken away only when the system says nobody listens there: a hold another build took
 * meanwhile answers, and stays. No build can take the hold between the question and the removal, so a live hold
 * is never moved or removed, and a path nobody holds is never left with two builds that each believe they do.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const unstale = async (
  path: string,
  signal?: AbortSignal,
  platform = process.platform,
  fs: TurnFilesystem = Fs
): Promise<void> => {
  const reason = await inTurn(
    path,
    async () => {
      const reason = await unanswered(path)
      if (reason?.code === "ECONNREFUSED") await Fs.rm(path, { force: true })
      return reason
    },
    signal,
    platform,
    fs
  )
  if (reason !== undefined && reason.code !== "ECONNREFUSED") await nextTurn()
}

/**
 * Holds the machines of the workspace at `root` for one build until it
 * releases them or ends. Two builds of one workspace at once would each empty
 * and make the same machines, and a step of one would fail on a checkout the
 * other removed, so a second build waits here for the first to end, and says
 * so once with `waiting`. The hold is a socket the build listens on beside
 * where the machines are kept: the system closes it when the build ends,
 * however it ends, and a waiting build connected to it learns so at once. A
 * build that waits stops when `signal` is aborted.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const hold = async (
  root: string,
  environment: Readonly<Record<string, string | undefined>>,
  waiting: () => void,
  signal?: AbortSignal
): Promise<Held> => {
  const kept = holding(root, environment)
  refuseSkipped(kept)
  const path = holdPath(kept)
  await Fs.mkdir(NodePath.dirname(kept), { recursive: true })
  let said = false
  for (;;) {
    signal?.throwIfAborted()
    const server = await inTurn(path, () => listen(path), signal)
    if (server !== undefined) return held(server)
    const other = await answering(path)
    if (other === undefined) {
      await unstale(path, signal)
      continue
    }
    if (!said) waiting()
    said = true
    await closed(other, signal)
  }
}

/** The hold of a build that listens on `server`: the builds waiting for it are connected until it is released. */
const held = (server: Net.Server): Held => {
  const waiters = new Set<Net.Socket>()
  server.on("connection", (waiter) => {
    const forget = (): void => {
      waiters.delete(waiter)
    }
    waiters.add(waiter)
    // A connection that fails is closed next: either way the build at its other end waits no more.
    waiter.on("error", forget)
    waiter.on("close", forget)
    waiter.unref()
  })
  server.unref()
  return {
    release: () =>
      new Promise((resolve) => {
        // Closing the server removes its socket.
        server.close(() => resolve())
        for (const waiter of waiters) waiter.destroy()
      })
  }
}

/**
 * The machine named `name` among those kept in `kept`, for the workspace at
 * `root`. Nothing is made.
 *
 * @category resolution
 * @since 1.0.0
 */
export const named = (kept: string, root: string, name: string): Machine => {
  // Keep this in sync with Summary.machinePaths. A long matrix name can exhaust the Unix socket
  // path limit before a job even appends its socket filename to TMPDIR.
  const readable = name.replaceAll(/[^A-Za-z0-9._-]+/g, "-")
  const hash = createHash("sha256").update(name).digest("hex")
  const leaf = readable.length <= 7 ? `${readable}-${hash.slice(0, 8)}` : hash.slice(0, 16)
  const directory = NodePath.join(kept, leaf)
  return {
    name,
    directory,
    tree: NodePath.join(directory, "w", NodePath.basename(root)),
    home: NodePath.join(directory, "home"),
    tmp: NodePath.join(directory, "tmp")
  }
}

/** A path a machine does not have, with the code a missing file carries. */
class MachinePathMissing extends Data.TaggedError("smithers-build/MachinePathMissing")<{
  readonly message: string
  readonly code: "ENOENT"
}> {}

const under = (path: string, directory: string): boolean => path === directory || path.startsWith(`${directory}/`)

/**
 * What a fresh checkout of the workspace at `root` holds, or `undefined`
 * when the workspace is not the root of a git checkout.
 *
 * It is what git tracks, as the working tree has it now, and every other
 * file the standard Git excludes do not leave out: what a commit made now would hold.
 * An installed `node_modules` or a build's output is in no fresh checkout.
 * The cache directory is the build's own and never part of it.
 *
 * @category resolution
 * @since 1.0.0
 */
export const fresh = async (
  root: string,
  cacheDirectory: string,
  git: Git = PackageTree.runGit
): Promise<Fresh | undefined> => {
  if (!NodeFs.existsSync(NodePath.join(root, ".git"))) return undefined
  const listed = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  const files = new Set<string>()
  const directories = new Set<string>()
  // ls-files emits root-relative paths in Git's slash-separated form. Normalize
  // the common prefix once on POSIX, including the trailing separator.
  const prefix = NodePath.join(root, "./")
  for (const name of listed.split("\0")) {
    if (name === "" || under(name, cacheDirectory)) continue
    // A tracked file the working tree no longer holds is in no copy of it.
    const path = process.platform === "win32" ? NodePath.join(root, name) : prefix + name
    const stats = NodeFs.lstatSync(path, { throwIfNoEntry: false })
    if (stats === undefined) continue
    // A submodule is a directory git names as one entry: a fresh checkout holds it empty.
    if (stats.isDirectory()) directories.add(name)
    else files.add(name)
    for (let parent = NodePath.posix.dirname(name); parent !== "."; parent = NodePath.posix.dirname(parent)) {
      if (directories.has(parent)) break
      directories.add(parent)
    }
  }
  return { files, directories }
}

/**
 * A link in a machine's home: its path from the home, and where it leads.
 *
 * @category models
 * @since 1.0.0
 */
export interface Link {
  readonly path: string
  readonly target: string
}

/**
 * What a machine is made from, beside its name: the workspace, what a fresh
 * checkout of it holds, the directory machines are kept in, and what its home
 * starts with.
 *
 * @category models
 * @since 1.0.0
 */
export interface Start {
  readonly root: string
  readonly cacheDirectory: string
  readonly held: Fresh | undefined
  readonly kept: string
  readonly homeTemplate?: string | undefined
  readonly links?: ReadonlyArray<Link> | undefined
}

/**
 * The links of a machine's home among the links a confined run is given for
 * its private directories: those under `home/`, from the home.
 *
 * @category resolution
 * @since 1.0.0
 */
export const homeLinks = (links: ReadonlyArray<Link>): ReadonlyArray<Link> =>
  links.flatMap((link) =>
    link.path.startsWith("home/") ? [{ path: link.path.slice("home/".length), target: link.target }] : []
  )

/** What is at a path of a machine that is not made: a path of the host, a directory with its names, a link, or nothing. */
type Found =
  | { readonly at: string }
  | { readonly names: ReadonlyArray<string> }
  | { readonly link: string }
  | undefined

/**
 * The host as a machine that is not made yet would find it: the measurement
 * and the reads `ObservedReads.changed` asks with.
 *
 * A machine is made only for a target that runs, so a record is first held
 * against what the machine would start with. A path of the workspace that a
 * fresh checkout does not hold is missing; the cache directory and the
 * repository's own store are there, as they are in every copy. Under the
 * directory machines are kept in, every machine has its three directories:
 * the tree, an empty temporary directory, and a home that holds the template
 * and the links and nothing else. Any other path is the host's.
 *
 * @category resolution
 * @since 1.0.0
 */
export const unmade = (
  start: Start,
  measured: (path: string) => string = ObservedReads.measure,
  io: ObservedReads.Io = ObservedReads.defaultIo
): { readonly measured: (path: string) => string; readonly io: ObservedReads.Io } => {
  setViewCache(start)
  const { cacheDirectory, held, kept, root } = start
  const inWorkspace = (name: string): boolean =>
    held === undefined || name === "" || held.files.has(name) || held.directories.has(name) ||
    under(name, cacheDirectory) || under(name, ".git")
  const there = (path: string): boolean => {
    try {
      io.lstat(path)
      return true
    } catch {
      return false
    }
  }
  const namesIn = (path: string): ReadonlyArray<string> => {
    try {
      return io.readdir(path)
    } catch {
      return []
    }
  }
  const template = start.homeTemplate
  // A link never replaces what the template holds.
  // Snapshot template collisions now. With no template a workspace-only hit never needs the toolchain.
  let placed = template === undefined
    ? undefined
    : (start.links ?? []).filter((link) => !there(NodePath.join(template, link.path)))
  /** A path of a machine's home, from the home. */
  const inHome = (name: string): Found => {
    placed ??= [...(start.links ?? [])]
    const link = placed.find((each) => under(name, each.path))
    if (link !== undefined) {
      return name === link.path ? { link: link.target } : { at: link.target + name.slice(link.path.length) }
    }
    const copied = template === undefined ? undefined : name === "" ? template : NodePath.join(template, name)
    // The directories on the way to a link are made with it.
    const heads = placed.flatMap((each) =>
      name === "" ? [each.path.split("/")[0]!] : each.path.startsWith(`${name}/`)
        ? [each.path.slice(name.length + 1).split("/")[0]!]
        : []
    )
    if (name === "" || heads.length > 0) {
      return { names: [...new Set([...(copied === undefined ? [] : namesIn(copied)), ...heads])] }
    }
    return copied === undefined ? undefined : { at: copied }
  }
  const find = (path: string): Found => {
    if (under(path, root)) return inWorkspace(path.slice(root.length + 1)) ? { at: path } : undefined
    if (!under(path, kept) || path === kept) return { at: path }
    const [, part, ...rest] = path.slice(kept.length + 1).split("/")
    if (part === undefined) return { names: ["home", "tmp", "w"] }
    if (part === "home") return inHome(rest.join("/"))
    if (part === "tmp") return rest.length === 0 ? { names: [] } : undefined
    if (part !== "w" || rest.length > 1 || (rest.length === 1 && rest[0] !== NodePath.basename(root))) return undefined
    return rest.length === 0 ? { names: [NodePath.basename(root)] } : { at: root }
  }
  const missing = (path: string): MachinePathMissing =>
    new MachinePathMissing({ message: `ENOENT: no such file or directory, lstat '${path}'`, code: "ENOENT" })
  const possibleDirectories = (path: string): ReadonlyArray<string> => {
    // In the Git workspace the projected children are a subset of the real ones.
    // Skip regular files but still check visibility and lstat for directory candidates.
    // An undecodable name might refer to a different entry after conversion to a string.
    if (io === ObservedReads.defaultIo) {
      try {
        return NodeFs.readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() || entry.name.includes("\uFFFD"))
          .map((entry) => entry.name)
      } catch {
        // An entry of unknown type can disappear while readdir looks it up.
      }
    }
    return io.readdir(path)
  }
  return {
    measured: (path) => {
      const found = find(path)
      if (found === undefined) return "-"
      if ("names" in found) return "d"
      return "link" in found ? `l:${found.link}` : measured(found.at)
    },
    io: {
      ...io,
      lstat: (path) => {
        const found = find(path)
        if (found === undefined) throw missing(path)
        const stats = io.lstat("at" in found ? found.at : kept)
        // A link of the home is a link: a directory's stats for it would count it among its directory's
        // directories, which the count of those leaves it out of.
        if ("link" in found) {
          return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
            mode: NodeFs.constants.S_IFLNK | 0o777,
            nlink: 1,
            size: Buffer.byteLength(found.link),
            isFile: () => false,
            isDirectory: () => false,
            isSymbolicLink: () => true
          })
        }
        // make creates the checkout root with mkdir, as stageFresh does for Git directories.
        // Their modes follow the same defaults as the newly prepared parent, even when the
        // source has other permissions. A plain recursive copy preserves nested directory modes.
        const created = "at" in found && stats.isDirectory() &&
          (found.at === root || (under(path, root) && held?.directories.has(path.slice(root.length + 1))))
        const mode = created ? io.lstat(kept).mode : stats.mode
        if ("names" in found || ("at" in found && under(path, root) && held !== undefined && stats.isDirectory())) {
          const entries = "names" in found ? found.names : possibleDirectories(found.at)
          let subdirs = 0
          for (const name of entries) {
            const child = find(`${path}/${name}`)
            if (child === undefined || "link" in child) continue
            if ("names" in child) subdirs += 1
            else {
              try {
                if (io.lstat(child.at).isDirectory()) subdirs += 1
              } catch {
                // Gone between readdir and lstat.
              }
            }
          }
          return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
            mode,
            nlink: 2 + subdirs
          })
        }
        return created ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mode }) : stats
      },
      readdir: (path) => {
        const found = find(path)
        if (found === undefined) throw missing(path)
        if ("names" in found) return found.names
        if ("link" in found) return io.readdir(found.link)
        return io.readdir(found.at).filter((name) => find(`${path}/${name}`) !== undefined)
      }
    }
  }
}

/**
 * The calls that remove a directory. A caller that needs another answer from one of them passes its own.
 *
 * @category models
 * @since 1.0.0
 */
export type Removal = Pick<typeof Fs, "lstat" | "chmod" | "readdir" | "rm">

/** Passes over a path that is gone: whoever took it away did what was wanted. Any other failure is thrown. */
const gone = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== "ENOENT") throw error
  return undefined
}

/**
 * Makes every directory under `path` one its owner can list and write, so that it can be removed. Another
 * remover can be at work on the same directory, as the command a build left to remove its machines is when the
 * next build starts: a directory it takes away between two calls here is passed over.
 */
const unlock = async (path: string, fs: Removal): Promise<void> => {
  const stats = await fs.lstat(path).catch(() => undefined)
  if (stats === undefined || !stats.isDirectory()) return
  await fs.chmod(path, stats.mode | 0o700).catch(gone)
  for (const name of await fs.readdir(path).catch(gone) ?? []) await unlock(NodePath.join(path, name), fs)
}

/**
 * Removes a machine, or every machine kept in a directory. A tool can leave
 * a directory nothing can be removed from, as Go leaves its module cache, so
 * directories are made writable first.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const remove = async (directory: string, fs: Removal = Fs): Promise<void> => {
  try {
    await fs.rm(directory, { recursive: true, force: true })
  } catch {
    await unlock(directory, fs)
    await fs.rm(directory, { recursive: true, force: true })
  }
}

/** What follows the name of a directory of machines that a build set aside to be removed. */
const setAside = ".gone-"

/**
 * The command that removes a directory and everything in it, also where a
 * tool left a directory nothing can be removed from.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const remover = (directory: string): readonly [string, ...Array<string>] => [
  "/bin/sh",
  "-c",
  "rm -rf \"$1\" 2>/dev/null || { chmod -R u+rwx \"$1\" 2>/dev/null; rm -rf \"$1\"; }",
  "sh",
  directory
]

/**
 * Starts a command that nobody waits for: it goes on when this program ends.
 * `failed` is called when the command could not be started.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const startApart = (argv: readonly [string, ...Array<string>], failed: () => void): void => {
  const [program, ...rest] = argv
  const child = spawn(program, rest, { detached: true, stdio: "ignore" })
  child.on("error", failed)
  child.unref()
}

/**
 * Removes the directory a build's machines were kept in, without the build
 * waiting for it. The machines of a job hold everything the job installed
 * and built, and removing them took a second of a run that had nothing left
 * to do: on a CI runner, which is thrown away, a second nobody needed.
 *
 * The directory is renamed first, so it is gone for whatever looks next, and
 * a command that nobody waits for removes it. Where that command is stopped
 * with the build's host, as in a jail, the next build of the workspace
 * removes what is left ({@link prepare}). Windows has no such command, and a
 * directory that cannot be renamed is removed here and now.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const discard = async (
  directory: string,
  start: typeof startApart = startApart,
  platform: NodeJS.Platform = process.platform
): Promise<void> => {
  mountViews.delete(directory)
  if (platform === "win32") return remove(directory)
  const gone = `${directory}${setAside}${process.pid}-${randomBytes(4).toString("hex")}`
  try {
    await Fs.rename(directory, gone)
  } catch {
    return remove(directory)
  }
  start(remover(gone), () => {
    void remove(gone).catch(() => undefined)
  })
}

/** How many files are copied at once. */
const copies = 64

const inBatches = async <A>(items: ReadonlyArray<A>, each: (item: A) => Promise<void>): Promise<void> => {
  for (let start = 0; start < items.length; start += copies) {
    const batch = items.slice(start, start + copies).map(each)
    try {
      await Promise.all(batch)
    } catch (cause) {
      // Let every operation finish before cleanup can discard a partially staged tree.
      await Promise.allSettled(batch)
      throw cause
    }
  }
}

/** Copies one file or link. A file system that can share a file's blocks does, so the copy costs no space. */
const copy = async (from: string, to: string): Promise<void> => {
  // Probe each entry as we enqueue its copy. At most one batch of these short checks runs before
  // yielding, and the copies themselves stay on the worker pool. A link can change since fresh().
  const stats = NodeFs.lstatSync(from)
  if (stats.isSymbolicLink()) await Fs.symlink(await Fs.readlink(from), to)
  else await Fs.copyFile(from, to, NodeFs.constants.COPYFILE_FICLONE)
}

const copyIfThere = async (from: string, to: string): Promise<void> => {
  if (!NodeFs.existsSync(from)) return
  await Fs.mkdir(NodePath.dirname(to), { recursive: true })
  await Fs.cp(from, to, { recursive: true, dereference: true })
}

/** Strip userinfo and credential query parameters while preserving the spelling of public URL components. */
const publicUrls = (line: string): string =>
  line.replace(/[a-z][a-z0-9+.-]*:\/\/(?:\\.|[^\s"\\])+/gi, (url) => {
    const clean = url.replace(/^([^:]+:\/\/)[^/?#]*@/, "$1")
    return clean.replace(/\?([^#]*)/, (_query, value: string) => {
      const keep = value.split("&").filter((parameter) => {
        const key = new URLSearchParams(parameter).keys().next().value ?? ""
        return !/(pass|token|secret|credential|authorization|signature|api[-_]?key|(?:^|[-_])(sig|key|auth)(?:$|[-_]))/i
          .test(key)
      })
      return keep.length > 0 ? `?${keep.join("&")}` : ""
    })
  })

const credentialSections = new Set(["credential", "include", "includeif"])
const credentialKey = /pass|token|secret|^(extraheader|helper|sshcommand|cookiefile)$/i

/** The quote state to carry onto the next physical line, or undefined when this logical value ends. */
const continuation = (line: string, quoted: boolean): boolean | undefined => {
  for (let at = 0; at < line.length; at++) {
    const char = line[at]
    if (char === "\\") {
      if (++at === line.length) return quoted
    } else if (char === "\"") quoted = !quoted
    else if (!quoted && (char === "#" || char === ";")) break
  }
  return undefined
}

/**
 * A repository's configuration without credential settings, includes or authenticated URL rewrites.
 * Read continued values together so that split URL credentials are sanitized as Git would read them.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const withoutCredentials = (config: string): string => {
  const kept: Array<string> = []
  let sectionStart = 0
  let name = ""
  let dropped = false
  const lines = config.split(/\r?\n/)
  for (let at = 0; at < lines.length; at++) {
    const first = at
    let part = lines[at]!
    let line = ""
    let quoted = continuation(part, false)
    while (quoted !== undefined && at + 1 < lines.length) {
      line += part.slice(0, -1)
      part = lines[++at]!
      quoted = continuation(part, quoted)
    }
    line += part
    const header = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line)
    if (header !== null) {
      sectionStart = kept.length
      name = header[1]!.split(".")[0]!.toLowerCase()
      dropped = credentialSections.has(name)
    }
    const clean = publicUrls(line)
    if (name === "url" && clean !== line) {
      kept.length = sectionStart
      dropped = true
    }
    if (dropped) continue
    const setting = line.slice(header?.[0].length ?? 0)
    const key = /^\s*([A-Za-z][A-Za-z0-9-]*)/.exec(setting)?.[1]
    // A proxy may omit its scheme. Drop an authenticated value in that form as a whole,
    // including quoted or continued credentials that a URL parser cannot safely split.
    const privateProxy = /^\s*proxy\s*=/i.test(setting) && setting.includes("@") &&
      !/^\s*proxy\s*=\s*"?[a-z][a-z0-9+.-]*:\/\//i.test(setting)
    if (privateProxy || (key !== undefined && credentialKey.test(key))) {
      if (header !== null) kept.push(publicUrls(header[0]))
    } else if (clean !== line) kept.push(clean)
    else for (let n = first; n <= at; n++) kept.push(lines[n]!)
  }
  return kept.join("\n")
}

/**
 * Gives the copy at `tree` a repository of its own for the checkout at
 * `root`: the same commit checked out, the same branches, tags and remotes,
 * the same index, and the same objects, which it reads from the workspace's
 * store and never writes there. What a target does with git in the copy
 * (a commit, a tag, a changed configuration, a hook) stays in the copy.
 */
const repository = async (root: string, tree: string, git: Git): Promise<void> => {
  const dirs = (await git(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir"])).trim().split(/\r?\n/)
  const own = (dirs[0] ?? "").trim()
  const common = NodePath.resolve(root, (dirs[1] ?? own).trim())
  const store = NodePath.join(tree, ".git")
  for (const directory of ["objects/info", "objects/pack", "refs/heads", "refs/tags", "info"]) {
    await Fs.mkdir(NodePath.join(store, directory), { recursive: true })
  }
  await Fs.writeFile(NodePath.join(store, "objects", "info", "alternates"), `${NodePath.join(common, "objects")}\n`)
  for (const name of ["packed-refs", "shallow", "refs", "info"]) {
    await copyIfThere(NodePath.join(common, name), NodePath.join(store, name))
  }
  for (const name of await Fs.readdir(own)) {
    // The index, and the shared part a split index names.
    if (name === "HEAD" || name === "index" || name.startsWith("sharedindex.")) {
      await Fs.copyFile(NodePath.join(own, name), NodePath.join(store, name))
    }
  }
  // The copy's configuration holds nothing that lets a step act as the person whose checkout this is.
  const config = NodePath.join(store, "config")
  const text = await Fs.readFile(NodePath.join(common, "config"), "utf8").catch(gone)
  if (text !== undefined) {
    const sanitized = withoutCredentials(text)
    await Fs.writeFile(config, sanitized, { flag: "wx" })
    // A submodule's store says where its working tree is. The copy's is where the copy is.
    if (/worktree/i.test(sanitized)) {
      await git(tree, ["config", "--unset", "core.worktree"]).catch(() => undefined)
    }
  }
}

/**
 * Materialize exactly Git's fresh file set once before sharing an immutable
 * machine base. An unrestricted scan could include ignored build results.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const stageFresh = async (root: string, tree: string, held: Fresh): Promise<void> => {
  await Fs.mkdir(tree, { recursive: true })
  // Git can list children before parents. Finish each depth before starting the next, without
  // making independent sibling directories wait on one another.
  const levels: Array<Array<string>> = []
  for (const directory of held.directories) {
    const depth = directory.split("/").length - 1
    const level = levels[depth] ??= []
    level.push(directory)
  }
  for (const level of levels) {
    if (level !== undefined) await inBatches(level, (name) => Fs.mkdir(NodePath.join(tree, name)))
  }
  await inBatches([...held.files], (name) => copy(NodePath.join(root, name), NodePath.join(tree, name)))
}

/**
 * Makes a machine: removes what an earlier build left where it goes, copies
 * the workspace at `root` into its tree, and makes its home and its
 * temporary directory.
 *
 * The tree holds what `held` names, a fresh checkout, with a repository of
 * its own. A workspace that is no git checkout is copied whole, apart from
 * the cache directory and a `.jj` store, which two working copies cannot
 * share. The home starts with a copy of `homeTemplate` when one is given,
 * and with `links`: each is a path under the home and the directory it leads
 * to, which puts a version manager's home where its shims look for it.
 *
 * @category lifecycle
 * @since 1.0.0
 */
export const make = async (
  options: Start & {
    readonly machine: Machine
    readonly git?: Git | undefined
    readonly sfsLease?: SfsWorkspace.Lease | undefined
  }
): Promise<Machine> => {
  setViewCache(options)
  const { held, machine, root, sfsLease } = options
  const useMountedSfs = sfsLease !== undefined && sfsLease.backend !== "clone-fallback"
  const targetMachine: Machine = useMountedSfs
    ? { ...machine, tree: sfsLease.root, sfsLease }
    : sfsLease !== undefined
    ? { ...machine, sfsLease }
    : machine
  await remove(targetMachine.directory)
  await Fs.mkdir(targetMachine.tmp, { recursive: true })
  if (useMountedSfs) {
    // The SFS mount already exposes the lazy private CoW tree; attach only sanitized
    // repository metadata (alternates + credential-stripped config) when backed by git.
    if (held !== undefined) {
      await Fs.rm(NodePath.join(targetMachine.tree, ".git"), { recursive: true, force: true })
      await repository(root, targetMachine.tree, options.git ?? PackageTree.runGit)
    }
  } else {
    await Fs.mkdir(targetMachine.tree, { recursive: true })
    if (held === undefined) {
      const skipped = new Set([NodePath.join(root, ...options.cacheDirectory.split("/")), NodePath.join(root, ".jj")])
      await Fs.cp(root, targetMachine.tree, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) => !skipped.has(source)
      })
    } else {
      await stageFresh(root, targetMachine.tree, held)
      await repository(root, targetMachine.tree, options.git ?? PackageTree.runGit)
    }
  }
  if (options.homeTemplate === undefined) await Fs.mkdir(targetMachine.home, { recursive: true })
  else await Fs.cp(options.homeTemplate, targetMachine.home, { recursive: true, verbatimSymlinks: true })
  for (const link of options.links ?? []) {
    const path = NodePath.join(targetMachine.home, link.path)
    await Fs.mkdir(NodePath.dirname(path), { recursive: true })
    await Fs.symlink(link.target, path).catch(() => undefined)
  }
  return targetMachine
}

/**
 * What a target that runs on a machine is told in place of the host's
 * values: its home, its cache, configuration, data and state directories
 * (under that home, where a tool looks when none is named), its temporary
 * directory, and where git stops looking for a repository above its tree. A
 * host's own `XDG_CONFIG_HOME` would otherwise reach every machine, and what
 * one machine's tool wrote there another would read. The temporary directory
 * is also named by `temporaryVariable`, which a target has no reason to set.
 *
 * @category rendering
 * @since 1.0.0
 */
export const environment = (machine: Machine): Readonly<Record<string, string>> => ({
  HOME: machine.home,
  XDG_CACHE_HOME: NodePath.join(machine.home, ".cache"),
  XDG_CONFIG_HOME: NodePath.join(machine.home, ".config"),
  XDG_DATA_HOME: NodePath.join(machine.home, ".local", "share"),
  XDG_STATE_HOME: NodePath.join(machine.home, ".local", "state"),
  TMPDIR: machine.tmp,
  TMP: machine.tmp,
  TEMP: machine.tmp,
  [temporaryVariable]: machine.tmp,
  GIT_CEILING_DIRECTORIES: NodePath.dirname(machine.tree)
})

/**
 * The variable that says two machines must never share a `/tmp`: set to
 * `required`, a build on a host that gives a machine no `/tmp` of its own
 * runs the targets of one machine there and fails the targets of every other
 * machine, with the reason. Without it they share the host's `/tmp` and the
 * build says so. A workflow that runs the jobs of a CI on one runner sets it:
 * two jobs of a CI never share a `/tmp`.
 *
 * @category constants
 * @since 1.0.0
 */
export const ownTmpVariable = "SMTHRS_MACHINE_OWN_TMP"

/**
 * Set to `step` by a replay: where nothing keeps a job's programs in a
 * namespace or reaps them (macOS), what a step leaves running ends with the
 * step, as in the replay's baseline. Without it, as on a CI runner, it lives
 * until the job's last step has ended, and ends then.
 *
 * @category constants
 * @since 1.0.0
 */
export const leftEndsVariable = "SMTHRS_LEFT_ENDS"

/**
 * Why a target of `machine` cannot run where the host gives no `/tmp` of its
 * own and `other`, another machine, has used the host's in this build.
 *
 * @category rendering
 * @since 1.0.0
 */
export const sharedRefusal = (machine: string, other: string, reason: string): string =>
  `machine ${machine} needs a ${sharedTmp} of its own, and this host gives none (${reason}); ` +
  `machine ${other} has used the host's in this build, so it would see what that one left there`

/**
 * The directory every program finds its temporary files in when it names
 * none: a program that writes `/tmp/x` asks for no `TMPDIR`.
 *
 * @category constants
 * @since 1.0.0
 */
export const sharedTmp = "/tmp"

/**
 * The entries of `/tmp` that hold one of `paths`, each once: `/tmp/work` for
 * `/tmp/work/home/x`. A build can keep its workspace, its machines or its
 * tools under `/tmp`, as a program that works in a temporary directory does,
 * and a target that finds another directory at `/tmp` must still find them.
 *
 * An entry that is not there is left out: bubblewrap refuses to put back a
 * path it cannot find, and a `PATH` can name one. npx puts the
 * `node_modules/.bin` of every directory above the one it starts in on
 * `PATH`, so a build started under `/tmp` names `/tmp/node_modules`.
 *
 * @category resolution
 * @since 1.0.0
 */
export const inSight = (
  paths: ReadonlyArray<string>,
  exists: (path: string) => boolean = NodeFs.existsSync
): ReadonlyArray<string> =>
  [
    ...new Set(paths.flatMap((path) => {
      const name = path.startsWith(`${sharedTmp}/`) ? path.slice(sharedTmp.length + 1).split("/")[0]! : ""
      return name === "" ? [] : [`${sharedTmp}/${name}`]
    }))
  ].filter(exists).sort(byCodeUnit)

/**
 * The command that runs `argv` with the machine's temporary directory in
 * place of `/tmp`, through `bwrap`, a bubblewrap that starts on this host
 * ({@link mounting}). Every other path is the host's, as it is without, and
 * so is each entry of `/tmp` in `sight` ({@link inSight}), put back where it
 * was. So a target that writes `/tmp/x` writes the machine's own, and the
 * targets of another machine never find it, as two jobs of a workflow never
 * share a `/tmp`.
 *
 * @category rendering
 * @since 1.0.0
 */
export const withOwnTmp = (
  bwrap: string,
  machine: Machine,
  argv: ReadonlyArray<string>,
  sight: ReadonlyArray<string> = [],
  recorder?: string
): [string, ...Array<string>] => [
  bwrap,
  "--dev-bind",
  "/",
  "/",
  ...tmpBinds(machine, sight, recorder),
  "--die-with-parent",
  "--",
  ...argv
]

// An absolute CLI installation under /tmp need not be on PATH. Keep its
// recorder executable without exposing any other file in the installation.
const hiddenRecorder = (sight: ReadonlyArray<string>, recorder?: string): ReadonlyArray<string> =>
  recorder?.startsWith(`${sharedTmp}/`) && !sight.some((root) => recorder === root || recorder.startsWith(`${root}/`))
    ? [recorder]
    : []

/**
 * The bubblewrap mounts that give a command the machine's temporary
 * directory at `/tmp`, with each entry of `sight` put back where it was
 * ({@link withOwnTmp}).
 *
 * @category rendering
 * @since 1.0.0
 */
export const tmpBinds = (
  machine: Machine,
  sight: ReadonlyArray<string> = [],
  recorder?: string
): ReadonlyArray<string> => [
  "--bind",
  machine.tmp,
  sharedTmp,
  ...sight.flatMap((entry) => ["--bind", entry, entry]),
  ...hiddenRecorder(sight, recorder).flatMap((file) => ["--ro-bind", file, file])
]

/**
 * Why `bwrap` cannot hold a job's processes on this host, or `undefined`
 * when it can: start a command as the second process of a process namespace
 * of its own, with a `/proc` of that namespace, tried once in `directory`. A
 * container that gives no process a namespace of its own, or a jail that does
 * not nest one, cannot.
 *
 * @category resolution
 * @since 1.0.0
 */
export const keeping = async (
  bwrap: string,
  directory: string,
  environment: Readonly<Record<string, string | undefined>>
): Promise<string | undefined> => {
  const tried = [bwrap, "--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true"]
  const started = await new Promise<boolean>((resolve) => {
    execFile(
      tried[0]!,
      tried.slice(1),
      { cwd: directory, env: { PATH: environment["PATH"] }, timeout: 30_000 },
      (error) => {
        resolve(error === null)
      }
    )
  })
  return started ? undefined : `${bwrap} cannot give a process a process namespace of its own here`
}

/**
 * Waits until `child` listens on the socket `name` in `directory`: `true`
 * once the socket is there, `false` when the child ended first or did not
 * listen within `limitMs`.
 *
 * @category resolution
 * @since 1.0.0
 */
export const listening = async (
  directory: string,
  name: string,
  child: { readonly exitCode: number | null; readonly signalCode: string | null },
  limitMs = 10_000
): Promise<boolean> => {
  const until = Date.now() + limitMs
  for (;;) {
    if (NodeFs.existsSync(NodePath.join(directory, name))) return true
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > until) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * Where a run that was given the machine's temporary directory at `/tmp`
 * found each directory, for the recorder: the entries in `sight` where they
 * are, and everything else under `/tmp` in the machine's temporary directory.
 * The first that holds a path says where it is.
 *
 * @category rendering
 * @since 1.0.0
 */
export const mountsOf = (
  tmp: string,
  sight: ReadonlyArray<string>,
  recorder?: string
): ReadonlyArray<readonly [at: string, from: string]> => [
  ...[...sight, ...hiddenRecorder(sight, recorder)].map((entry) => [entry, entry] as const),
  [sharedTmp, tmp]
]

/**
 * The bubblewrap on `PATH` that gives a command a `/tmp` of its own on this
 * host, tried once on `directory`, or why there is none: another system than
 * Linux, no `bwrap`, or a host that refuses an unprivileged process a mount
 * of its own, as a container often does.
 *
 * @category resolution
 * @since 1.0.0
 */
export const mounting = async (
  environment: Readonly<Record<string, string | undefined>>,
  directory: string,
  platform: string = process.platform
): Promise<MountSupport> => {
  const prepared = mountViews.get(directory)
  if (prepared !== undefined && platform === process.platform && prepared.path === (environment["PATH"] ?? "")) {
    return Promise.resolve(prepared.support)
  }
  return probeMounts(environment, directory, platform)
}

const probeMounts = async (
  environment: Readonly<Record<string, string | undefined>>,
  directory: string,
  platform: string
): Promise<MountSupport> => {
  if (platform !== "linux") return { reason: `a private ${sharedTmp} needs bubblewrap, which runs only on Linux` }
  let bwrap: string | undefined
  for (const each of (environment["PATH"] ?? "").split(NodePath.delimiter)) {
    if (each === "") continue
    const candidate = NodePath.join(each, "bwrap")
    const found = await Fs.access(candidate, NodeFs.constants.X_OK).then(() => true, () => false)
    if (found) {
      bwrap = candidate
      break
    }
  }
  if (bwrap === undefined) return { reason: "bwrap is not on PATH (install the bubblewrap package)" }
  const tried = withOwnTmp(bwrap, { name: "", directory, tree: directory, home: directory, tmp: directory }, ["true"])
  const started = await new Promise<boolean>((resolve) => {
    execFile(tried[0], tried.slice(1), { env: { PATH: environment["PATH"] }, timeout: 30_000 }, (error) => {
      resolve(error === null)
    })
  })
  return started ? { bwrap } : { reason: `${bwrap} cannot give a process a mount of its own on this host` }
}

/** The characters a path in a word or a list of paths begins after. */
const beforePath = new Set([":", "=", " ", "\t", "\n", "\"", "'", ",", ";", "(", "<", ">", "|", "&"])

const endsPath = (after: string | undefined): boolean =>
  after === undefined || after === "/" || after === ")" || beforePath.has(after)

/**
 * Whether the path at `at` in `value` begins there, and is not the end of a longer one: `/work` in
 * `/home/runner/work/repo` names another directory than `/work`, and so does it in `../work`. What comes
 * before it since the last delimiter must be empty, a flag as in `-I/work/include`, or the two slashes of
 * a URL (`file:///work`).
 */
const startsPath = (value: string, at: number): boolean => {
  let from = at
  while (from > 0 && !beforePath.has(value[from - 1]!)) from -= 1
  const before = value.slice(from, at)
  return before === "" || before === "//" || /^--?[\w-]+$/.test(before)
}

/**
 * A command word or a variable's value with the workspace's path replaced
 * by the machine's tree, so a program or a search path named inside the
 * workspace is the copy's. A path in the cache directory stays where it is:
 * the cache is the build's own, and a machine's tree has none. So `mark`,
 * the text a declaration writes for the cache directory, becomes the
 * workspace's cache directory here: left for later, it would be read from
 * the machine's tree, and what a target keeps there would go with the
 * machine.
 *
 * @category rendering
 * @since 1.0.0
 */
export const relocated = (
  value: string,
  root: string,
  tree: string,
  cacheDirectory: string,
  mark?: string
): string => {
  // Joined, not concatenated: a cache directory outside the workspace is a
  // leading run of `..` segments, which only a join resolves.
  const kept = NodePath.join(root, ...cacheDirectory.split("/"))
  let moved = ""
  let from = 0
  for (let at = value.indexOf(root); at !== -1; at = value.indexOf(root, from)) {
    const whole = endsPath(value[at + root.length]) && startsPath(value, at)
    const cache = value.startsWith(kept, at) && endsPath(value[at + kept.length])
    moved += value.slice(from, at) + (whole && !cache ? tree : root)
    from = at + root.length
  }
  const placed = moved + value.slice(from)
  // After the paths are moved: the mark's directory is under the workspace, and is not the copy's.
  return mark === undefined ? placed : placed.replaceAll(mark, kept)
}

/**
 * Where a record names a machine's own paths from: a path no host has. A
 * machine's directory is another in every checkout and on every host, so a
 * record that named it would answer only where its run happened.
 *
 * @category constants
 * @since 1.0.0
 */
export const anchor = "/smthrs-machine"

/**
 * How a record names the directory a workspace's machines are kept in, the
 * one above a machine's own. Its name on a host holds the workspace's path,
 * and a run looks at it whenever it makes a directory and its parents under
 * the machine's home or temporary directory, as `mkdir -p` does.
 *
 * @category constants
 * @since 1.0.0
 */
export const holder = "/smthrs-machines"

/**
 * A path of a machine written from the machine: `/smthrs-machine/home/.npmrc`
 * for a file of its home, and `/smthrs-machines` for the directory the
 * machine is kept in. Any other path is as it is. A path of the copy is
 * never given here: a record writes those from the copy's root.
 *
 * @category rendering
 * @since 1.0.0
 */
export const neutral = (machine: Machine) => (path: string): string =>
  under(path, machine.directory)
    ? `${anchor}${path.slice(machine.directory.length)}`
    : path === NodePath.dirname(machine.directory)
    ? holder
    : path

/**
 * Whether a name written from a machine is one the machine keeps for its
 * later targets: a path under its home or its temporary directory. What a
 * run left there is kept with what it left in its tree, and put back on the
 * next machine of that name, which starts with neither.
 *
 * @category resolution
 * @since 1.0.0
 */
export const own = (name: string): boolean => {
  const parts = name.split("/")
  return (name.startsWith(`${anchor}/home/`) || name.startsWith(`${anchor}/tmp/`)) && !name.includes("\0") &&
    !parts.includes("..") && !parts.slice(1).includes("")
}

/**
 * The path on this host that a record's path names: one written from the
 * machine is under the machine's directory, and the directory the machine is
 * kept in is the one above it.
 *
 * @category rendering
 * @since 1.0.0
 */
export const actual = (machine: Machine) => (path: string): string =>
  under(path, anchor)
    ? `${machine.directory}${path.slice(anchor.length)}`
    : path === holder
    ? NodePath.dirname(machine.directory)
    : path

/**
 * Reads that take each path through `place` first.
 *
 * @category rendering
 * @since 1.0.0
 */
export const through = (
  place: (path: string) => string,
  io: ObservedReads.Io = ObservedReads.defaultIo
): ObservedReads.Io => ({
  mounts: () => {
    const view = mountViews.get(place(holder))
    if (view === undefined || !("bwrap" in view.support)) return []
    const sight = inSight([
      view.root,
      view.cache ?? view.root,
      place(anchor),
      process.execPath,
      ...view.path.split(NodePath.delimiter)
    ])
    return mountsOf(`${anchor}/tmp`, sight, ObservedReads.supervisorPath(process.platform, process.arch, {}))
  },
  lstat: (path) => io.lstat(place(path)),
  readlink: (path) => io.readlink(place(path)),
  readdir: (path) => io.readdir(place(path)),
  readFile: (path) => io.readFile(place(path)),
  head: (path, length) => io.head(place(path), length),
  // A file of any size, as the reads given digest one: never held whole where they do not hold it.
  digest: (path) => ObservedReads.digestOf(place(path), io)
})

/**
 * What a run on a machine read and left, with the machine's own paths
 * written from the machine ({@link neutral}). The record then holds no path
 * of this checkout, so it answers in another one that restored the cache,
 * and what the run left in the machine's home and temporary directory is
 * put back on a machine kept anywhere ({@link own}).
 *
 * @category recording
 * @since 1.0.0
 */
export const recorded = (observation: ObservedReads.Observation, machine: Machine): ObservedReads.Observation => {
  const name = neutral(machine)
  const written = <Row extends readonly [string, ...ReadonlyArray<unknown>]>(rows: ReadonlyArray<Row>): Array<Row> =>
    rows
      .map((row) => [name(row[0]), ...row.slice(1)] as unknown as Row)
      .sort((left, right) => byCodeUnit(left[0], right[0]))
  const { id: _id, ...read } = observation.record
  const body = {
    ...read,
    reads: written(read.reads),
    lists: written(read.lists),
    // A directory's count of directories names its path as a read does: left as the host's, the record would
    // answer only in the checkout its run happened in, and would carry that checkout's path wherever it is kept.
    ...(read.links === undefined ? {} : { links: written(read.links) }),
    ...(read.given === undefined ? {} : { given: written(read.given) }),
    ...(read.stats === undefined ? {} : { stats: written(read.stats) })
  }
  /** A path the run left or removed, as it is kept: one of the machine's home or temporary directory from the machine. */
  const kept = (path: string): string => own(name(path)) ? name(path) : path
  const left = observation.left === undefined || "refusal" in observation.left
    ? observation.left
    : {
      keep: observation.left.keep.map(kept),
      gone: observation.left.gone.map(kept),
      outside: written(observation.left.outside)
    }
  return {
    ...observation,
    record: { ...body, id: ObservedReads.idOf(body) },
    ...(left === undefined ? {} : { left })
  }
}
