/**
 * End-to-end integration tests for opt-in SFS Copy-on-Write workspaces,
 * non-authoritative shadow observation diagnostics, `sfs doctor --json`,
 * local-only `sfs daemon --local` HTTP control-plane lifecycle, and
 * `PackageRunner` (`SMTHRS_SFS=auto|required|shadow`) wiring.
 *
 * No hardcoded repository or binary paths: the `sfs` executable is discovered
 * dynamically via `SMTHRS_SFS_BIN`, `SFS_BIN`, sibling `sfs-src/zig-out/bin/sfs`,
 * or `PATH`; binary-backed tests skip cleanly if no `sfs` binary is built yet.
 */
import { NodeSfsWorkspace } from "@smthrs/platform-node"
import { SfsWorkspace } from "@smthrs/sandbox"
import { Smithers as S } from "@smthrs/targets"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { type ChildProcess, spawn } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as SfsObserved from "../src/internal/SfsObserved.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"

const resolveSfsBin = (): string | undefined => {
  const fromEnv = process.env["SMTHRS_SFS_BIN"] ?? process.env["SFS_BIN"]
  if (fromEnv && NodeFs.existsSync(fromEnv)) return fromEnv
  const sibling = Path.resolve(import.meta.dirname, "../../../../../../sfs-src/zig-out/bin/sfs")
  if (NodeFs.existsSync(sibling)) return sibling
  for (const dir of (process.env["PATH"] ?? "").split(Path.delimiter)) {
    if (!dir) continue
    for (const name of ["sfs", "sfsd"]) {
      const candidate = Path.join(dir, name)
      if (NodeFs.existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const SFS_BIN = resolveSfsBin()

const temporary: Array<string> = []
const children: Array<ChildProcess> = []

afterEach(async () => {
  while (children.length > 0) {
    const child = children.pop()!
    if (child.exitCode !== null || child.signalCode !== null) continue
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 1500)
      child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill("SIGTERM")
    })
  }
  await Promise.all(temporary.splice(0).map((dir) => Fs.rm(dir, { recursive: true, force: true })))
})

const mkTempDir = async (prefix: string): Promise<string> => {
  const dir = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), prefix)))
  temporary.push(dir)
  return dir
}

const waitForReadyLine = (child: ChildProcess, timeoutMs = 15_000): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      reject(new Error(`sfs daemon timed out waiting for ready line; stdout=${stdout} stderr=${stderr}`))
    }, timeoutMs)
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8")
      const nl = stdout.indexOf("\n")
      if (nl === -1) return
      const line = stdout.slice(0, nl).trim()
      clearTimeout(timer)
      child.stdout?.off("data", onData)
      try {
        resolve(JSON.parse(line) as Record<string, unknown>)
      } catch (err) {
        reject(new Error(`invalid ready JSON from sfs daemon: ${line} (${String(err)})`))
      }
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`sfs daemon exited before ready (code=${code}, signal=${signal}): ${stderr}`))
    })
  })

