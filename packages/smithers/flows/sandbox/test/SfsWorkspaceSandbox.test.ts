import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, FileSystem, PlatformError, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"
import * as SfsWorkspace from "../src/SfsWorkspace/index.ts"
import * as SfsWorkspaceSandbox from "../src/SfsWorkspaceSandbox/index.ts"
import { platform, rawPlatform } from "./helpers/containedPlatform.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-sfs-sandbox-")))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/**
 * In-memory / temp-dir mock `SfsWorkspaceService` that simulates O(dirty) CoW
 * lease acquisition, forking, and records the exact teardown ordering.
 */
const makeMockWorkspace = (events: Array<string>) => {
  const dirs = new Map<string, string>()
  let seq = 0

  const copyDir = (src: string, dst: string): void => {
    mkdirSync(dst, { recursive: true })
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
  }

  const service: SfsWorkspace.SfsWorkspaceService = {
    doctor: () =>
      Effect.succeed({
        platform: process.platform,
        arch: process.arch,
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        binarySha256: "a".repeat(64),
        devFuseRw: true,
        fusermount3: true,
        noNewPrivs: false,
        mountNfs: false,
        macUsermount: -1,
        fuseUsable: true,
        nfsUsable: false,
        recommendedBackend: "fuse",
        shadowEvidenceOnly: true
      }),
    pinLocalSnapshot: (opts) =>
      Effect.succeed({
        snapshotId: opts.snapshotId ?? `snap-${++seq}`,
        manifestDigest: "b".repeat(64),
        entryCount: 1,
        blobCount: 1,
        bytesCaptured: 16
      }),
    acquireLease: (opts) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const viewId = SfsWorkspace.viewIdFromKey(opts.idempotencyKey)
          const dir = join(root, `lease-${++seq}-${viewId}`)
          if (opts.sourceDir !== undefined) copyDir(opts.sourceDir, dir)
          else mkdirSync(dir, { recursive: true })
          dirs.set(viewId, dir)
          events.push(`acquire:${opts.idempotencyKey}`)
          return {
            leaseId: `${opts.idempotencyKey}:${viewId}`,
            idempotencyKey: opts.idempotencyKey,
            viewId,
            root: dir,
            backend: "fuse" as const,
            mountIdentity: "mountinfo:42",
            instanceId: 7,
            baseDigest: "c".repeat(64),
            observed: opts.observed ?? false,
            authoritative: false as const
          }
        }),
        (lease) =>
          Effect.sync(() => {
            events.push(`release:${lease.idempotencyKey}`)
            dirs.delete(lease.viewId)
            rmSync(lease.root, { recursive: true, force: true })
          })
      ),
    forkLease: (parent, opts) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const viewId = SfsWorkspace.viewIdFromKey(opts.idempotencyKey)
          const dir = join(root, `fork-${++seq}-${viewId}`)
          copyDir(parent.root, dir)
          dirs.set(viewId, dir)
          events.push(`fork:${parent.idempotencyKey}->${opts.idempotencyKey}`)
          return {
            leaseId: `${opts.idempotencyKey}:${viewId}`,
            idempotencyKey: opts.idempotencyKey,
            viewId,
            root: dir,
            backend: parent.backend,
            mountIdentity: parent.mountIdentity,
            instanceId: parent.instanceId,
            baseDigest: parent.baseDigest,
            observed: opts.observed ?? parent.observed,
            authoritative: false as const
          }
        }),
        (lease) =>
          Effect.sync(() => {
            events.push(`release:${lease.idempotencyKey}`)
            dirs.delete(lease.viewId)
            rmSync(lease.root, { recursive: true, force: true })
          })
      ),
    sealLease: (lease) =>
      Effect.succeed({
        viewId: lease.viewId,
        sealed: true as const,
        authoritative: false as const,
        instanceId: lease.instanceId ?? 0,
        baseDigest: lease.baseDigest
      }),
    readJournal: () =>
      Effect.fail(new SfsWorkspace.WorkspaceError({ code: "unavailable", message: "no journal in mock" })),
    exportDelta: (lease, opts) =>
      Effect.succeed({
        viewId: lease.viewId,
        includeScratch: opts?.includeScratch ?? false,
        entries: []
      }),
    releaseLease: (lease) =>
      Effect.sync(() => {
        events.push(`explicit-release:${lease.idempotencyKey}`)
        dirs.delete(lease.viewId)
        rmSync(lease.root, { recursive: true, force: true })
      })
  }
  return service
}

