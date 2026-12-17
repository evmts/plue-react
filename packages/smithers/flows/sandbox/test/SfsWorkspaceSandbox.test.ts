import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, FileSystem, Stream } from "effect"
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
