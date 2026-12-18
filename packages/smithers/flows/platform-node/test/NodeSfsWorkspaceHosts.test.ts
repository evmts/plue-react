import { SfsWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import * as Scope from "effect/Scope"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { defaultHost, makeWithHost, type SfsHost } from "../src/internal/SfsWorkspace.ts"
import type * as NodeSfsWorkspace from "../src/NodeSfsWorkspace.ts"

// Real temporary directories, a real HTTP control plane and real POSIX executables.
// Only the operating-system probes (platform, mountinfo, mount commands) are injected
// through the internal typed host capability, so Linux FUSE and macOS NFS paths run on any host.
const posix = it.skipIf(process.platform === "win32")

let directory: string
let sourceDir: string
let stateDir: string
const servers: Array<Http.Server> = []

beforeEach(async () => {
  directory = await Fs.mkdtemp(join(tmpdir(), "smthrs-sfs-hosts-"))
  sourceDir = join(directory, "source")
  stateDir = join(directory, "state")
  await Fs.mkdir(sourceDir)
  await Fs.writeFile(join(sourceDir, "input"), "first")
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await Fs.chmod(directory, 0o700).catch(() => undefined)
  await Fs.rm(directory, { force: true, recursive: true })
})

const host = (overrides: Partial<SfsHost> = {}): SfsHost => ({ ...defaultHost, ...overrides })
const opts = (
  h: SfsHost,
  extra: NodeSfsWorkspace.NodeSfsWorkspaceOptions = {}
) => ({ host: h, options: { stateDir, environment: {}, ...extra } })

type Ws = SfsWorkspace.SfsWorkspaceService
const run = <A>(
  { host, options }: ReturnType<typeof opts>,
  body: (ws: Ws) => Effect.Effect<A, unknown, Scope.Scope>
) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* makeWithHost(host, options)
    return yield* body(ws)
  })))
const code = <A>(eff: Effect.Effect<A, SfsWorkspace.WorkspaceError, Scope.Scope>) =>
  Effect.map(Effect.flip(eff), (e) => e.code)