describe("SfsWorkspaceSandbox", () => {
  it.effect("refuses raw uncontained spawners and unsupported network/limit policies honestly", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const events: Array<string> = []
      const workspace = makeMockWorkspace(events)

      expect(() =>
        SfsWorkspaceSandbox.make({
          workspace,
          fs,
          spawner,
          network: "none"
        })
      ).toThrow()

      expect(() =>
        SfsWorkspaceSandbox.make({
          workspace,
          fs,
          spawner,
          limits: { cpus: 1 }
        })
      ).toThrow()

      const provider = SfsWorkspaceSandbox.make({ workspace, fs, spawner })
      const exit = yield* Effect.exit(Effect.scoped(provider.acquire("raw-spawner-session")))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(events).toEqual([])
    }).pipe(Effect.provide(rawPlatform)))

  it.effect("acquires, forks with CoW isolation, strips credential files, runs commands, and stops processes before lease release", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const seedDir = join(root, "seed")
      mkdirSync(seedDir, { recursive: true })
      writeFileSync(join(seedDir, "app.txt"), "base-v1\n")
      writeFileSync(join(seedDir, ".netrc"), "machine example.com password secret\n")
      writeFileSync(join(seedDir, ".git-credentials"), "https://user:secret@example.com\n")

      const events: Array<string> = []
      const workspace = makeMockWorkspace(events)
      const provider = SfsWorkspaceSandbox.make({
        workspace,
        fs,
        spawner,
        sourceDir: seedDir
      })

      let parentRoot = ""
      let childRoot = ""

      yield* Effect.scoped(
        Effect.gen(function*() {
          const parent = yield* provider.acquire("parent-session")
          parentRoot = parent.workdir

          // Parent modifies a file before forking; fork sees the dirty change.
          writeFileSync(join(parent.workdir, "app.txt"), "parent-dirty\n")

          const child = yield* provider.fork(parent, "child-session")
          childRoot = child.workdir

          // Credential files are stripped from the forked workspace.
          expect(existsSync(join(child.workdir, ".netrc"))).toBe(false)
          expect(existsSync(join(child.workdir, ".git-credentials"))).toBe(false)

          // Fork inherits parent's dirty content, then subsequent parent edits never leak.
          expect(readFileSync(join(child.workdir, "app.txt"), "utf8")).toBe("parent-dirty\n")
          writeFileSync(join(parent.workdir, "app.txt"), "parent-post-fork\n")
          expect(readFileSync(join(child.workdir, "app.txt"), "utf8")).toBe("parent-dirty\n")

          // Commands execute inside the child's private lease root.
          const proc = yield* child.spawn("cat app.txt && printf 'child-out\\n' > out.txt", { env: {} })
          const outChunks = yield* Stream.runCollect(proc.stdout)
          const code = yield* proc.exitCode
          expect(code).toBe(0)
          expect(Buffer.concat([...outChunks]).toString("utf8")).toBe("parent-dirty\n")
          expect(readFileSync(join(child.workdir, "out.txt"), "utf8")).toBe("child-out\n")
          expect(existsSync(join(parent.workdir, "out.txt"))).toBe(false)

          // Start a background child process in child scope; LIFO scope teardown must kill it before lease release.
          yield* child.spawn("sleep 30", { env: {} })
        })
      )

      // Both lease directories cleaned up on scope exit in LIFO order.
      expect(existsSync(childRoot)).toBe(false)
      expect(existsSync(parentRoot)).toBe(false)
      expect(events).toEqual([
        "acquire:parent-session",
        "fork:parent-session->child-session",
        "release:child-session",
        "release:parent-session"
      ])
    }).pipe(Effect.provide(platform)))
})

describe("SFS workspace configuration", () => {
  it.each(
    [
      [undefined, "off"],
      ["unknown", "off"],
      ["1", "auto"],
      [" true ", "auto"],
      ["AUTO", "auto"],
      ["required", "required"],
      [" Strict ", "required"],
      ["SHADOW", "shadow"]
    ] as const
  )("normalizes %s to %s", (raw, mode) => {
    expect(SfsWorkspace.parseMode(raw)).toBe(mode)
  })

  it("retains a stable digest when keys have no usable stem or share a truncated stem", () => {
    const id = SfsWorkspace.viewIdFromKey("///", "")
    expect(id).toMatch(/^view-[a-f0-9]{16}$/)
    expect(id).toBe(SfsWorkspace.viewIdFromKey("///"))
    const stem = "a".repeat(48)
    const first = SfsWorkspace.viewIdFromKey(stem + "/first", "ci job")
    expect(first).toMatch(/^ci-job-a{48}-[a-f0-9]{16}$/)
    expect(first).not.toBe(SfsWorkspace.viewIdFromKey(stem + "/second", "ci job"))
  })
})

