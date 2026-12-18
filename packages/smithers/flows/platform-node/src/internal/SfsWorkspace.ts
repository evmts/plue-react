/** OS-backed SFS daemon and lease management.
 * @since 1.0.0
 */

import { SfsWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import * as Https from "node:https"
import * as Os from "node:os"
import * as Path from "node:path"
import { promisify } from "node:util"
import type { NodeSfsWorkspaceOptions } from "../NodeSfsWorkspace.ts"
import { WorkspaceHostError } from "./WorkspaceHostError.ts"

const execFileAsync = promisify(execFile)

/**
 * Native mount operations and identity probes used by the workspace service.
 * @category models
 * @since 1.0.0
 */
export interface SfsHost {
  readonly platform: NodeJS.Platform
  readonly uid: (() => number) | undefined
  readonly readMountInfo: () => Promise<string>
  readonly exec: (
    file: string,
    args: ReadonlyArray<string>,
    options: { readonly timeout: number }
  ) => Promise<{ readonly stdout: string }>
  /** True when `dir` lives on a different device than its parent (i.e. is a mountpoint). */
  readonly isMountpoint: (dir: string) => Promise<boolean>
}

/**
 * Local OS implementation of the mount and identity checks.
 * @category constants
 * @since 1.0.0
 */
export const defaultHost: SfsHost = {
  platform: process.platform,
  uid: process.getuid,
  readMountInfo: () => Fs.readFile("/proc/self/mountinfo", "utf8"),
  exec: async (file, args, options) => {
    const { stdout } = await execFileAsync(file, [...args], { timeout: options.timeout })
    return { stdout }
  },
  isMountpoint: async (dir) => {
    try {
      const [child, parent] = await Promise.all([Fs.lstat(dir), Fs.lstat(Path.dirname(dir))])
      return child.dev !== parent.dev
    } catch {
      return false
    }
  }
}

const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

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
    const request = url.protocol === "https:" ? Https.request : Http.request
    const req = request(
      url,
      {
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
          resolve({ status: res.statusCode!, body: parsed, raw })
        })
      }
    )
    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy(new WorkspaceHostError("SfsTransport", `sfs control request timed out: ${method} ${path}`))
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

const isLinuxFuseMounted = async (host: SfsHost, mountpoint: string | undefined): Promise<string | undefined> => {
  if (host.platform !== "linux" || mountpoint === undefined) return undefined
  let canonical: string
  try {
    canonical = await Fs.realpath(mountpoint)
  } catch {
    return undefined
  }
  try {
    const info = await host.readMountInfo()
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
    entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))
    for (const entry of entries) {
      const rel = relBase.length === 0 ? entry.name : `${relBase}/${entry.name}`
      if (excluded.has(entry.name) || excluded.has(rel)) continue
      const from = Path.join(src, entry.name)
      const to = Path.join(dst, entry.name)
      if (from === targetDir) {
        throw new WorkspaceHostError(
          "SfsSnapshot",
          "clone state directory must be outside the captured tree or excluded"
        )
      }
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
        throw new WorkspaceHostError("SfsSnapshot", `unsupported file in clone snapshot: ${rel}`)
      }
      manifest.update(JSON.stringify(description)).update("\n")
      entryCount++
    }
  }
  if (sourceDir !== undefined) await walk(await Fs.realpath(sourceDir), targetDir, "")
  return { manifestDigest: manifest.digest("hex"), entryCount, blobCount, bytesCaptured }
}