interface Seen {
  readonly method: string
  readonly url: string
  readonly auth: string | undefined
  readonly body: Record<string, unknown>
}
type Reply = readonly [number, unknown]
const controlPlane = async (route: (seen: Seen) => Reply) => {
  const seen: Array<Seen> = []
  const server = Http.createServer((req, res) => {
    const chunks: Array<Buffer> = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      const entry = {
        method: req.method!,
        url: req.url!,
        auth: req.headers.authorization,
        body: text.length > 0 ? JSON.parse(text) : undefined
      }
      seen.push(entry)
      const [status, body] = route(entry)
      res.writeHead(status, { connection: "close" })
      res.end(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  servers.push(server)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { seen, url, port: (server.address() as AddressInfo).port }
}

const digest = "a".repeat(64)
const viewOf = (key: string) => SfsWorkspace.viewIdFromKey(key)
const viewReply = (key: string, extra: Record<string, unknown> = {}) => {
  const viewId = viewOf(key)
  return {
    viewId,
    mountSubpath: `.views/${viewId}`,
    instanceId: 7,
    baseDigest: digest,
    challenge: "chal",
    observed: false,
    ...extra
  }
}

/** A well-behaved fake daemon: snapshots, views, seal, journal, delta, delete. */
const daemonRoute = (overrides: Partial<Record<string, (s: Seen) => Reply>> = {}) => (s: Seen): Reply => {
  const key = `${s.method} ${s.url.replace(/\/ctl\/views\/[^/?]+/, "/ctl/views/:id")}`
  const custom = overrides[key]
  if (custom !== undefined) return custom(s)
  switch (key) {
    case "POST /ctl/snapshots/local":
      return [200, {
        snapshotId: s.body.snapshotId ?? "snap",
        manifestDigest: digest,
        entryCount: 1,
        blobCount: 1,
        bytesCaptured: 5
      }]
    case "POST /ctl/views":
      return [200, { ...viewReply("x"), viewId: s.body.viewId, mountSubpath: `.views/${s.body.viewId}` }]
    case "POST /ctl/views/:id/seal":
      return [200, { sealed: true }]
    case "GET /ctl/views/:id/journal":
      return [200, { entries: [] }]
    case "GET /ctl/views/:id/delta":
    case "GET /ctl/views/:id/delta?includeScratch=1":
      return [200, { changes: [] }]
    case "DELETE /ctl/views/:id":
      return [200, {}]
    default:
      return [404, "nope"]
  }
}

const script = async (name: string, body: string) => {
  const file = join(directory, name)
  await Fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  return file
}
const fakeSfs = (name: string, doctor: string, daemon: string) =>
  script(
    name,
    `if [ "$1" = "doctor" ]; then\n  echo '${doctor}'\n  exit 0\nfi\n${daemon}`
  )

const mountinfoFor = async (mountRoot: string, fstype = "fuse.sfs") =>
  `36 1 0:50 / ${(await Fs.realpath(mountRoot)).replaceAll(" ", "\\040")} rw - ${fstype} sfs rw\n`

posix("reports an honest clone-fallback doctor when no executable exists, mapping platforms and caching", async () => {
  await Fs.mkdir(join(directory, "empty"))
  for (const [platform, expected] of [["darwin", "macos"], ["linux", "linux"], ["win32", "win32"]] as const) {
    await run(
      opts(host({ platform, uid: platform === "win32" ? undefined : () => 42 }), {
        environment: { PATH: `:${join(directory, "empty")}` }
      }),
      (ws) =>
        Effect.gen(function*() {
          const doctor = yield* ws.doctor()
          expect(doctor).toMatchObject({
            platform: expected,
            uid: platform === "win32" ? 0 : 42,
            fuseUsable: false,
            nfsUsable: false,
            recommendedBackend: "clone-fallback",
            shadowEvidenceOnly: true
          })
          expect(yield* ws.doctor()).toBe(doctor)
        })
    )
  }
})

posix("finds the executable explicitly, by environment variables and on PATH, skipping non-executables", async () => {
  const doctor = JSON.stringify({ recommendedBackend: "clone-fallback", reason: "fixture" })
  const exe = await fakeSfs("sfs-explicit", doctor, "exit 1")
  const bin = join(directory, "bin")
  const bin2 = join(directory, "bin2")
  await Fs.mkdir(bin)
  await Fs.mkdir(bin2)
  await Fs.writeFile(join(bin, "sfs"), "not executable", { mode: 0o600 })
  await Fs.copyFile(exe, join(bin2, "sfsd"))
  await Fs.chmod(join(bin2, "sfsd"), 0o700)
  const check = async (environment: Record<string, string | undefined>, executable?: string) => {
    let reason: string | undefined
    await run(opts(host(), { environment, executable }), (ws) =>
      Effect.gen(function*() {
        reason = (yield* ws.doctor()).reason
      }))
    return reason
  }
  expect(await check({}, exe)).toBe("fixture")
  expect(await check({ SMTHRS_SFS_BIN: exe })).toBe("fixture")
  expect(await check({ SFS_BIN: exe })).toBe("fixture")
  expect(await check({ SMTHRS_SFS_BIN: "", PATH: ["", bin, bin2].join(delimiter) })).toBe("fixture")
  expect(await check({ SMTHRS_SFS_BIN: join(directory, "absent"), PATH: bin2 })).toBe("fixture")
  expect(await check({ PATH: bin })).toContain("not found")
  expect(await check({})).toContain("not found")
})

posix("fails the doctor probe when sfs prints invalid JSON", async () => {
  const exe = await script("bad-doctor", "echo not-json")
  await run(opts(host(), { executable: exe }), (ws) =>
    Effect.gen(function*() {
      expect(yield* code(ws.doctor())).toBe("unavailable")
      expect(yield* code(ws.pinLocalSnapshot({ sourceDir }))).toBe("unavailable")
    }))
})

posix("rejects attach on linux when the mountpoint is not a verified fuse.sfs mount", async () => {
  const cp = await controlPlane(daemonRoute())
  const mnt = join(directory, "mnt")
  await Fs.mkdir(mnt)
  const wrongType = await mountinfoFor(mnt, "ext4")
  const cases: Array<[Partial<SfsHost>, string | undefined]> = [
    [{ readMountInfo: async () => wrongType }, mnt],
    [{ readMountInfo: async () => "garbage line without separator\n" }, mnt],
    [{
      readMountInfo: async () => {
        throw new Error("no /proc")
      }
    }, mnt],
    [{ readMountInfo: async () => wrongType }, join(directory, "absent")],
    [{ readMountInfo: async () => wrongType }, undefined]
  ]
  for (const [overrides, mountRoot] of cases) {
    const o = opts(host({ platform: "linux", ...overrides }), { ctlUrl: cp.url, mountRoot })
    await run(o, (ws) =>
      Effect.gen(function*() {
        expect(yield* code(ws.acquireLease({ idempotencyKey: "r", sourceDir, mode: "required" }))).toBe(
          "identity_mismatch"
        )
        const lease = yield* ws.acquireLease({ idempotencyKey: "a", sourceDir, mode: "auto" })
        expect(lease.backend).toBe("clone-fallback")
        expect(yield* ws.acquireLease({ idempotencyKey: "off", sourceDir, mode: "off" })).toMatchObject({
          backend: "clone-fallback"
        })
      }))
  }
  expect(cp.seen).toEqual([])
})

posix("runs a full verified FUSE lease lifecycle against a real HTTP control plane", async () => {
  const mnt = join(directory, "mnt dir")
  await Fs.mkdir(mnt)
  const info = await mountinfoFor(mnt)
  const cp = await controlPlane(daemonRoute())
  const h = host({ platform: "linux", readMountInfo: async () => info })
  await Fs.mkdir(join(mnt, ".views", viewOf("fuse")), { recursive: true })
  await Fs.mkdir(join(mnt, ".views", viewOf("child")), { recursive: true })
  await run(
    opts(h, { ctlUrl: cp.url, ctlToken: "tok", mountRoot: mnt, defaultMode: "shadow" }),
    (ws) =>
      Effect.gen(function*() {
        const lease = yield* ws.acquireLease({
          idempotencyKey: "fuse",
          sourceDir,
          exclude: ["x"],
          pin: { treeDigest: digest }
        })
        expect(lease).toMatchObject({
          backend: "fuse",
          root: join(mnt, ".views", viewOf("fuse")),
          authoritative: false,
          baseDigest: digest,
          pin: { treeDigest: digest }
        })
        expect(lease.mountIdentity).toMatch(/^mountinfo:36$/)
        const create = cp.seen.find((s) => s.method === "POST" && s.url === "/ctl/views")!
        expect(create.auth).toBe("Bearer tok")
        expect(create.body).toMatchObject({ includeDirty: true, writable: true, ephemeral: true, observed: true })
        expect(cp.seen[0]!.body.exclude).toEqual(["x"])
        expect(yield* ws.sealLease(lease)).toEqual({ sealed: true, authoritative: false })
        expect(yield* ws.readJournal(lease)).toEqual({ entries: [], authoritative: false })
        expect(yield* ws.exportDelta(lease)).toEqual({ changes: [] })
        expect(yield* ws.exportDelta(lease, { includeScratch: true })).toEqual({ changes: [] })
        expect(yield* ws.exportDelta(lease, { includeScratch: false })).toEqual({ changes: [] })
        const child = yield* ws.forkLease(lease, { idempotencyKey: "child" })
        expect(child.backend).toBe("fuse")
        expect(cp.seen.find((s) => s.body?.parentViewId !== undefined)!.body.observed).toBe(false)
        yield* ws.releaseLease(lease)
        yield* ws.releaseLease(lease)
        expect(cp.seen.filter((s) => s.method === "DELETE").length).toBe(1)
      })
  )
  // the scope finalizer released the still-active child
  expect(cp.seen.filter((s) => s.method === "DELETE").length).toBe(2)
})

posix("fails closed on FUSE view mismatches, missing roots, daemon HTTP errors and unreleasable views", async () => {
  const mnt = join(directory, "mnt")
  await Fs.mkdir(mnt)
  let info = await mountinfoFor(mnt)
  const h = host({ platform: "linux", readMountInfo: async () => info })
  let deleteStatus = 200
  const cp = await controlPlane(daemonRoute({
    "POST /ctl/views": (s) => {
      switch (
        s.body.viewId === viewOf("mismatch-id")
          ? "id"
          : s.body.viewId === viewOf("mismatch-path")
          ? "path"
          : "ok"
      ) {
        case "id":
          return [200, viewReply("x")]
        case "path":
          return [200, { ...viewReply("x"), viewId: s.body.viewId, mountSubpath: "elsewhere" }]
        default:
          return s.body.viewId === viewOf("http-500")
            ? [500, "boom"]
            : s.body.viewId === viewOf("not-object")
            ? [200, "[1]x"]
            : [200, { ...viewReply("x"), viewId: s.body.viewId, mountSubpath: `.views/${s.body.viewId}` }]
      }
    },
    "DELETE /ctl/views/:id": () => [deleteStatus, {}],
    "GET /ctl/views/:id/journal": () => [500, "bad"],
    "GET /ctl/views/:id/delta": () => [500, "bad"],
    "POST /ctl/views/:id/seal": () => [500, "bad"]
  }))
  await Fs.mkdir(join(mnt, ".views", viewOf("good")), { recursive: true })
  await Fs.writeFile(join(mnt, ".views", viewOf("file-root")), "not a dir")
  await run(opts(h, { ctlUrl: cp.url, mountRoot: mnt }), (ws) =>
    Effect.gen(function*() {
      for (const key of ["mismatch-id", "mismatch-path", "http-500", "not-object", "file-root", "no-root"]) {
        expect(yield* code(ws.acquireLease({ idempotencyKey: key, sourceDir }))).toBe("view_failed")
      }
      expect(cp.seen.some((s) => s.method === "DELETE")).toBe(true)
      const lease = yield* ws.acquireLease({ idempotencyKey: "good", repoId: "org/test" })
      expect(yield* code(ws.sealLease(lease))).toBe("seal_failed")
      expect(yield* code(ws.readJournal(lease))).toBe("seal_failed")
      expect(yield* code(ws.exportDelta(lease))).toBe("view_failed")
      // identity lost after mount: lease cannot be created
      const before = info
      info = ""
      expect(yield* code(ws.acquireLease({ idempotencyKey: "lost", sourceDir }))).toBe("view_failed")
      info = before
      deleteStatus = 500
      expect(yield* code(ws.releaseLease(lease))).toBe("unmount_quarantined")
      deleteStatus = 404
    }))
})

posix("rejects ambiguous bases and a snapshot pinned only as a clone for required mode", async () => {
  const mnt = join(directory, "mnt")
  await Fs.mkdir(mnt)
  const info = await mountinfoFor(mnt)
  let reply: Reply = [413, { reason: "CacheFull" }]
  const cp = await controlPlane(daemonRoute({ "POST /ctl/snapshots/local": () => reply }))
  const h = host({ platform: "linux", readMountInfo: async () => info })
  await run(opts(h, { ctlUrl: cp.url, mountRoot: mnt }), (ws) =>
    Effect.gen(function*() {
      expect(yield* code(ws.acquireLease({ idempotencyKey: "amb", snapshotId: "s", repoId: "r/x" }))).toBe(
        "view_failed"
      )
      // The FUSE daemon never creates a local clone base; CacheFull falls back to clone for auto mode
      const pin = yield* ws.pinLocalSnapshot({ sourceDir })
      expect(pin.snapshotId.startsWith("clone-")).toBe(true)
      expect(yield* code(ws.acquireLease({ idempotencyKey: "req", snapshotId: pin.snapshotId, mode: "required" })))
        .toBe("view_failed")
      reply = [200, { ...pin, manifestDigest: digest }]
      expect((yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir }))).message).toMatch(/already pins different content/)
      reply = [200, pin]
      const refused = yield* Effect.flip(ws.acquireLease({ idempotencyKey: "by-content", sourceDir, mode: "required" }))
      expect(refused.message).toMatch(/only pinned as a local clone/)
      expect(cp.seen.every((r) => r.url === "/ctl/snapshots/local")).toBe(true)
    }))
})

