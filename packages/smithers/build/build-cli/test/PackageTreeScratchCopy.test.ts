/**
 * Regression tests for `PackageTree.scratchCopy` and `materializeManifest`
 * regressions introduced in `d5791cbb30`:
 *
 * - `DT_UNKNOWN` directory entries (common on overlayfs, XFS ftype=0, FUSE, NFS)
 *   must fall back to `io.lstat` rather than falsely failing as unsupported.
 * - Genuinely unsupported special files (FIFOs, sockets, devices) must fail with
 *   the typed `ScratchCopyEntryError` (`Data.TaggedError`), preserving cleanup
 *   and `Diagnostic.describe` rendering.
 * - Concurrent copy failures must wait for in-flight sibling workers to settle
 *   before `scratchCopy` deletes the staging directory.
 * - Non-symlink `materializeManifest` must continue enforcing temp-tree parent
 *   confinement through the shared helper.
 */
import * as ChildProcess from "node:child_process"
import { createHash } from "node:crypto"
import type * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Diagnostic from "../src/Diagnostic.ts"
import * as PackageTree from "../src/PackageTree.ts"

const roots: Array<string> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map((dir) => Fs.rm(dir, { recursive: true, force: true })))
})

const makeDirs = async () => {
  const base = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-packagetree-reg-")))
  roots.push(base)
  const root = NodePath.join(base, "workspace")
  const outside = NodePath.join(base, "outside")
  await Fs.mkdir(root, { recursive: true })
  await Fs.mkdir(outside, { recursive: true })
  return { base, root, outside }
}

const asDtUnknown = (entry: NodeFs.Dirent): NodeFs.Dirent =>
  ({
    name: entry.name,
    parentPath: entry.parentPath,
    isFile: () => false,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false
  }) as NodeFs.Dirent

describe("PackageTree d5791cbb30 regression fixes", () => {
  it("copies files, directories, and symlinks when readdir returns DT_UNKNOWN entries", async () => {
    const { root } = await makeDirs()
    await Fs.mkdir(NodePath.join(root, "sub"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "root.txt"), "root\n", "utf8")
    await Fs.writeFile(NodePath.join(root, "sub", "nested.txt"), "nested\n", "utf8")
    await Fs.symlink("root.txt", NodePath.join(root, "link.txt"))

    let lstatFallbacks = 0
    const unknownIo: PackageTree.TreeIo = {
      ...Fs,
      readdir: (async (dir: NodeFs.PathLike, options?: unknown) => {
        const result = await Fs.readdir(dir, options as never)
        if (Array.isArray(result) && result.length > 0 && typeof result[0] === "object") {
          return (result as unknown as ReadonlyArray<NodeFs.Dirent>).map(asDtUnknown)
        }
        return result
      }) as PackageTree.TreeIo["readdir"],
      lstat: async (target) => {
        lstatFallbacks += 1
        return Fs.lstat(target)
      }
    }

    const scratch = await PackageTree.scratchCopy(root, ".flows", [], [], unknownIo)
    roots.push(scratch)
    expect(lstatFallbacks).toBeGreaterThanOrEqual(4)
    expect(await Fs.readFile(NodePath.join(scratch, "root.txt"), "utf8")).toBe("root\n")
    expect(await Fs.readFile(NodePath.join(scratch, "sub", "nested.txt"), "utf8")).toBe("nested\n")
    expect(await Fs.readlink(NodePath.join(scratch, "link.txt"))).toBe("root.txt")
  })

  it.skipIf(process.platform === "win32")(
    "rejects genuinely unsupported special files with typed ScratchCopyEntryError and cleans up scratch",
    async () => {
      const { root, outside } = await makeDirs()
      const temporary = NodePath.join(outside, "tmp")
      await Fs.mkdir(temporary)
      vi.stubEnv("TMPDIR", temporary)
      await Fs.writeFile(NodePath.join(root, "ok.txt"), "ok\n", "utf8")
      const fifo = NodePath.join(root, "pipe")
      ChildProcess.execFileSync("mkfifo", [fifo])

      let caught: unknown
      try {
        await PackageTree.scratchCopy(root, ".flows")
      } catch (cause) {
        caught = cause
      }
      expect(caught).toBeInstanceOf(PackageTree.ScratchCopyEntryError)
      const typed = caught as PackageTree.ScratchCopyEntryError
      expect(typed._tag).toBe("smithers-build/ScratchCopyEntryError")
      expect(typed.path).toBe(fifo)
      expect(Diagnostic.describe(typed)).toBe(`cannot copy unsupported file system entry into scratch tree: ${fifo}`)
      expect(await Fs.readdir(temporary)).toEqual([])
    }
  )

  it("waits for in-flight concurrent copy workers to settle before removing the scratch tree", async () => {
    const { root } = await makeDirs()
    await Fs.writeFile(NodePath.join(root, "a-fail.txt"), "fail\n", "utf8")
    await Fs.writeFile(NodePath.join(root, "b-slow.txt"), "slow\n", "utf8")

    const events: Array<string> = []
    const failure = new Error("copy failed")
    const io: PackageTree.TreeIo = {
      ...Fs,
      copyFile: async (src, dest, mode) => {
        const name = NodePath.basename(String(src))
        if (name === "a-fail.txt") {
          events.push("fail-reject")
          throw failure
        }
        events.push("slow-start")
        await new Promise((resolve) => setTimeout(resolve, 40))
        await Fs.copyFile(src, dest, mode)
        events.push("slow-done")
      },
      rm: async (target, options) => {
        events.push("rm")
        await Fs.rm(target, options)
      }
    }

    await expect(PackageTree.scratchCopy(root, ".flows", [], [], io)).rejects.toBe(failure)
    expect(events.indexOf("slow-done")).toBeGreaterThan(-1)
    expect(events.indexOf("rm")).toBeGreaterThan(events.indexOf("slow-done"))
  })

  it("refuses escaping temp parents in the non-symlink materializeManifest fast path", async () => {
    const { root, outside } = await makeDirs()
    const cas = NodePath.join(root, ".flows", "cas")
    await Fs.mkdir(cas, { recursive: true })
    const digest = createHash("sha256").update("body").digest("hex")
    await Fs.writeFile(NodePath.join(cas, digest), "body", "utf8")

    const escapingIo: PackageTree.TreeIo = {
      ...Fs,
      realpath: (async (target: NodeFs.PathLike) => {
        const text = String(target)
        if (text.endsWith(`${NodePath.sep}sub`)) return outside
        return Fs.realpath(target)
      }) as PackageTree.TreeIo["realpath"]
    }

    await expect(
      PackageTree.materializeManifest(
        root,
        ".flows",
        {
          outDir: "dist",
          entries: [{ path: "sub/a.txt", kind: "file", digest, executable: false, target: "" }]
        },
        escapingIo
      )
    ).rejects.toThrow(/materialize refused a path that leaves the outDir: sub\/a\.txt/)
  })
})