const isExpectedNfsMount = async (host: SfsHost, root: string, viewId: string): Promise<boolean> => {
  if (host.platform !== "darwin" || !(await host.isMountpoint(root))) return false
  const target = await Fs.realpath(root)
  const { stdout } = await host.exec("/sbin/mount", ["-t", "nfs"], { timeout: 5_000 })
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
 * Creates a workspace service bound to its host for the entire scope.
 * @category constructors
 * @since 1.0.0
 */
export const makeWithHost = (
  host: SfsHost,
  options: NodeSfsWorkspaceOptions
): Effect.Effect<SfsWorkspace.SfsWorkspaceService, never, Scope.Scope> =>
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
        throw new WorkspaceHostError("SfsCleanup", `refusing to delete replaced directory or live mountpoint: ${root}`)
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
              platform: host.platform === "darwin" ? "macos" : host.platform,
              arch: process.arch,
              uid: host.uid?.() ?? 0,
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
            message: `sfs doctor probe failed: ${errorMessage(cause)}`,
            cause
          })
      })

    const stopDaemon = async (daemon: ManagedDaemon): Promise<void> => {
      // Attached daemons and their mounts belong to their caller.
      if (daemon.ownedStateDir === undefined) return
      const child = daemon.child
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            // The exit listener cancels this timer. Node also guards against killing an exited child.
            child.kill("SIGKILL")
            resolve()
          }, 5_000)
          child.once("exit", () => {
            clearTimeout(timer)
            resolve()
          })
        })
        if (child.exitCode === null && child.signalCode === null) {
          quarantinedLeases.add(daemon.ownedStateDir)
          return
        }
      }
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
          const mountId = yield* Effect.promise(() => isLinuxFuseMounted(host, options.mountRoot))
          if (host.platform === "linux" && mountId === undefined) {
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
            mode: host.platform === "linux" ? "fuse" : "nfs"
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
                  const timer = setTimeout(
                    () => reject(new WorkspaceHostError("SfsDaemon", `sfsd ready timeout: ${stderrBuf}`)),
                    15_000
                  )
                  child.once("error", (error) => {
                    clearTimeout(timer)
                    reject(error)
                  })
                  child.stderr?.on("data", (d: Buffer) => {
                    stderrBuf = (stderrBuf + d.toString("utf8")).slice(-4096)
                  })
                  child.stdout?.on("data", (d: Buffer) => {
                    if (stdoutBuf.includes("\n")) return
                    stdoutBuf += d.toString("utf8")
                    const nl = stdoutBuf.indexOf("\n")
                    if ((nl < 0 ? stdoutBuf.length : nl) > 65536) {
                      clearTimeout(timer)
                      stdoutBuf = "\n"
                      reject(new WorkspaceHostError("SfsDaemon", "oversized sfsd ready payload"))
                      return
                    }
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
                          reject(
                            new WorkspaceHostError(
                              "SfsDaemon",
                              `unexpected sfsd ready payload: ${stdoutBuf.slice(0, nl)}`
                            )
                          )
                        }
                      } catch (err) {
                        reject(err)
                      }
                    }
                  })
                  child.once("exit", (code) => {
                    clearTimeout(timer)
                    reject(new WorkspaceHostError("SfsDaemon", `sfsd exited early with code ${code}: ${stderrBuf}`))
                  })
                }
              )

              if (daemonMode === "fuse") {
                const verified = await isLinuxFuseMounted(host, mountRoot)
                if (verified === undefined) {
                  throw new WorkspaceHostError(
                    "SfsMount",
                    `sfsd reported ready, but ${mountRoot} failed fuse.sfs mountinfo verification`
                  )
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
              message: `failed to start local sfsd: ${errorMessage(cause)}`,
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
            let root: string | undefined
            let captured: Awaited<ReturnType<typeof copyTreeCloneOrCopy>> | undefined
            const capture = async () => {
              root = await makeCloneDir("base-")
              captured = await copyTreeCloneOrCopy(opts.sourceDir, root, opts.exclude ?? [])
              return captured
            }
            let retained = false
            try {
              let ref: SfsWorkspace.SnapshotRef
              let daemonPinned = false
              if (daemon === undefined) {
                const local = await capture()
                ref = { ...local, snapshotId: opts.snapshotId ?? `clone-${local.manifestDigest}` }
              } else {
                if (daemon.mode === "nfs") await capture()
                const res = await ctlRequest(daemon.ctlUrl, "POST", "/ctl/snapshots/local", daemon.ctlToken, {
                  sourceDir: root ?? opts.sourceDir,
                  ...(opts.snapshotId === undefined ? {} : { snapshotId: opts.snapshotId }),
                  ...(opts.exclude === undefined ? {} : { exclude: [...opts.exclude] })
                })
                if (isImportCacheFull(res)) {
                  if (mode === "required") {
                    throw new WorkspaceHostError("SfsSnapshot", `HTTP 413 CacheFull during snapshot import: ${res.raw}`)
                  }
                  const local = captured ?? await capture()
                  ref = { ...local, snapshotId: opts.snapshotId ?? `clone-${local.manifestDigest}` }
                } else {
                  if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
                    throw new WorkspaceHostError("SfsSnapshot", `HTTP ${res.status}: ${res.raw}`)
                  }
                  ref = res.body as SfsWorkspace.SnapshotRef
                  if (!ref.snapshotId || !/^[a-f0-9]{64}$/.test(ref.manifestDigest)) {
                    throw new WorkspaceHostError("SfsSnapshot", "invalid SFS snapshot response")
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
                    throw new WorkspaceHostError(
                      "SfsSnapshot",
                      `snapshot ${ref.snapshotId} already pins different content`
                    )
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
                  throw new WorkspaceHostError(
                    "SfsSnapshot",
                    `snapshot ${ref.snapshotId} already pins different content`
                  )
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
              message: `local snapshot failed: ${errorMessage(cause)}`,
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
        throw new WorkspaceHostError("SfsDiscard", `could not discard view ${viewId}: HTTP ${result.status}`)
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
              if (!(await isExpectedNfsMount(host, lease.root, lease.viewId))) {
                throw new WorkspaceHostError("SfsMount", `unverified NFS mount at ${lease.root}`)
              }
              await host.exec("/sbin/umount", [lease.root], { timeout: 10_000 })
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
            message: errorMessage(cause),
            cause
          })
      }).pipe(Effect.uninterruptible)

    const acquireCloneFallback = async (
      viewId: string,
      opts: SfsWorkspace.AcquireLeaseOptions
    ): Promise<SfsWorkspace.Lease> => {
      if (opts.writable === false) throw new WorkspaceHostError("SfsMount", "read-only views require an SFS mount")
      if (opts.repoId !== undefined) throw new WorkspaceHostError("SfsMount", "repository views require an SFS mount")
      const parent = opts.parentViewId === undefined ? undefined : active.get(opts.parentViewId)
      const base = opts.snapshotId === undefined ? undefined : cloneBases.get(opts.snapshotId)
      if (opts.parentViewId !== undefined) {
        if (parent?.backend !== "clone-fallback") {
          throw new WorkspaceHostError("SfsParent", `no clone parent for ${opts.parentViewId}`)
        }
        if (opts.includeDirty === false || opts.includeScratch === false) {
          throw new WorkspaceHostError("SfsMount", "selective forks require an SFS mount")
        }
      } else if (opts.snapshotId !== undefined && base === undefined) {
        throw new WorkspaceHostError("SfsSnapshot", `no immutable clone for snapshot ${opts.snapshotId}`)
      }
      const root = await makeCloneDir(`${viewId}-`)
      try {
        const captured = await copyTreeCloneOrCopy(
          parent?.root ?? base?.root ?? opts.sourceDir,
          root,
          parent !== undefined || base !== undefined ? [] : opts.exclude ?? []
        )
        if (base !== undefined && base.digest !== captured.manifestDigest) {
          throw new WorkspaceHostError("SfsSnapshot", `snapshot ${opts.snapshotId} content mismatch`)
        }
        if (parent !== undefined && active.get(parent.viewId) !== parent) {
          throw new WorkspaceHostError("SfsParent", "parent released during fork")
        }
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
        if (
          [opts.snapshotId, opts.repoId, opts.parentViewId].filter((id) => id !== undefined).length > 1
        ) {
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
              if (pending.has(viewId) || active.has(viewId)) {
                throw new WorkspaceHostError("SfsConflict", `view ${viewId} is already in use`)
              }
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
                  throw new WorkspaceHostError("SfsView", `POST /ctl/views failed HTTP ${res.status}: ${res.raw}`)
                }
                const created = res.body as {
                  readonly viewId: string
                  readonly mountSubpath: string
                  readonly instanceId: number
                  readonly baseDigest: string
                  readonly challenge: string
                  readonly observed: boolean
                }

                if (created.viewId !== viewId) {
                  throw new WorkspaceHostError("SfsIdentity", "SFS view identity mismatch")
                }
                const known = snapshotId === undefined ? undefined : cloneBases.get(snapshotId)
                if (
                  created.mountSubpath !== `.views/${viewId}` ||
                  (known !== undefined && known.ref.manifestDigest !== created.baseDigest)
                ) {
                  await discardView(daemon, viewId)
                  throw new WorkspaceHostError("SfsIdentity", "SFS view path or snapshot digest mismatch")
                }
                if (daemon.mode === "fuse") {
                  try {
                    const mountIdentity = await isLinuxFuseMounted(host, daemon.mountRoot)
                    if (daemon.mountRoot === undefined || mountIdentity === undefined) {
                      throw new WorkspaceHostError(
                        "SfsMount",
                        `fuse.sfs mount identity verification failed for ${daemon.mountRoot}`
                      )
                    }
                    const root = Path.join(daemon.mountRoot, created.mountSubpath)
                    if (!(await Fs.lstat(root)).isDirectory()) {
                      throw new WorkspaceHostError("SfsView", "SFS view is not a directory")
                    }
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
                  await host.exec(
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
                  if (await host.isMountpoint(leaseMount)) {
                    quarantinedLeases.add(leaseMount)
                    throw new WorkspaceHostError("SfsMount", `uncertain NFS mount state at ${leaseMount}`)
                  }
                  // A failed probe does not prove that a timed-out mount is gone.
                  // Never discard its backing view while the directory may still be busy.
                  try {
                    await Fs.rmdir(leaseMount)
                  } catch (cause) {
                    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
                      quarantinedLeases.add(leaseMount)
                      throw new WorkspaceHostError("SfsMount", `uncertain NFS mount state at ${leaseMount}`, { cause })
                    }
                  }
                  await discardView(daemon, viewId)
                  if (mode === "required") {
                    throw err
                  }
                  return acquireCloneFallback(viewId, { ...opts, snapshotId })
                }
                if (!(await isExpectedNfsMount(host, leaseMount, created.viewId))) {
                  quarantinedLeases.add(leaseMount)
                  throw new WorkspaceHostError("SfsMount", `NFS mount verification failed at ${leaseMount}`)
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
                message: `failed to acquire SFS lease ${viewId}: ${errorMessage(cause)}`,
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
            throw new WorkspaceHostError("SfsSeal", `lease ${lease.viewId} has no active SFS view to seal`)
          }
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "POST",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/seal`,
            managedDaemon.ctlToken,
            {}
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new WorkspaceHostError(
              "SfsSeal",
              `POST /ctl/views/${lease.viewId}/seal failed HTTP ${res.status}: ${res.raw}`
            )
          }
          return { ...(res.body as SfsWorkspace.SealReceipt), authoritative: false as const }
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "seal_failed",
            message: `failed to seal lease ${lease.viewId}: ${errorMessage(cause)}`,
            cause
          })
      })

    const readJournal = (
      lease: SfsWorkspace.Lease
    ): Effect.Effect<SfsWorkspace.ShadowJournal, SfsWorkspace.WorkspaceError> =>
      Effect.tryPromise({
        try: async () => {
          if (lease.backend === "clone-fallback" || managedDaemon === undefined || active.get(lease.viewId) !== lease) {
            throw new WorkspaceHostError(
              "SfsJournal",
              `lease ${lease.viewId} is running on ${lease.backend} without an SFS shadow journal`
            )
          }
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "GET",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/journal`,
            managedDaemon.ctlToken
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new WorkspaceHostError(
              "SfsJournal",
              `GET /ctl/views/${lease.viewId}/journal failed HTTP ${res.status}: ${res.raw}`
            )
          }
          return { ...(res.body as SfsWorkspace.ShadowJournal), authoritative: false as const }
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "seal_failed",
            message: errorMessage(cause),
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
            throw new WorkspaceHostError("SfsDelta", `lease ${lease.viewId} has no active SFS delta`)
          }
          const q = deltaOpts?.includeScratch === true ? "?includeScratch=1" : ""
          const res = await ctlRequest(
            managedDaemon.ctlUrl,
            "GET",
            `/ctl/views/${encodeURIComponent(lease.viewId)}/delta${q}`,
            managedDaemon.ctlToken
          )
          if (res.status < 200 || res.status >= 300 || typeof res.body !== "object" || res.body === null) {
            throw new WorkspaceHostError(
              "SfsDelta",
              `GET /ctl/views/${lease.viewId}/delta failed HTTP ${res.status}: ${res.raw}`
            )
          }
          return res.body as SfsWorkspace.ViewDelta
        },
        catch: (cause) =>
          new SfsWorkspace.WorkspaceError({
            code: "view_failed",
            message: errorMessage(cause),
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