describe("SFS workspace mode, view IDs, and non-authoritative shadow comparison", () => {
  it("parses SMTHRS_SFS mode strictly and derives deterministic safe view IDs", () => {
    expect(SfsWorkspace.parseMode(undefined)).toBe("off")
    expect(SfsWorkspace.parseMode("")).toBe("off")
    expect(SfsWorkspace.parseMode("off")).toBe("off")
    expect(SfsWorkspace.parseMode("auto")).toBe("auto")
    expect(SfsWorkspace.parseMode("1")).toBe("auto")
    expect(SfsWorkspace.parseMode("required")).toBe("required")
    expect(SfsWorkspace.parseMode("strict")).toBe("required")
    expect(SfsWorkspace.parseMode("shadow")).toBe("shadow")
    expect(SfsWorkspace.parseMode("unknown")).toBe("off")

    const a = SfsWorkspace.viewIdFromKey("machine:run-1:ci/linux")
    const b = SfsWorkspace.viewIdFromKey("machine:run-1:ci/linux")
    const c = SfsWorkspace.viewIdFromKey("machine:run-1:ci/macos")
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^view-[a-z0-9-]+-[a-f0-9]{16}$/)
  })

  it("compares authoritative kernel records against non-authoritative SFS shadow journals honestly", () => {
    const record: ObservedReads.Record = {
      reads: [
        ["src/index.ts", "f:abc"],
        ["package.json", "f:def"],
        ["/usr/bin/node", "f:host"],
        ["/smthrs-machine/home/.npmrc", "-"]
      ],
      lists: [["src", "d:123", []]],
      links: [],
      given: []
    }

    const completeJournal: SfsWorkspace.ShadowJournal = {
      format: "sfs-shadow-journal/1",
      authoritative: false,
      viewId: "view-test-1",
      instanceId: 9,
      baseDigest: "a".repeat(64),
      sealed: true,
      incomplete: false,
      entryCount: 4,
      chainSha256: "b".repeat(64),
      receiptSha256: "c".repeat(64),
      events: [
        {
          seq: 1,
          kind: "open_read",
          path: "src/index.ts",
          entryKind: "file",
          mode: 0o644,
          size: 10,
          sha256: "0".repeat(64),
          detail: ""
        },
        {
          seq: 2,
          kind: "open_read",
          path: "/package.json",
          entryKind: "file",
          mode: 0o644,
          size: 20,
          sha256: "0".repeat(64),
          detail: ""
        },
        {
          seq: 3,
          kind: "readdir",
          path: "src",
          entryKind: "dir",
          mode: 0o755,
          size: 0,
          sha256: "0".repeat(64),
          detail: ""
        },
        {
          seq: 4,
          kind: "lookup_missing",
          path: "extra.probe",
          entryKind: null,
          mode: 0,
          size: 0,
          sha256: "0".repeat(64),
          detail: ""
        }
      ]
    }

    const matched = SfsObserved.compareShadowEvidence(record, completeJournal)
    expect(matched.authoritative).toBe(false)
    expect(matched.kernelInsideMountCount).toBe(3)
    expect(matched.kernelOutsideMountCount).toBe(2)
    expect(matched.missedInsideMount).toEqual([])
    expect(matched.shadowOnly).toEqual(["extra.probe"])
    expect(matched.matchesInsideMount).toBe(true)

    // A directory can appear in several record sections with different spellings.
    const aliases = SfsObserved.compareShadowEvidence({
      reads: [["././src/index.ts", "f:abc"]],
      lists: [[".", "d:root", []]],
      links: [["src//", 2, []]],
      given: [["src\\index.ts", "f:abc", 0]],
      stats: [["./src/", 0o755, -1]]
    }, {
      ...completeJournal,
      events: completeJournal.events.map((event, i) => ({
        ...event,
        path: ["/", "/./src/", "/src/index.ts", "src\\index.ts"][i]!
      }))
    })
    expect(aliases).toMatchObject({
      authoritative: false,
      kernelInsideMountCount: 3,
      shadowPathCount: 3,
      missedInsideMount: [],
      shadowOnly: [],
      matchesInsideMount: true
    })

    // The diagnostic caps the preview, while the evidence retains every missed path.
    const names = Array.from({ length: 10 }, (_, i) => `input-${i}`)
    const many = SfsObserved.compareShadowEvidence({
      reads: names.map((name) => [name, "f:abc"]),
      lists: []
    }, completeJournal)
    expect(many.missedInsideMount).toEqual(names)
    expect(SfsObserved.formatComparisonLine("//:test", many)).toContain(
      "[input-0, input-1, input-2, input-3, input-4, input-5, input-6, input-7 (+2 more)]"
    )

    // Missing an inside-mount read must be reported explicitly.
    const partialJournal: SfsWorkspace.ShadowJournal = {
      ...completeJournal,
      events: completeJournal.events.filter((e) => e.path !== "src/index.ts")
    }
    const missed = SfsObserved.compareShadowEvidence(record, partialJournal)
    expect(missed.authoritative).toBe(false)
    expect(missed.missedInsideMount).toEqual(["src/index.ts"])
    expect(missed.matchesInsideMount).toBe(false)
    expect(SfsObserved.formatComparisonLine("//:test", missed)).toContain("sfs-shadow (non-authoritative)")
    expect(SfsObserved.formatComparisonLine("//:test", missed)).toContain("src/index.ts")

    // Overflowed journal must never claim a match even if every path appeared before overflow.
    const overflowJournal: SfsWorkspace.ShadowJournal = {
      ...completeJournal,
      incomplete: true,
      overflowReason: "max_entries"
    }
    const overflow = SfsObserved.compareShadowEvidence(record, overflowJournal)
    expect(overflow.incomplete).toBe(true)
    expect(overflow.matchesInsideMount).toBe(false)
    expect(SfsObserved.formatComparisonLine("//:test", overflow)).toContain("overflow=max_entries")
  })
})