posix("pins snapshots through the daemon, deduplicates by id and rejects divergent content", async () => {
  const mnt = join(directory, "mnt")
  await Fs.mkdir(mnt)
  const info = await mountinfoFor(mnt)
  let reply: Reply = [200, { snapshotId: "s1", manifestDigest: digest }]
  const cp = await controlPlane(daemonRoute({ "POST /ctl/snapshots/local": () => reply }))
  const h = host({ platform: "linux", readMountInfo: async () => info })
  await run(opts(h, { ctlUrl: cp.url, mountRoot: mnt }), (ws) =>
    Effect.gen(function*() {
      const ref = yield* ws.pinLocalSnapshot({ sourceDir, snapshotId: "s1" })
      expect(ref.snapshotId).toBe("s1")
      expect(yield* ws.pinLocalSnapshot({ sourceDir })).toMatchObject({ snapshotId: "s1" })
      for (
        const bad of [
          [500, "err"],
          [200, "not json"],
          [200, { snapshotId: "", manifestDigest: digest }],
          [200, { snapshotId: "s", manifestDigest: "xyz" }],
          [413, { reason: "FileTooBig" }],
          [413, "plain CacheFull text"]
        ] as Array<Reply>
      ) {
        reply = bad
        const exit = yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir, snapshotId: "other" }))
        // raw "CacheFull" without a structured reason is treated as CacheFull and falls back to a clone
        expect(exit._tag).toBe(bad[1] === "plain CacheFull text" ? "Success" : "Failure")
      }
    }))
})

