/**
 * Native Node host implementation of `@smthrs/sandbox`'s {@link SfsWorkspace.SfsWorkspace}.
 *
 * Supports:
 * - Real Linux FUSE mounts via `sfsd --local --mode fuse --mount <dir>` (verified against `/proc/self/mountinfo`).
 * - Existing running `sfsd` daemons (e.g. inside Cloud Forks / Hosted CI containers at `--ctl-url` + `--mount-root`).
 * - Real macOS loopback NFSv3 mounts when `sfs doctor --json` reports `nfsUsable: true` (`vfs.generic.usermount=1` or root).
 * - Honest APFS/reflink clone fallback (`COPYFILE_FICLONE` with native copy fallback) on hosts where mounting is denied (such as stock macOS `EACCES`),
 *   always reported with `backend: "clone-fallback"` and `observed: false` (never labeled SFS).
 * - Cautious teardown: verifies mount identity, never recursively deletes a live mount, and quarantines leases whose unmount fails.
 *
 * @since 1.0.0
 */

import { SfsWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Semaphore from "effect/Semaphore"
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import * as Os from "node:os"
import * as Path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/**
 * Configuration for {@link make} / {@link layer}.
 *
 * @category models
 * @since 1.0.0
 */
export interface NodeSfsWorkspaceOptions {
  /** Path to the `sfs` / `sfsd` executable; defaults to `SMTHRS_SFS_BIN` or `sfs` on `PATH`. */
  readonly executable?: string | undefined
  /** Existing control-plane URL (e.g. `http://127.0.0.1:7781`) when attaching to an externally managed `sfsd`. */
  readonly ctlUrl?: string | undefined
  /** Bearer token for the existing daemon's `--ctl-token`. */
  readonly ctlToken?: string | undefined
  /** Existing mountpoint (e.g. `/s`) when attaching to an externally managed `sfsd`. */
  readonly mountRoot?: string | undefined
  /** Base directory for session-scoped daemon caches, overlays, mountpoints, and clone-fallback leases. */
  readonly stateDir?: string | undefined
  /** Maximum blob cache size in bytes for a spawned local daemon (default 2 GiB). */
  readonly cacheMaxBytes?: number | undefined
  /** Default selection mode (`"off" | "auto" | "required" | "shadow"`). */
  readonly defaultMode?: SfsWorkspace.Mode | undefined
  /** Environment used for binary lookup and defaults. */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
}

interface HttpJsonResult {
  readonly status: number
  readonly body: unknown
  readonly raw: string
}

const isImportCacheFull = (res: HttpJsonResult): boolean => {
  if (res.status !== 413) return false
  if (typeof res.body === "object" && res.body !== null) {
    const reason = (res.body as { readonly reason?: unknown }).reason
    if (typeof reason === "string") return reason === "CacheFull"
  }
  return res.raw.includes("CacheFull")
}

const ctlRequest = (
  ctlUrl: string,
  method: string,
  path: string,
  ctlToken: string | undefined,
  payload?: unknown
): Promise<HttpJsonResult> =>
  new Promise((resolve, reject) => {
    const url = new URL(path, ctlUrl)
    const bodyText = payload === undefined ? "" : JSON.stringify(payload)
    const headers: Record<string, string> = {
      ...(bodyText.length > 0
        ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(bodyText)) }
        : {}),
      ...(ctlToken !== undefined ? { authorization: `Bearer ${ctlToken}` } : {})
    }
    const req = Http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: 30_000
      },
      (res) => {
        res.on("error", reject)
        const chunks: Array<Buffer> = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8")
          let parsed: unknown = undefined
          try {
            parsed = raw.length > 0 ? JSON.parse(raw) : undefined
          } catch {
            parsed = undefined
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, raw })
        })
      }
    )
    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy(new Error(`sfs control request timed out: ${method} ${path}`))
    })
    if (bodyText.length > 0) req.write(bodyText)
    req.end()
  })

const findExecutable = (
  explicit: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const candidate = explicit ?? env["SMTHRS_SFS_BIN"] ?? env["SFS_BIN"]
  if (candidate !== undefined && candidate.length > 0 && NodeFs.existsSync(candidate)) return candidate
  const pathEnv = env["PATH"] ?? ""
  for (const dir of pathEnv.split(Path.delimiter)) {
    if (dir.length === 0) continue
    for (const name of ["sfs", "sfsd"]) {
      const full = Path.join(dir, name)
      try {
        NodeFs.accessSync(full, NodeFs.constants.X_OK)
        return full
      } catch {
        // continue
      }
    }
  }
  return undefined
}