describe("Live sfs binary doctor, NodeSfsWorkspace fallback, and local HTTP control plane", () => {
  it.skipIf(process.platform !== "linux" || !process.env["SMTHRS_TEST_FUSE"])(
    "reads the pinned base through Linux FUSE and seals observations of a private fork",
    async () => {
      const base = await mkTempDir("smthrs-real-view-")
      const sourceDir = Path.join(base, "source")
      await Fs.mkdir(sourceDir)
      await Fs.writeFile(Path.join(sourceDir, "tracked"), "before")
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const ws = yield* NodeSfsWorkspace.make({
          executable: SFS_BIN,
          stateDir: Path.join(base, "state"),
          defaultMode: "required"
        })
        const snap = yield* ws.pinLocalSnapshot({ sourceDir })
        yield* Effect.promise(() => Fs.writeFile(Path.join(sourceDir, "tracked"), "after"))
        const parent = yield* ws.acquireLease({
          snapshotId: snap.snapshotId,
          idempotencyKey: "fuse-parent",
          observed: true
        })
        expect(parent.backend).toBe("fuse")
        expect(parent.baseDigest).toBe(snap.manifestDigest)
        yield* Effect.promise(() => Fs.writeFile(Path.join(parent.root, "changed"), "one"))
        const child = yield* ws.forkLease(parent, { idempotencyKey: "fuse-child", observed: true })
        yield* Effect.promise(async () => {
          await Fs.writeFile(Path.join(parent.root, "changed"), "two")
          expect(await Fs.readFile(Path.join(child.root, "tracked"), "utf8")).toBe("before")
          expect(await Fs.readFile(Path.join(child.root, "changed"), "utf8")).toBe("one")
          await expect(Fs.stat(Path.join(child.root, "missing"))).rejects.toMatchObject({ code: "ENOENT" })
          expect(await Fs.readdir(child.root)).toContain("tracked")
        })
        const sealed = yield* ws.sealLease(child)
        expect(sealed.authoritative).toBe(false)
        const journal = yield* ws.readJournal(child)
        expect(journal.incomplete).toBe(false)
        expect(journal.events).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "getattr_missing", path: "missing" }),
          expect.objectContaining({ kind: "readdir" }),
          expect.objectContaining({ kind: "read_data", path: "tracked" })
        ]))
      })))
    }
  )

  it.skipIf(SFS_BIN === undefined)(
    "runs real sfs doctor --json and enforces honest clone-fallback vs required mode",
    async () => {
      const base = await mkTempDir("smthrs-sfs-doctor-")
      const sourceDir = Path.join(base, "src-repo")
      const stateDir = Path.join(base, "state")
      await Fs.mkdir(Path.join(sourceDir, "sub"), { recursive: true })
      await Fs.writeFile(Path.join(sourceDir, "hello.txt"), "initial-v1\n")
      await Fs.writeFile(Path.join(sourceDir, "sub", "data.txt"), "sub-v1\n")

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const ws = yield* NodeSfsWorkspace.make({
              executable: SFS_BIN,
              stateDir,
              defaultMode: "auto"
            })
            const doc = yield* ws.doctor()
            expect(doc.shadowEvidenceOnly).toBe(true)
            expect(doc.binarySha256).toMatch(/^[a-f0-9]{64}$/)
            expect(["fuse", "nfs", "clone-fallback"]).toContain(doc.recommendedBackend)

            if (doc.recommendedBackend === "clone-fallback") {
              // `required` mode must fail visibly when host cannot mount SFS.
              const requiredExit = yield* Effect.exit(
                Effect.scoped(
                  ws.acquireLease({
                    idempotencyKey: "doctor-required-test",
                    sourceDir,
                    mode: "required"
                  })
                )
              )
              expect(Exit.isFailure(requiredExit)).toBe(true)

              // `auto` mode falls back honestly to `clone-fallback` with isolated fork CoW behavior.
              const parent = yield* ws.acquireLease({
                idempotencyKey: "doctor-auto-parent",
                sourceDir,
                mode: "auto"
              })
              expect(parent.backend).toBe("clone-fallback")
              expect(parent.observed).toBe(false)
              expect(parent.authoritative).toBe(false)

              yield* Effect.promise(() => Fs.writeFile(Path.join(parent.root, "hello.txt"), "parent-edit\n"))
              const child = yield* ws.forkLease(parent, { idempotencyKey: "doctor-auto-child" })
              expect(child.backend).toBe("clone-fallback")
              expect(yield* Effect.promise(() => Fs.readFile(Path.join(child.root, "hello.txt"), "utf8"))).toBe(
                "parent-edit\n"
              )

              yield* Effect.promise(() => Fs.writeFile(Path.join(child.root, "hello.txt"), "child-edit\n"))
              expect(yield* Effect.promise(() => Fs.readFile(Path.join(parent.root, "hello.txt"), "utf8"))).toBe(
                "parent-edit\n"
              )
              expect(yield* Effect.promise(() => Fs.readFile(Path.join(sourceDir, "hello.txt"), "utf8"))).toBe(
                "initial-v1\n"
              )
            }
          })
        )
      )
    }
  )

  it.skipIf(SFS_BIN === undefined)(
    "drives live sfs daemon --local --mode nfs HTTP control plane lifecycle",
    async () => {
      const base = await mkTempDir("smthrs-sfs-ctl-")
      const sourceDir = Path.join(base, "repo")
      const cacheDir = Path.join(base, "cache")
      const overlayDir = Path.join(base, "overlay")
      await Fs.mkdir(Path.join(sourceDir, "src"), { recursive: true })
      await Fs.mkdir(cacheDir, { recursive: true })
      await Fs.mkdir(overlayDir, { recursive: true })
      await Fs.writeFile(Path.join(sourceDir, "src", "main.ts"), "export const v = 1\n")

      const ctlToken = "local-test-ctl-token"
      const daemon = spawn(
        SFS_BIN!,
        [
          "daemon",
          "--local",
          "--mode",
          "nfs",
          "--cache",
          cacheDir,
          "--overlay-dir",
          overlayDir,
          "--ctl-port",
          "0",
          "--nfs-port",
          "0",
          "--ctl-token",
          ctlToken
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      )
      children.push(daemon)

      const ready = await waitForReadyLine(daemon)
      expect(ready["ready"]).toBe(true)
      expect(ready["mode"]).toBe("nfs")
      const ctlPort = Number(ready["ctlPort"])
      expect(Number.isInteger(ctlPort) && ctlPort > 0).toBe(true)

      const ctlUrl = `http://127.0.0.1:${ctlPort}`
      const authHeaders = {
        authorization: `Bearer ${ctlToken}`,
        "content-type": "application/json"
      }

      // 1. Pin immutable local snapshot -> HTTP 201
      const snapRes = await fetch(`${ctlUrl}/ctl/snapshots/local`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sourceDir, snapshotId: "snap-local-1", exclude: [".git"] })
      })
      expect(snapRes.status).toBe(201)
      const snap = (await snapRes.json()) as {
        snapshotId: string
        manifestDigest: string
        entryCount: number
        blobCount: number
        bytesCaptured: number
      }
      expect(snap.snapshotId).toBe("snap-local-1")
      expect(snap.manifestDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(snap.entryCount).toBeGreaterThanOrEqual(1)
      expect(snap.blobCount).toBeGreaterThanOrEqual(1)

      // Mutating the host directory after pinning does not change the pinned snapshot's digest.
      await Fs.writeFile(Path.join(sourceDir, "src", "main.ts"), "export const v = 2\n")

      // 2. Create observed parent view -> HTTP 201
      const v1Res = await fetch(`${ctlUrl}/ctl/views`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          viewId: "view-parent",
          snapshotId: "snap-local-1",
          writable: true,
          ephemeral: true,
          observed: true
        })
      })
      expect(v1Res.status).toBe(201)
      const v1 = (await v1Res.json()) as {
        viewId: string
        baseDigest: string
        observed: boolean
        instanceId: number
      }
      expect(v1.viewId).toBe("view-parent")
      expect(v1.baseDigest).toBe(snap.manifestDigest)
      expect(v1.observed).toBe(true)

      // 3. Fork child view from parent -> HTTP 201
      const v2Res = await fetch(`${ctlUrl}/ctl/views`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          viewId: "view-child",
          parentViewId: "view-parent",
          includeDirty: true,
          includeScratch: true,
          writable: true,
          ephemeral: true,
          observed: false
        })
      })
      expect(v2Res.status).toBe(201)

      // 4. Stats report localOnly=true and activeViews=2
      const stats1 = (await (await fetch(`${ctlUrl}/ctl/stats`, { headers: authHeaders })).json()) as {
        localOnly: boolean
        activeViews: number
      }
      expect(stats1.localOnly).toBe(true)
      expect(stats1.activeViews).toBe(2)

      // 5. Seal parent view & read non-authoritative shadow journal + delta
      const sealRes = await fetch(`${ctlUrl}/ctl/views/view-parent/seal`, {
        method: "POST",
        headers: authHeaders,
        body: "{}"
      })
      expect(sealRes.status).toBe(200)
      const sealed = (await sealRes.json()) as { sealed: boolean; authoritative: boolean }
      expect(sealed.sealed).toBe(true)
      expect(sealed.authoritative).toBe(false)

      const journalRes = await fetch(`${ctlUrl}/ctl/views/view-parent/journal`, { headers: authHeaders })
      expect(journalRes.status).toBe(200)
      const journal = (await journalRes.json()) as SfsWorkspace.ShadowJournal
      expect(journal.format).toBe("sfs-shadow-journal/1")
      expect(journal.authoritative).toBe(false)
      expect(journal.sealed).toBe(true)
      expect(journal.incomplete).toBe(false)
      expect(journal.chainSha256).toMatch(/^[a-f0-9]{64}$/)
      expect(journal.receiptSha256).toMatch(/^[a-f0-9]{64}$/)

      const deltaRes = await fetch(`${ctlUrl}/ctl/views/view-parent/delta?includeScratch=1`, { headers: authHeaders })
      expect(deltaRes.status).toBe(200)
      const delta = (await deltaRes.json()) as SfsWorkspace.ViewDelta
      expect(delta.viewId).toBe("view-parent")
      expect(delta.includeScratch).toBe(true)
      expect(Array.isArray(delta.entries)).toBe(true)

      // 6. Delete both views and verify activeViews drops to 0
      expect((await fetch(`${ctlUrl}/ctl/views/view-child`, { method: "DELETE", headers: authHeaders })).status).toBe(
        200
      )
      expect((await fetch(`${ctlUrl}/ctl/views/view-parent`, { method: "DELETE", headers: authHeaders })).status).toBe(
        200
      )
      const stats2 = (await (await fetch(`${ctlUrl}/ctl/stats`, { headers: authHeaders })).json()) as {
        activeViews: number
      }
      expect(stats2.activeViews).toBe(0)
    }
  )
})