interface NfsState {
  mounted: boolean
  dir: string
  view: string
  goodListing: boolean
  failMount: boolean
  failUmount: boolean
  readonly calls: Array<string>
}
const nfsHost = (platform: NodeJS.Platform = "darwin") => {
  const state: NfsState = {
    mounted: false,
    dir: "",
    view: "",
    goodListing: true,
    failMount: false,
    failUmount: false,
    calls: []
  }
  const h = host({
    platform,
    isMountpoint: async () => state.mounted,
    exec: async (file, args) => {
      state.calls.push(`${file} ${args.join(" ")}`)
      if (file === "/sbin/mount_nfs") {
        if (state.failMount) throw new Error("mount_nfs: EACCES")
        state.mounted = true
        state.dir = args[args.length - 1]!
        state.view = args[args.length - 2]!.replace("127.0.0.1:/.views/", "")
        return { stdout: "" }
      }
      if (file === "/sbin/umount") {
        if (state.failUmount) throw new Error("busy")
        state.mounted = false
        return { stdout: "" }
      }
      return {
        stdout: state.goodListing
          ? `other on /x (nfs, a)\n127.0.0.1:/.views/${state.view} on ${await Fs.realpath(state.dir)} (nfs, nodev)\n`
          : "127.0.0.1:/.views/other on /elsewhere (nfs, nodev)\n"
      }
    }
  })
  return { h, state }
}