describe("SFS session boundaries", () => {
  it.live("preserves file bytes and stdin, and refuses signals from a different session", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const provider = SfsWorkspaceSandbox.make({ workspace: makeMockWorkspace([]), fs, spawner })
      const session = yield* provider.acquire("writer")
      const other = yield* provider.acquire("other")
      const path = `${session.workdir}/nested/data`
      const bytes = new Uint8Array([0, 10, 255])
      expect((yield* Effect.flip(session.readFile(path))).code).toBe("not_found")
      yield* session.writeFile(path, bytes)
      expect(Array.from(yield* session.readFile(path))).toEqual(Array.from(bytes))

      const echo = yield* session.spawn("cat", { stdin: bytes, env: {} })
      const chunks = yield* Stream.runCollect(echo.stdout)
      expect(Buffer.concat([...chunks])).toEqual(Buffer.from(bytes))
      expect(yield* echo.exitCode).toBe(0)
      const running = yield* session.spawn("sleep 30", { env: {} })
      expect((yield* Effect.flip(other.kill!(running, "SIGTERM"))).code).toBe("unknown")
      yield* session.kill!(running, "SIGTERM")
      const exit = yield* Effect.exit(running.exitCode).pipe(Effect.timeout("5 seconds"))
      expect(Exit.isSuccess(exit) && exit.value === 0).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("reports file failures other than missing paths without creating a root directory", () =>
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      const failure = PlatformError.badArgument({ module: "FileSystem", method: "fixture" })
      const fs = FileSystem.makeNoop({
        readFile: () => Effect.fail(failure),
        writeFile: () => Effect.fail(failure),
        makeDirectory: () => Effect.die("unexpected directory creation")
      })
      const session = yield* SfsWorkspaceSandbox.make({ workspace: makeMockWorkspace([]), fs, spawner }).acquire("io")
      expect(yield* Effect.flip(session.readFile("/data"))).toMatchObject({ code: "unknown", cause: failure })
      expect(yield* Effect.flip(session.writeFile("/data", new Uint8Array()))).toMatchObject({
        code: "unknown",
        cause: failure
      })
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("requires containment for forks and retires explicitly destroyed parents exactly once", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const raw = yield* ChildProcessSpawner.pipe(Effect.provide(rawPlatform))
      const events: Array<string> = []
      const workspace = makeMockWorkspace(events)
      const provider = SfsWorkspaceSandbox.make({ workspace, fs, spawner })
      const parent = yield* provider.acquire("retired")
      const uncontained = SfsWorkspaceSandbox.make({ workspace, fs, spawner: raw })
      const refused = yield* Effect.flip(uncontained.fork(parent, "raw"))
      expect(refused.code).toBe("unavailable")
      expect(refused.message).toContain("contained ChildProcessSpawner")
      yield* provider.destroy!(parent)
      yield* provider.destroy!(parent)
      expect((yield* Effect.flip(provider.fork(parent, "late"))).code).toBe("not_found")
      expect(events).toEqual(["acquire:retired", "explicit-release:retired"])
      expect(existsSync(parent.workdir)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps the workspace cause and distinguishes unavailable mounts from view failures", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const workspace = makeMockWorkspace([])
      const mount = new SfsWorkspace.WorkspaceError({ code: "mount_failed", message: "mount refused" })
      const view = new SfsWorkspace.WorkspaceError({ code: "view_failed", message: "fork refused" })
      const release = new SfsWorkspace.WorkspaceError({ code: "unavailable", message: "daemon offline" })
      const provider = SfsWorkspaceSandbox.make({
        fs,
        spawner,
        workspace: {
          ...workspace,
          acquireLease: (options) => {
            if (options.idempotencyKey === "active") return workspace.acquireLease(options)
            return Effect.fail(options.idempotencyKey === "mount" ? mount : view)
          },
          forkLease: (_, options) => Effect.fail(options.idempotencyKey === "mount" ? mount : view),
          releaseLease: () => Effect.fail(release)
        }
      })
      const workdir = yield* Effect.scoped(Effect.gen(function*() {
        const parent = yield* provider.acquire("active")
        for (const [key, cause, code] of [["mount", mount, "unavailable"], ["view", view, "spawn_error"]] as const) {
          expect(yield* Effect.flip(provider.acquire(key))).toMatchObject({ code, cause })
          expect(yield* Effect.flip(provider.fork(parent, key))).toMatchObject({ code, cause })
        }
        expect(yield* Effect.flip(provider.destroy!(parent))).toMatchObject({ code: "unavailable", cause: release })
        expect(existsSync(parent.workdir)).toBe(true)
        return parent.workdir
      }))
      // The scoped lease still owns cleanup when the explicit release failed.
      expect(existsSync(workdir)).toBe(false)
    }).pipe(Effect.provide(platform)))
})