describe("PackageRunner Local CI SMTHRS_SFS integration", () => {
  const posixIt = it.skipIf(process.platform === "win32")

  posixIt(
    "mounts SFS lease in SMTHRS_SFS=auto, logs non-authoritative shadow diff in SMTHRS_SFS=shadow, and fails visibly in SMTHRS_SFS=required",
    async () => {
      const base = await mkTempDir("smthrs-sfs-runner-")
      const root = Path.join(base, "ws")
      const machinesDir = Path.join(base, "machines")
      const fuseViewDir = Path.join(base, "fuse-view")
      await Fs.mkdir(root, { recursive: true })
      await Fs.mkdir(fuseViewDir, { recursive: true })
      await Fs.writeFile(Path.join(root, "input.txt"), "host-copy\n")
      // Distinct marker file in the mocked FUSE lease proves execution ran inside the mounted view, not a native copy.
      await Fs.writeFile(Path.join(fuseViewDir, "input.txt"), "from-sfs-fuse-mount\n")
      await Fs.writeFile(Path.join(fuseViewDir, "sfs-marker.txt"), "mounted\n")

      const checkMounted = S.Shell.Test({
        sandbox: "none",
        data: [],
        machine: "ci-auto",
        shell:
          "/bin/cat sfs-marker.txt | /usr/bin/grep -q mounted && /bin/cat input.txt | /usr/bin/grep -q from-sfs-fuse-mount"
      })
      const checkShadow = S.Shell.Test({
        sandbox: "none",
        data: [],
        machine: "ci-shadow",
        observe: true,
        shell: "/bin/cat input.txt | /usr/bin/grep -q from-sfs-fuse-mount"
      })

      const index = PackageIndex.make({
        root,
        workspace: S.Workspace("sfs-runner-test", {
          repository: "git+https://example.invalid/sfs-runner-test.git",
          cache: S.Cache({ directory: ".flows" }),
          host: S.Host({ bins: ["sh"] })
        }),
        factory: undefined,
        packages: [{
          file: "PACKAGE.ts",
          packagePath: "",
          value: S.Package({
            targets: {
              checkMounted,
              checkShadow
            }
          })
        }]
      })

      let releasedLeases = 0
      const mockMountedSfs: SfsWorkspace.SfsWorkspaceService = {
        doctor: () =>
          Effect.succeed({
            platform: "linux",
            arch: "x64",
            uid: 1000,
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
        pinLocalSnapshot: () =>
          Effect.succeed({
            snapshotId: "snap-mock-1",
            manifestDigest: "b".repeat(64),
            entryCount: 2,
            blobCount: 2,
            bytesCaptured: 32
          }),
        acquireLease: (opts) =>
          Effect.acquireRelease(
            Effect.succeed({
              leaseId: `lease:${opts.idempotencyKey}`,
              idempotencyKey: opts.idempotencyKey,
              viewId: SfsWorkspace.viewIdFromKey(opts.idempotencyKey),
              root: fuseViewDir,
              backend: "fuse" as const,
              mountIdentity: "mountinfo:99",
              instanceId: 42,
              baseDigest: "b".repeat(64),
              observed: opts.observed ?? false,
              authoritative: false as const
            }),
            () =>
              Effect.sync(() => {
                releasedLeases += 1
              })
          ),
        forkLease: () => Effect.fail(new SfsWorkspace.WorkspaceError({ code: "unavailable", message: "unused" })),
        sealLease: (lease) =>
          Effect.succeed({
            viewId: lease.viewId,
            sealed: true as const,
            authoritative: false as const,
            instanceId: 42,
            baseDigest: lease.baseDigest
          }),
        readJournal: (lease) =>
          Effect.succeed({
            format: "sfs-shadow-journal/1" as const,
            authoritative: false as const,
            viewId: lease.viewId,
            instanceId: 42,
            baseDigest: lease.baseDigest,
            sealed: true,
            incomplete: false,
            entryCount: 1,
            chainSha256: "c".repeat(64),
            receiptSha256: "d".repeat(64),
            events: [
              {
                seq: 1,
                kind: "open_read" as const,
                path: "input.txt",
                entryKind: "file" as const,
                mode: 0o644,
                size: 20,
                sha256: "0".repeat(64),
                detail: ""
              }
            ]
          }),
        exportDelta: (lease) => Effect.succeed({ viewId: lease.viewId, includeScratch: false, entries: [] }),
        releaseLease: () =>
          Effect.sync(() => {
            releasedLeases += 1
          })
      }

      // 1. SMTHRS_SFS=auto runs directly inside the mounted FUSE view and logs [backend=fuse].
      const autoLogs: Array<string> = []
      const autoOpts = {
        index,
        cacheDirectory: ".flows",
        verb: "auto" as const,
        patterns: ["//:checkMounted"],
        environment: { PATH: "/usr/bin:/bin", SMTHRS_MACHINES: machinesDir, SMTHRS_SFS: "auto" },
        log: (line: string) => {
          autoLogs.push(line)
        }
      }
      const autoSummary = await Effect.runPromise(
        executeEffect(await plan(autoOpts), autoOpts).pipe(
          Effect.provideService(ExecutionServices, {
            ...executionServicesLive,
            sfsWorkspace: mockMountedSfs
          })
        )
      )
      expect(autoSummary.ok).toBe(true)
      expect(autoSummary.results[0]?.status).toBe("ran")
      expect(autoLogs.some((line) => line.includes("[backend=fuse]"))).toBe(true)
      expect(releasedLeases).toBeGreaterThanOrEqual(1)

      // 2. SMTHRS_SFS=shadow compares kernel recorder output against non-authoritative SFS shadow journal.
      const tracer = Path.join(base, "tools", "fake-strace")
      await Fs.mkdir(Path.dirname(tracer), { recursive: true })
      const tracedRead = Path.join(fuseViewDir, "input.txt")
      await Fs.writeFile(
        tracer,
        "#!/bin/sh\nwhile [ \"$1\" != \"-o\" ]; do shift; done\nout=\"$2\"\n" +
          "while [ \"$1\" != \"--\" ]; do shift; done\nshift\n" +
          `printf '100 openat(AT_FDCWD, "%s", O_RDONLY) = 3\\n' "${tracedRead}" > "$out"\n` +
          "exec \"$@\"\n",
        { mode: 0o755 }
      )
      const shadowLogs: Array<string> = []
      const shadowOpts = {
        index,
        cacheDirectory: ".flows",
        verb: "auto" as const,
        patterns: ["//:checkShadow"],
        environment: { PATH: "/usr/bin:/bin", SMTHRS_MACHINES: machinesDir, SMTHRS_SFS: "shadow" },
        log: (line: string) => {
          shadowLogs.push(line)
        }
      }
      const shadowSummary = await Effect.runPromise(
        executeEffect(await plan(shadowOpts), shadowOpts).pipe(
          Effect.provideService(ExecutionServices, {
            ...executionServicesLive,
            observer: () => ({ tracer, version: "6.0" }),
            sfsWorkspace: mockMountedSfs
          })
        )
      )
      expect(shadowSummary.ok).toBe(true)
      expect(shadowLogs.some((line) => line.includes("[backend=fuse,shadow-observed]"))).toBe(true)
      expect(shadowLogs.some((line) => line.includes("sfs-shadow (non-authoritative):") && line.includes("missed=0")))
        .toBe(true)

      // 3. SMTHRS_SFS=required fails visibly when SFS lease acquisition fails (e.g. mount_nfs EACCES).
      const failingSfs: SfsWorkspace.SfsWorkspaceService = {
        ...mockMountedSfs,
        acquireLease: () =>
          Effect.fail(new SfsWorkspace.WorkspaceError({ code: "mount_failed", message: "mount_nfs EACCES" }))
      }
      const reqLogs: Array<string> = []
      const reqOpts = {
        // Exercise actual machine provisioning even when the earlier check is a cache hit.
        readCache: false,
        index,
        cacheDirectory: ".flows",
        verb: "auto" as const,
        patterns: ["//:checkMounted"],
        environment: { PATH: "/usr/bin:/bin", SMTHRS_MACHINES: machinesDir, SMTHRS_SFS: "required" },
        log: (line: string) => {
          reqLogs.push(line)
        }
      }
      const reqSummary = await Effect.runPromise(
        executeEffect(await plan(reqOpts), reqOpts).pipe(
          Effect.provideService(ExecutionServices, {
            ...executionServicesLive,
            sfsWorkspace: failingSfs
          })
        )
      )
      expect(reqSummary.ok).toBe(false)
      expect(reqSummary.counts.failed).toBe(1)
      expect(reqSummary.results[0]?.status).toBe("failed")
      expect(
        reqLogs.some((line) => line.includes("mount_nfs EACCES")) ||
          String(reqSummary.results[0]?.error ?? "").includes("mount_nfs EACCES")
      ).toBe(true)
    }
  )
})