posix("mounts NFS views, verifies the exact mount, and unmounts then removes the directory on release", async () => {
  const { h, state } = nfsHost()
  const cp = await controlPlane(daemonRoute())
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      const lease = yield* ws.acquireLease({
        idempotencyKey: "nfs",
        sourceDir,
        mode: "required",
        pin: { treeDigest: digest }
      })
      expect(lease).toMatchObject({ backend: "nfs", authoritative: false, instanceId: 7, pin: { treeDigest: digest } })
      expect(lease.mountIdentity).toBe(`nfs:127.0.0.1:2049:/.views/${viewOf("nfs")}`)
      expect(state.calls.find((c) => c.startsWith("/sbin/mount_nfs"))).toContain("port=2049,mountport=2049")
      // the clone base pinned for the daemon's NFS transport is retained as the exact base
      const pinned = yield* ws.pinLocalSnapshot({ sourceDir, snapshotId: "again" })
      expect(pinned.snapshotId).toBe("again")
      expect(yield* ws.pinLocalSnapshot({ sourceDir, snapshotId: "again" })).toBe(pinned)
      yield* Effect.promise(() => Fs.writeFile(join(sourceDir, "input"), "changed"))
      expect(yield* code(ws.pinLocalSnapshot({ sourceDir, snapshotId: "again" }))).toBe("snapshot_failed")
      yield* Effect.promise(() => Fs.writeFile(join(sourceDir, "input"), "first"))
      yield* ws.releaseLease(lease)
      expect(state.calls.some((c) => c.startsWith("/sbin/umount"))).toBe(true)
      expect(yield* Effect.promise(() => Fs.stat(lease.root).catch(() => "gone"))).toBe("gone")
      // a replaced mount verification at release time quarantines instead of deleting
      const second = yield* ws.acquireLease({ idempotencyKey: "nfs2", sourceDir })
      state.goodListing = false
      expect(yield* code(ws.releaseLease(second))).toBe("unmount_quarantined")
      state.goodListing = true
      const third = yield* ws.acquireLease({ idempotencyKey: "nfs3", sourceDir })
      state.failUmount = true
      expect(yield* code(ws.releaseLease(third))).toBe("unmount_quarantined")
      state.failUmount = false
    }))
})