const isLinuxFuseMounted = async (mountpoint: string): Promise<string | undefined> => {
  if (process.platform !== "linux") return undefined
  let canonical: string
  try {
    canonical = await Fs.realpath(mountpoint)
  } catch {
    return undefined
  }
  try {
    const info = await Fs.readFile("/proc/self/mountinfo", "utf8")
    for (const line of info.split("\n")) {
      const sep = line.indexOf(" - ")
      if (sep < 0) continue
      const left = line.slice(0, sep).split(" ")
      const right = line.slice(sep + 3).split(" ")
      const mountId = left[0]
      const target = left[4]?.replaceAll("\\040", " ")
      const fstype = right[0]
      if (target === canonical && fstype === "fuse.sfs") {
        return `mountinfo:${mountId}`
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

const isDifferentDevice = async (dir: string): Promise<boolean> => {
  try {
    const [child, parent] = await Promise.all([Fs.lstat(dir), Fs.lstat(Path.dirname(dir))])
    return child.dev !== parent.dev
  } catch {
    return false
  }
}

interface CloneBase {
  readonly root: string
  readonly digest: string
  readonly ref: SfsWorkspace.SnapshotRef
  readonly daemonPinned: boolean
}

// Hash what was actually captured, including paths, modes, empty directories and
// symlink targets. Never re-read the mutable source to establish provenance.
const copyTreeCloneOrCopy = async (
  sourceDir: string | undefined,
  targetDir: string,
  exclude: ReadonlyArray<string>
): Promise<Omit<SfsWorkspace.SnapshotRef, "snapshotId">> => {
  const excluded = new Set(exclude)
  const manifest = createHash("sha256").update("smithers-clone-v1\n")
  let entryCount = 0
  let blobCount = 0
  let bytesCaptured = 0
  const walk = async (src: string, dst: string, relBase: string): Promise<void> => {
    const entries = await Fs.readdir(src, { withFileTypes: true })
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      const rel = relBase.length === 0 ? entry.name : `${relBase}/${entry.name}`
      if (excluded.has(entry.name) || excluded.has(rel)) continue
      const from = Path.join(src, entry.name)
      const to = Path.join(dst, entry.name)
      if (from === targetDir) throw new Error("clone state directory must be outside the captured tree or excluded")
      let description: ReadonlyArray<string | number>
      if (entry.isSymbolicLink()) {
        const target = await Fs.readlink(from)
        await Fs.symlink(target, to)
        description = ["link", rel, target]
      } else if (entry.isDirectory()) {
        const mode = (await Fs.lstat(from)).mode & 0o777
        await Fs.mkdir(to, { mode: 0o700 })
        await walk(from, to, rel)
        await Fs.chmod(to, mode)
        description = ["directory", rel, mode]
      } else if (entry.isFile()) {
        // COPYFILE_FICLONE already falls back to a byte copy when unsupported.
        await Fs.copyFile(from, to, NodeFs.constants.COPYFILE_FICLONE | NodeFs.constants.COPYFILE_EXCL)
        const st = await Fs.lstat(to)
        const hash = createHash("sha256")
        for await (const chunk of NodeFs.createReadStream(to)) hash.update(chunk)
        bytesCaptured += st.size
        blobCount++
        description = ["file", rel, st.mode & 0o777, st.size, hash.digest("hex")]
      } else {
        throw new Error(`unsupported file in clone snapshot: ${rel}`)
      }
      manifest.update(JSON.stringify(description)).update("\n")
      entryCount++
    }
  }
  if (sourceDir !== undefined) await walk(await Fs.realpath(sourceDir), targetDir, "")
  return { manifestDigest: manifest.digest("hex"), entryCount, blobCount, bytesCaptured }
}

const isExpectedNfsMount = async (root: string, viewId: string): Promise<boolean> => {
  if (process.platform !== "darwin" || !(await isDifferentDevice(root))) return false
  const target = await Fs.realpath(root)
  const { stdout } = await execFileAsync("/sbin/mount", ["-t", "nfs"], { timeout: 5_000 })
  return stdout.split("\n").some((line) => line.startsWith(`127.0.0.1:/.views/${viewId} on ${target} (nfs,`))
}

interface ManagedDaemon {
  readonly ctlUrl: string
  readonly ctlToken: string | undefined
  readonly mountRoot: string | undefined
  readonly mode: "fuse" | "nfs"
  readonly nfsPort?: number | undefined
  readonly child?: ChildProcess | undefined
  readonly ownedStateDir?: string | undefined
}

/**
 * Constructs a native Node {@link SfsWorkspace.SfsWorkspaceService} with scoped
 * daemon management, real mount identity checks, honest clone fallback, and
 * quarantine-safe teardown.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (
  options: NodeSfsWorkspaceOptions = {}
): Effect.Effect<SfsWorkspace.SfsWorkspaceService, never, import("effect/Scope").Scope> =>
  Effect.gen(function*() {
    const env = options.environment ?? process.env
    const stateBase = options.stateDir ?? Path.join(Os.tmpdir(), `smthrs-sfs-${process.pid}`)
    const quarantinedLeases = new Set<string>()
    const cloneBases = new Map<string, CloneBase>()
    const active = new Map<string, SfsWorkspace.Lease>()
    const pending = new Set<string>()
    const daemonLock = yield* Semaphore.make(1)
    const makeCloneDir = async (prefix: string) => {
      const directory = Path.join(stateBase, "clones")
      await Fs.mkdir(directory, { recursive: true, mode: 0o700 })
      return Fs.mkdtemp(Path.join(await Fs.realpath(directory), prefix))
    }
    const removeClone = async (root: string) => {
      const [child, parent] = await Promise.all([Fs.lstat(root), Fs.lstat(Path.dirname(root))])
      if (!child.isDirectory() || child.dev !== parent.dev) {
        quarantinedLeases.add(root)
        throw new Error(`refusing to delete replaced directory or live mountpoint: ${root}`)
      }
      await Fs.rm(root, { recursive: true, force: true })
    }
    let cachedDoctor: SfsWorkspace.DoctorReport | undefined
    let managedDaemon: ManagedDaemon | undefined

    const runDoctor = (): Effect.Effect<SfsWorkspace.DoctorReport, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          if (cachedDoctor !== undefined) return cachedDoctor
          const exe = findExecutable(options.executable, env)
          if (exe === undefined) {
            cachedDoctor = {
              platform: process.platform === "darwin" ? "macos" : process.platform,
              arch: process.arch,
              uid: typeof process.getuid === "function" ? process.getuid() : 0,
              binarySha256: "0".repeat(64),
              devFuseRw: false,
              fusermount3: false,
              noNewPrivs: false,
              mountNfs: false,
              macUsermount: -1,
              fuseUsable: false,
              nfsUsable: false,
              recommendedBackend: "clone-fallback",
              shadowEvidenceOnly: true,
              reason: "sfs executable not found (set SMTHRS_SFS_BIN or place sfs on PATH)"
            }
            return cachedDoctor
          }
          const { stdout } = await execFileAsync(exe, ["doctor", "--json"], { timeout: 10_000, encoding: "utf8" })
          const parsed = JSON.parse(stdout.trim()) as SfsWorkspace.DoctorReport
          cachedDoctor = { ...parsed, shadowEvidenceOnly: true }
          return cachedDoctor
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "unavailable",
            message: `sfs doctor probe failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause
          })
      })

    const stopDaemon = async (daemon: ManagedDaemon): Promise<void> => {
      const child = daemon.child
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
            resolve()
          }, 5_000)
          child.once("exit", () => {
            clearTimeout(timer)
            resolve()
          })
        })
        if (child.exitCode === null && child.signalCode === null) {
          if (daemon.ownedStateDir !== undefined) quarantinedLeases.add(daemon.ownedStateDir)
          return
        }
      }
      if (daemon.ownedStateDir !== undefined) {
        // A non-recursive rmdir must succeed before the outer recursive delete.
        // A busy mount, a stale FUSE endpoint or an uncertain probe stays put.
        if (daemon.mountRoot !== undefined) {
          try {
            await Fs.rmdir(daemon.mountRoot)
          } catch {
            quarantinedLeases.add(daemon.mountRoot)
            return
          }
        }
        await Fs.rm(daemon.ownedStateDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const base of cloneBases.values()) {
          await removeClone(base.root).catch(() => quarantinedLeases.add(base.root))
        }
        cloneBases.clear()
        if (managedDaemon !== undefined) {
          const d = managedDaemon
          managedDaemon = undefined
          await stopDaemon(d)
        }
      })
    )

    const ensureDaemon = (
      mode: SfsWorkspace.Mode
    ): Effect.Effect<ManagedDaemon | undefined, SfsWorkspace.WorkspaceError> =>
      Effect.gen(function*() {
        if (mode === "off") return undefined
        if (managedDaemon !== undefined) return managedDaemon
        if (options.ctlUrl !== undefined) {
          const mountId = options.mountRoot !== undefined && process.platform === "linux"
            ? yield* Effect.promise(() => isLinuxFuseMounted(options.mountRoot!))
            : undefined
          if (process.platform === "linux" && mountId === undefined) {
            if (mode === "required") {
              return yield* Effect.fail(
                new SfsWorkspace.WorkspaceError({
                  code: "identity_mismatch",
                  message: `SFS mountpoint ${options.mountRoot} is not a verified fuse.sfs mount`
                })
              )
            }
            return undefined
          }
          managedDaemon = {
            ctlUrl: options.ctlUrl,
            ctlToken: options.ctlToken,
            mountRoot: options.mountRoot,
            mode: process.platform === "linux" ? "fuse" : "nfs"
          }
          return managedDaemon
        }

        const doc = yield* runDoctor()
        const exe = findExecutable(options.executable, env)
        if (exe === undefined || doc.recommendedBackend === "clone-fallback") {
          if (mode === "required") {
            return yield* Effect.fail(
              new SfsWorkspace.WorkspaceError({
                code: "mount_failed",
                message: doc.reason ??
                  `SFS native mount unavailable on ${doc.platform}/${doc.arch} (fuseUsable=${doc.fuseUsable}, nfsUsable=${doc.nfsUsable})`
              })
            )
          }
          return undefined
        }

        return yield* Effect.tryPromise({
          try: async () => {
            await Fs.mkdir(stateBase, { recursive: true, mode: 0o700 })
            const sessionDir = await Fs.mkdtemp(Path.join(stateBase, "daemon-"))
            const cacheDir = Path.join(sessionDir, "cache")
            const overlayDir = Path.join(sessionDir, "overlay")
            const mountRoot = Path.join(sessionDir, "mnt")
            await Fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })
            await Fs.mkdir(overlayDir, { recursive: true, mode: 0o700 })
            await Fs.mkdir(mountRoot, { recursive: true, mode: 0o700 })
            const ctlToken = randomBytes(24).toString("hex")
            const daemonMode: "fuse" | "nfs" = doc.recommendedBackend === "fuse" ? "fuse" : "nfs"
            const args = [
              "daemon",
              "--local",
              "--mode",
              daemonMode,
              "--cache",
              cacheDir,
              "--overlay-dir",
              overlayDir,
              "--cache-max-bytes",
              String(options.cacheMaxBytes ?? 2 * 1024 * 1024 * 1024),
              "--ctl-port",
              "0",
              "--ctl-token",
              ctlToken,
              ...(daemonMode === "fuse" ? ["--mount", mountRoot] : ["--nfs-port", "0"])
            ]
            const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] })
            try {
              const ready = await new Promise<{ readonly ctlPort: number; readonly nfsPort?: number | undefined }>(
                (resolve, reject) => {
                  let stdoutBuf = ""
                  let stderrBuf = ""
                  const timer = setTimeout(() => reject(new Error(`sfsd ready timeout: ${stderrBuf}`)), 15_000)
                  child.once("error", (error) => {
                    clearTimeout(timer)
                    reject(error)
                  })
                  child.stderr?.on("data", (d: Buffer) => {
                    stderrBuf = (stderrBuf + d.toString("utf8")).slice(-4096)
                  })
                  child.stdout?.on("data", (d: Buffer) => {
                    if (stdoutBuf.includes("\n")) return
                    if (stdoutBuf.length > 65536) {
                      clearTimeout(timer)
                      reject(new Error("oversized sfsd ready payload"))
                      return
                    }
                    stdoutBuf += d.toString("utf8")
                    const nl = stdoutBuf.indexOf("\n")
                    if (nl >= 0) {
                      clearTimeout(timer)
                      try {
                        const parsed = JSON.parse(stdoutBuf.slice(0, nl)) as {
                          readonly ready?: boolean
                          readonly ctlPort?: number
                          readonly nfsPort?: number
                        }
                        if (parsed.ready === true && typeof parsed.ctlPort === "number") {
                          resolve({ ctlPort: parsed.ctlPort, nfsPort: parsed.nfsPort })
                        } else {
                          reject(new Error(`unexpected sfsd ready payload: ${stdoutBuf.slice(0, nl)}`))
                        }
                      } catch (err) {
                        reject(err)
                      }
                    }
                  })
                  child.once("exit", (code) => {
                    clearTimeout(timer)
                    reject(new Error(`sfsd exited early with code ${code}: ${stderrBuf}`))
                  })
                }
              )

              if (daemonMode === "fuse") {
                const verified = await isLinuxFuseMounted(mountRoot)
                if (verified === undefined) {
                  throw new Error(`sfsd reported ready, but ${mountRoot} failed fuse.sfs mountinfo verification`)
                }
              }
              managedDaemon = {
                ctlUrl: `http://127.0.0.1:${ready.ctlPort}`,
                ctlToken,
                mountRoot: daemonMode === "fuse" ? mountRoot : undefined,
                mode: daemonMode,
                nfsPort: ready.nfsPort,
                child,
                ownedStateDir: sessionDir
              }
              return managedDaemon
            } catch (cause) {
              await stopDaemon({ child, ownedStateDir: sessionDir, mountRoot, mode: daemonMode, ctlUrl: "", ctlToken })
              throw cause
            }
          },
          catch: (cause) =>
            new SfsWorkspace.WorkspaceError({
              code: "mount_failed",
              message: `failed to start local sfsd: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause
            })
        })
      }).pipe(daemonLock.withPermits(1), Effect.uninterruptible)

    const pinLocalSnapshot = (
      opts: SfsWorkspace.PinLocalSnapshotOptions,
      mode: SfsWorkspace.Mode = options.defaultMode ?? "auto"
    ): Effect.Effect<SfsWorkspace.SnapshotRef, SfsWorkspace.WorkspaceError> =>
      Effect.gen(function*() {
        const daemon = yield* ensureDaemon(mode)
        return yield* Effect.tryPromise({
          try: async () => {
            // On macOS a successful doctor probe can still be followed by
            // mount_nfs EACCES. Pin both transports from the very same tree.
            let root = daemon?.mode === "fuse" ? undefined : await makeCloneDir("base-")
            let retained = false
            try {
              let captured = root === undefined
                ? undefined
                : await copyTreeCloneOrCopy(opts.sourceDir, root, opts.exclude ?? [])
              let ref: SfsWorkspace.SnapshotRef
              let daemonPinned = false
              if (daemon === undefined) {
                if (captured === undefined) throw new Error("missing clone snapshot")
                ref = { ...captured, snapshotId: opts.snapshotId ?? `clone-${captured.manifestDigest}` }
              } else {
                const res = await ctlRequest(daemon.ctlUrl, "POST", "/ctl/snapshots/local", daemon.ctlToken, {
                  sourceDir: root ?? opts.sourceDir,
                  ...(opts.snapshotId === undefined ? {} : { snapshotId: opts.snapshotId }),
                  ...(opts.exclude === undefined ? {} : { exclude: [...opts.exclude] })
                })
                if (isImportCacheFull(res)) {
                  if (mode === "required") {
                    throw new Error(`HTTP 413 CacheFull during snapshot import: ${res.raw}`)
                  }
                  if (root === undefined || captured === undefined) {
                    root = await makeCloneDir("base-")
                    captured = await copyTreeCloneOrCopy(opts.sourceDir, root, opts.exclude ?? [])
                  }
                  ref = { ...captured, snapshotId: opts.snapshotId ?? `clone-${captured.manifestDigest}` }
                } else {
                  if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
                    throw new Error(`HTTP ${res.status}: ${res.raw}`)
                  }
                  ref = res.body as SfsWorkspace.SnapshotRef
                  if (!ref.snapshotId || !/^[a-f0-9]{64}$/.test(ref.manifestDigest)) {
                    throw new Error("invalid SFS snapshot response")
                  }
                  daemonPinned = true
                }
              }
              if (root !== undefined && captured !== undefined) {
                const existing = cloneBases.get(ref.snapshotId)
                if (existing !== undefined) {
                  if (
                    existing.digest !== captured.manifestDigest ||
                    (!(!daemonPinned && existing.daemonPinned) && existing.ref.manifestDigest !== ref.manifestDigest)
                  ) {
                    throw new Error(`snapshot ${ref.snapshotId} already pins different content`)
                  }
                  return existing.ref
                }
                cloneBases.set(ref.snapshotId, {
                  root,
                  digest: captured.manifestDigest,
                  ref: Object.freeze(ref),
                  daemonPinned
                })
                retained = true
              } else {
                const existing = cloneBases.get(ref.snapshotId)
                if (existing !== undefined && existing.ref.manifestDigest !== ref.manifestDigest) {
                  throw new Error(`snapshot ${ref.snapshotId} already pins different content`)
                }
              }
              return ref
            } finally {
              if (root !== undefined && !retained) await removeClone(root)
            }
          },
          catch: (cause) =>
            new SfsWorkspace.WorkspaceError({
              code: "snapshot_failed",
              message: `local snapshot failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause
            })
        })
      }).pipe(Effect.uninterruptible)

    const discardView = async (daemon: ManagedDaemon, viewId: string) => {
      const result = await ctlRequest(
        daemon.ctlUrl,
        "DELETE",
        `/ctl/views/${encodeURIComponent(viewId)}`,
        daemon.ctlToken
      )
      if (result.status !== 200 && result.status !== 404) {
        throw new Error(`could not discard view ${viewId}: HTTP ${result.status}`)
      }
    }

    const releaseLease = (lease: SfsWorkspace.Lease): Effect.Effect<void, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          // Explicit destroy and the scope finalizer may both fire. An old lease
          // must never delete a newer view reusing the same idempotency key.
          if (active.get(lease.viewId) !== lease) return
          active.delete(lease.viewId)
          pending.add(lease.viewId)
          try {
            if (lease.backend === "clone-fallback") return await removeClone(lease.root)
            if (lease.backend === "nfs") {
              if (!(await isExpectedNfsMount(lease.root, lease.viewId))) {
                throw new Error(`unverified NFS mount at ${lease.root}`)
              }
              await execFileAsync("/sbin/umount", [lease.root], { timeout: 10_000 })
              await Fs.rmdir(lease.root)
            }
            if (managedDaemon !== undefined) await discardView(managedDaemon, lease.viewId)
          } catch (cause) {
            quarantinedLeases.add(lease.root)
            throw cause
          } finally {
            pending.delete(lease.viewId)
          }
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "unmount_quarantined",
            message: cause instanceof Error ? cause.message : String(cause),
            cause
          })
      }).pipe(Effect.uninterruptible)

    const acquireCloneFallback = async (
      viewId: string,
      opts: SfsWorkspace.AcquireLeaseOptions
    ): Promise<SfsWorkspace.Lease> => {
      if (opts.writable === false) throw new Error("read-only views require an SFS mount")
      if (opts.repoId !== undefined) throw new Error("repository views require an SFS mount")
      const parent = opts.parentViewId === undefined ? undefined : active.get(opts.parentViewId)
      const base = opts.snapshotId === undefined ? undefined : cloneBases.get(opts.snapshotId)
      if (opts.parentViewId !== undefined) {
        if (parent?.backend !== "clone-fallback") throw new Error(`no clone parent for ${opts.parentViewId}`)
        if (opts.includeDirty === false || opts.includeScratch === false) {
          throw new Error("selective forks require an SFS mount")
        }
      } else if (opts.snapshotId !== undefined && base === undefined) {
        throw new Error(`no immutable clone for snapshot ${opts.snapshotId}`)
      }
      const root = await makeCloneDir(`${viewId}-`)
      try {
        const captured = await copyTreeCloneOrCopy(
          parent?.root ?? base?.root ?? opts.sourceDir,
          root,
          parent !== undefined || base !== undefined ? [] : opts.exclude ?? []
        )
        if (base !== undefined && base.digest !== captured.manifestDigest) {
          throw new Error(`snapshot ${opts.snapshotId} content mismatch`)
        }
        if (parent !== undefined && active.get(parent.viewId) !== parent) throw new Error("parent released during fork")
        return {
          leaseId: `${opts.idempotencyKey}:${viewId}`,
          idempotencyKey: opts.idempotencyKey,
          viewId,
          root,
          backend: "clone-fallback",
          baseDigest: base?.ref.manifestDigest ?? captured.manifestDigest,
          observed: false,
          authoritative: false,
          ...(opts.pin === undefined ? {} : { pin: opts.pin })
        }
      } catch (cause) {
        await removeClone(root)
        throw cause
      }
    }

    const acquireLease: SfsWorkspace.SfsWorkspaceService["acquireLease"] = (opts) =>
      Effect.gen(function*() {
        const mode = opts.mode ?? options.defaultMode ?? "auto"
        const viewId = SfsWorkspace.viewIdFromKey(opts.idempotencyKey)
        if ([opts.snapshotId, opts.repoId, opts.parentViewId].filter((id) => id !== undefined).length > 1) {
          return yield* Effect.fail(
            new SfsWorkspace.WorkspaceError({ code: "view_failed", message: "ambiguous SFS view base" })
          )
        }
        const parent = opts.parentViewId === undefined ? undefined : active.get(opts.parentViewId)
        const knownBase = opts.snapshotId === undefined ? undefined : cloneBases.get(opts.snapshotId)
        if (knownBase !== undefined && !knownBase.daemonPinned && mode === "required") {
          return yield* Effect.fail(
            new SfsWorkspace.WorkspaceError({
              code: "view_failed",
              message:
                `snapshot ${opts.snapshotId} is only pinned as a local clone fallback and cannot satisfy required mode`
            })
          )
        }
        const daemon = (parent?.backend === "clone-fallback" || (knownBase !== undefined && !knownBase.daemonPinned)) &&
            mode !== "required"
          ? undefined
          : yield* ensureDaemon(mode)
        let snapshotId = opts.snapshotId
        if (
          daemon !== undefined && snapshotId === undefined && opts.parentViewId === undefined &&
          opts.repoId === undefined && opts.sourceDir !== undefined
        ) {
          const snap = yield* pinLocalSnapshot({ sourceDir: opts.sourceDir, exclude: opts.exclude }, mode)
          snapshotId = snap.snapshotId
        }
        const pinnedBase = snapshotId === undefined ? undefined : cloneBases.get(snapshotId)
        if (pinnedBase !== undefined && !pinnedBase.daemonPinned && mode === "required") {
          return yield* Effect.fail(
            new SfsWorkspace.WorkspaceError({
              code: "view_failed",
              message:
                `snapshot ${snapshotId} is only pinned as a local clone fallback and cannot satisfy required mode`
            })
          )
        }

        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              if (pending.has(viewId) || active.has(viewId)) throw new Error(`view ${viewId} is already in use`)
              pending.add(viewId)
              const create = async (): Promise<SfsWorkspace.Lease> => {
                if (daemon === undefined || (pinnedBase !== undefined && !pinnedBase.daemonPinned)) {
                  return acquireCloneFallback(viewId, { ...opts, snapshotId })
                }
                const res = await ctlRequest(daemon.ctlUrl, "POST", "/ctl/views", daemon.ctlToken, {
                  viewId,
                  ...(snapshotId === undefined ? {} : { snapshotId }),
                  ...(opts.parentViewId === undefined ? {} : { parentViewId: opts.parentViewId }),
                  ...(opts.repoId === undefined ? {} : { repoId: opts.repoId }),
                  includeDirty: opts.includeDirty ?? true,
                  includeScratch: opts.includeScratch ?? true,
                  writable: opts.writable ?? true,
                  ephemeral: opts.ephemeral ?? true,
                  observed: opts.observed ?? (mode === "shadow")
                })
                if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
                  throw new Error(`POST /ctl/views failed HTTP ${res.status}: ${res.raw}`)
                }
                const created = res.body as {
                  readonly viewId: string
                  readonly mountSubpath: string
                  readonly instanceId: number
                  readonly baseDigest: string
                  readonly challenge: string
                  readonly observed: boolean
                }

                if (created.viewId !== viewId) throw new Error("SFS view identity mismatch")
                const known = snapshotId === undefined ? undefined : cloneBases.get(snapshotId)
                if (
                  created.mountSubpath !== `.views/${viewId}` ||
                  (known !== undefined && known.ref.manifestDigest !== created.baseDigest)
                ) {
                  await discardView(daemon, viewId)
                  throw new Error("SFS view path or snapshot digest mismatch")
                }
                if (daemon.mode === "fuse") {
                  try {
                    if (daemon.mountRoot === undefined) throw new Error("missing fuse mountRoot")
                    const mountIdentity = await isLinuxFuseMounted(daemon.mountRoot)
                    if (mountIdentity === undefined) {
                      throw new Error(`fuse.sfs mount identity verification failed for ${daemon.mountRoot}`)
                    }
                    const root = Path.join(daemon.mountRoot, created.mountSubpath)
                    if (!(await Fs.lstat(root)).isDirectory()) throw new Error("SFS view is not a directory")
                    return {
                      leaseId: `${opts.idempotencyKey}:${created.viewId}`,
                      idempotencyKey: opts.idempotencyKey,
                      viewId: created.viewId,
                      root,
                      backend: "fuse" as const,
                      mountIdentity,
                      instanceId: created.instanceId,
                      baseDigest: created.baseDigest,
                      challenge: created.challenge,
                      observed: created.observed,
                      authoritative: false as const,
                      ...(opts.pin === undefined ? {} : { pin: opts.pin })
                    }
                  } catch (cause) {
                    await discardView(daemon, viewId)
                    throw cause
                  }
                }

                // Only fall back when the mount failed and we retained an exact base.
                const leaseMount = Path.join(
                  stateBase,
                  "nfs-mounts",
                  `${created.viewId}-${randomBytes(4).toString("hex")}`
                )

                const nfsPort = daemon.nfsPort ?? 2049
                try {
                  await Fs.mkdir(leaseMount, { recursive: true, mode: 0o700 })
                  await execFileAsync(
                    "/sbin/mount_nfs",
                    [
                      "-o",
                      `vers=3,tcp,locallocks,noac,actimeo=0,nonegnamecache,noresvport,soft,retrycnt=1,port=${nfsPort},mountport=${nfsPort}`,
                      `127.0.0.1:/.views/${created.viewId}`,
                      leaseMount
                    ],
                    { timeout: 10_000 }
                  )
                } catch (err) {
                  if (await isDifferentDevice(leaseMount)) {
                    quarantinedLeases.add(leaseMount)
                    throw new Error(`uncertain NFS mount state at ${leaseMount}`)
                  }
                  await Fs.rmdir(leaseMount).catch(() => undefined)
                  await discardView(daemon, viewId)
                  if (mode === "required") throw err
                  return acquireCloneFallback(viewId, { ...opts, snapshotId })
                }
                if (!(await isExpectedNfsMount(leaseMount, created.viewId))) {
                  quarantinedLeases.add(leaseMount)
                  throw new Error(`NFS mount verification failed at ${leaseMount}`)
                }
                return {
                  leaseId: `${opts.idempotencyKey}:${created.viewId}`,
                  idempotencyKey: opts.idempotencyKey,
                  viewId: created.viewId,
                  root: leaseMount,
                  backend: "nfs" as const,
                  mountIdentity: `nfs:127.0.0.1:${nfsPort}:/.views/${created.viewId}`,
                  instanceId: created.instanceId,
                  baseDigest: created.baseDigest,
                  challenge: created.challenge,
                  observed: created.observed,
                  authoritative: false as const,
                  ...(opts.pin === undefined ? {} : { pin: opts.pin })
                }
              }
              try {
                const lease = await create()
                active.set(viewId, Object.freeze(lease))
                return lease
              } finally {
                pending.delete(viewId)
              }
            },
            catch: (cause) =>
              new SfsWorkspace.WorkspaceError({
                code: "view_failed",
                message: `failed to acquire SFS lease ${viewId}: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
                cause
              })
          }),
          (lease) => Effect.ignore(releaseLease(lease))
        )
      })

    const forkLease: SfsWorkspace.SfsWorkspaceService["forkLease"] = (parent, opts) =>
      Effect.suspend(() => {
        if (active.get(parent.viewId) !== parent) {
          return Effect.fail(
            new SfsWorkspace.WorkspaceError({ code: "view_failed", message: "parent lease is not active" })
          )
        }
        return acquireLease({
          idempotencyKey: opts.idempotencyKey,
          parentViewId: parent.viewId,
          includeDirty: opts.includeDirty ?? true,
          includeScratch: opts.includeScratch ?? true,
          writable: opts.writable ?? true,
          ephemeral: opts.ephemeral ?? true,
          observed: opts.observed ?? parent.observed,
          mode: parent.backend === "clone-fallback" ? "auto" : "required",
          pin: parent.pin
        })
      })

    const sealLease = (
      lease: SfsWorkspace.Lease
    ): Effect.Effect<SfsWorkspace.SealReceipt, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          if (lease.backend === "clone-fallback" || managedDaemon === undefined || active.get(lease.viewId) !== lease) {
            throw new Error(`lease ${lease.viewId} has no active SFS view to seal`)
          }
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "POST",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/seal`,
            managedDaemon.ctlToken,
            {}
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new Error(`POST /ctl/views/${lease.viewId}/seal failed HTTP ${res.status}: ${res.raw}`)
          }
          return { ...(res.body as SfsWorkspace.SealReceipt), authoritative: false as const }
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "seal_failed",
            message: `failed to seal lease ${lease.viewId}: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause
          })
      })

    const readJournal = (
      lease: SfsWorkspace.Lease
    ): Effect.Effect<SfsWorkspace.ShadowJournal, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          if (lease.backend === "clone-fallback" || managedDaemon === undefined || active.get(lease.viewId) !== lease) {
            throw new Error(`lease ${lease.viewId} is running on ${lease.backend} without an SFS shadow journal`)
          }
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "GET",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/journal`,
            managedDaemon.ctlToken
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new Error(`GET /ctl/views/${lease.viewId}/journal failed HTTP ${res.status}: ${res.raw}`)
          }
          return { ...(res.body as SfsWorkspace.ShadowJournal), authoritative: false as const }
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "seal_failed",
            message: cause instanceof Error ? cause.message : String(cause),
            cause
          })
      })

    const exportDelta = (
      lease: SfsWorkspace.Lease,
      deltaOpts?: { readonly includeScratch?: boolean | undefined }
    ): Effect.Effect<SfsWorkspace.ViewDelta, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          if (lease.backend === "clone-fallback" || managedDaemon === undefined || active.get(lease.viewId) !== lease) {
            throw new Error(`lease ${lease.viewId} has no active SFS delta`)
          }
          const q = deltaOpts?.includeScratch === true ? "?includeScratch=1" : ""
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "GET",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/delta${q}`,
            managedDaemon.ctlToken
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new Error(`GET /ctl/views/${lease.viewId}/delta failed HTTP ${res.status}: ${res.raw}`)
          }
          return res.body as SfsWorkspace.ViewDelta
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "view_failed",
            message: cause instanceof Error ? cause.message : String(cause),
            cause
          })
      })

    return {
      doctor: runDoctor,
      pinLocalSnapshot,
      acquireLease,
      forkLease,
      sealLease,
      readJournal,
      exportDelta,
      releaseLease
    }
  })

/**
 * Scoped Effect layer supplying {@link SfsWorkspace.SfsWorkspace} on Node hosts.
 *
 * @category layers
 * @since 1.0.0
 */
export const layer = (
  options: NodeSfsWorkspaceOptions = {}
): Layer.Layer<SfsWorkspace.SfsWorkspace> => Layer.effect(SfsWorkspace.SfsWorkspace, make(options))