posix("falls back to a clone when mount_nfs is denied in auto mode but never in required mode", async () => {
  const { h, state } = nfsHost()
  state.failMount = true
  const cp = await controlPlane(daemonRoute())
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      const lease = yield* ws.acquireLease({ idempotencyKey: "deny", sourceDir, pin: { treeDigest: digest } })
      expect(lease).toMatchObject({ backend: "clone-fallback", observed: false, pin: { treeDigest: digest } })
      expect(yield* code(ws.acquireLease({ idempotencyKey: "deny-req", sourceDir, mode: "required" }))).toBe(
        "view_failed"
      )
      expect(cp.seen.filter((s) => s.method === "DELETE").length).toBe(2)
      yield* ws.releaseLease(lease)
    }))
})

posix("quarantines uncertain or unverifiable NFS mounts instead of falling back", async () => {
  const { h, state } = nfsHost()
  const cp = await controlPlane(daemonRoute())
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      state.goodListing = false
      expect(yield* code(ws.acquireLease({ idempotencyKey: "unverified", sourceDir }))).toBe("view_failed")
    }))
  expect(await Fs.readdir(join(stateDir, "nfs-mounts"))).toHaveLength(1)
  // mount failed but the directory is still a mountpoint: uncertain state, no fallback
  const uncertain = host({
    platform: "darwin",
    exec: async () => {
      throw new Error("mount_nfs failed")
    },
    isMountpoint: async () => true
  })
  await run(opts(uncertain, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      expect(yield* code(ws.acquireLease({ idempotencyKey: "uncertain", sourceDir }))).toBe("view_failed")
    }))
  expect(await Fs.readdir(join(stateDir, "nfs-mounts"))).toHaveLength(2)
})

posix("never verifies NFS mounts on hosts that are neither darwin nor linux", async () => {
  const { h, state } = nfsHost("freebsd")
  const cp = await controlPlane(daemonRoute())
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      expect(yield* code(ws.acquireLease({ idempotencyKey: "bsd", sourceDir }))).toBe("view_failed")
      expect(state.calls.some((c) => c.startsWith("/sbin/mount "))).toBe(false)
    }))
})

it("executes native commands and checks device boundaries with the production host", async () => {
  expect((await defaultHost.exec(process.execPath, ["-v"], { timeout: 10000 })).stdout.trim()).toBe(process.version)
  expect(await defaultHost.isMountpoint(sourceDir)).toBe(false)
  expect(await defaultHost.isMountpoint(join(directory, "absent"))).toBe(false)
  if (process.platform === "linux") expect(await defaultHost.readMountInfo()).toContain(" - ")
  else if (process.platform === "darwin") {
    await expect(defaultHost.readMountInfo()).rejects.toMatchObject({ code: "ENOENT" })
  }
})

posix("verifies a spawned FUSE daemon before sending snapshots, then reclaims the session", async () => {
  const cp = await controlPlane(daemonRoute())
  const executable = await fakeSfs(
    "sfs",
    "{\"recommendedBackend\":\"fuse\"}",
    `echo '{"ready":true,"ctlPort":${cp.port}}'\nexec /bin/sleep 60`
  )
  const h = host({
    platform: "linux",
    readMountInfo: async () => {
      const sessions = await Fs.readdir(stateDir)
      return mountinfoFor(join(stateDir, sessions[0]!, "mnt"))
    }
  })
  await run(opts(h, { executable }), (ws) =>
    Effect.gen(function*() {
      const snapshot = yield* ws.pinLocalSnapshot({ sourceDir })
      expect(snapshot.snapshotId).toBe("snap")
      expect(cp.seen[0]!.body.sourceDir).toBe(sourceDir)
    }))
  expect(await Fs.readdir(stateDir)).toEqual([])
})

posix("keeps an occupied mount directory and its backing view on denied mount", async () => {
  const cp = await controlPlane(daemonRoute())
  const h = host({
    platform: "darwin",
    exec: async (_, args) => {
      await Fs.writeFile(join(args.at(-1)!, "keep"), "occupied")
      return Promise.reject("permission denied")
    }
  })
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(ws.acquireLease({ idempotencyKey: "busy", sourceDir, mode: "auto" }))
      expect(failure.message).toMatch(/uncertain NFS mount state/)
      expect(failure.code).toBe("view_failed")
      expect(failure.cause).toMatchObject({ _tag: "SfsMount", cause: { syscall: "rmdir" } })
      expect(cp.seen.some((request) => request.method === "DELETE")).toBe(false)
    }))
  const base = join(stateDir, "nfs-mounts")
  const [dir] = await Fs.readdir(base)
  expect(await Fs.readFile(join(base, dir!, "keep"), "utf8")).toBe("occupied")
})

posix("does not contact a detached daemon if a lease outlives the service scope", async () => {
  const mnt = join(directory, "mnt")
  await Fs.mkdir(join(mnt, ".views", viewOf("detached")), { recursive: true })
  const cp = await controlPlane(daemonRoute())
  const info = await mountinfoFor(mnt)
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const leases = yield* Scope.Scope
    yield* Effect.scoped(Effect.gen(function*() {
      const ws = yield* makeWithHost(host({ platform: "linux", readMountInfo: async () => info }), {
        stateDir,
        ctlUrl: cp.url,
        mountRoot: mnt
      })
      const lease = yield* ws.acquireLease({ idempotencyKey: "detached", repoId: "org/repo" }).pipe(
        Effect.provideService(Scope.Scope, leases)
      )
      expect(lease.backend).toBe("fuse")
    }))
  })))
  expect(cp.seen.map((entry) => entry.method)).toEqual(["POST"])
})

posix("discards the view if the mount command already removed its directory", async () => {
  const cp = await controlPlane(daemonRoute())
  const h = host({
    platform: "darwin",
    exec: async (_, args) => {
      await Fs.rmdir(args.at(-1)!)
      return Promise.reject("permission denied")
    }
  })
  await run(opts(h, { ctlUrl: cp.url }), (ws) =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(ws.acquireLease({ idempotencyKey: "absent", sourceDir, mode: "required" }))
      expect(failure.message).toMatch(/permission denied/)
      expect(cp.seen.filter((request) => request.method === "DELETE")).toHaveLength(1)
    }))
})

it("never sends a bearer token over plaintext for a TLS control URL", async () => {
  const cp = await controlPlane(daemonRoute())
  await run(
    opts(host({ platform: "darwin" }), { ctlUrl: cp.url.replace("http:", "https:"), ctlToken: "secret" }),
    (ws) =>
      Effect.gen(function*() {
        const failure = yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir }))
        expect(failure.code).toBe("snapshot_failed")
        expect(failure.message).toMatch(/SSL|TLS|EPROTO|ECONNRESET|socket hang up/i)
      })
  )
  expect(cp.seen).toEqual([])
})
