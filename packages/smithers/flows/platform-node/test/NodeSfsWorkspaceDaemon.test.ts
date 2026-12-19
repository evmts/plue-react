import { SfsWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { expect, it, type TestContext } from "vitest"
import { execute, launch } from "../src/internal/SfsProcess.js"
import * as NodeSfsWorkspace from "../src/NodeSfsWorkspace.js"

const posix = it.skipIf(process.platform === "win32").concurrent

const checkout = async (onTestFinished: TestContext["onTestFinished"]) => {
  const root = await Fs.mkdtemp(join(tmpdir(), "smthrs-daemon-"))
  onTestFinished(() => Fs.rm(root, { force: true, recursive: true }))
  const stateDir = join(root, "state")
  const sourceDir = join(root, "source")
  await Fs.mkdir(sourceDir)
  const executable = join(root, "sfs")
  const install = async (body: string, backend = "nfs", doctor = "") => {
    await Fs.writeFile(
      executable,
      [
        "#!/bin/sh",
        "set -eu",
        "if [ \"$1\" = doctor ]; then",
        doctor,
        "echo '" + JSON.stringify({ recommendedBackend: backend }) + "'",
        "exit 0",
        "fi",
        "[ \"$1\" = daemon ]",
        body,
        ""
      ].join("\n"),
      { mode: 0o700 }
    )
  }
  const startFailure = () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ executable, stateDir, defaultMode: "required" })
      return yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir }))
    })))
  return { root, stateDir, sourceDir, executable, install, startFailure }
}

// A mount can only be discarded after the entire supervisor scope closes.
// A clean exit is insufficient if a later cleanup step fails or hangs.
const readyCommand = ["-e", "console.log(JSON.stringify({ ready: true, ctlPort: 4321 }))"]

posix("reports an uncertain stop when teardown fails after a clean daemon exit", async ({ expect }) => {
  const scope = Scope.makeUnsafe()
  let entered = false
  await Effect.runPromise(Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      entered = true
      throw new Error("teardown failed")
    })
  ))
  const daemon = launch(process.execPath, readyCommand, scope)
  let stopped: boolean
  try {
    expect((await daemon.ready).ctlPort).toBe(4321)
  } finally {
    stopped = await daemon.stop()
  }
  expect(stopped).toBe(false)
  expect(entered).toBe(true)
})

posix("bounds a stalled stop without interrupting the remaining finalizer", async ({ expect }) => {
  const scope = Scope.makeUnsafe()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<boolean>()
  let entered = false
  await Effect.runPromise(Scope.addFinalizer(
    scope,
    Effect.promise(async (signal) => {
      entered = true
      await release.promise
      finished.resolve(!signal.aborted)
    })
  ))
  const daemon = launch(process.execPath, readyCommand, scope)
  // Even a failed startup owns the scope until stop. Always release the
  // finalizer, including when the shutdown assertions fail.
  const [ready] = await Promise.allSettled([daemon.ready])
  try {
    const start = performance.now()
    const stopped = await daemon.stop()
    expect(ready).toMatchObject({ status: "fulfilled", value: { ctlPort: 4321 } })
    expect(stopped).toBe(false)
    // Allow for timer rounding at the seven-second deadline.
    expect(performance.now() - start).toBeGreaterThanOrEqual(6900)
    expect(entered).toBe(true)
  } finally {
    release.resolve()
  }
  expect(await finished.promise).toBe(true)
})

posix("cleans failed daemon starts and surfaces the original transport error", async ({ onTestFinished }) => {
  const { stateDir, install, startFailure } = await checkout(onTestFinished)
  await install("exit 1", "clone-fallback")
  expect(await startFailure()).toMatchObject({
    code: "mount_failed",
    message: expect.stringMatching(/SFS native mount unavailable/)
  })
  await install("echo 'denied by host' >&2; exit 17")
  expect(await startFailure()).toMatchObject({
    code: "mount_failed",
    message: expect.stringMatching(/exited early with code 17: denied by host/)
  })
  await install("echo 'not-json'; exec /bin/sleep 60")
  expect(await startFailure()).toMatchObject({ code: "mount_failed", message: expect.stringMatching(/JSON/) })
  // Permission is revoked after doctor succeeds, before the actual spawn.
  await install("exit 1", "nfs", "chmod 600 \"$0\"")
  expect(await startFailure()).toMatchObject({ code: "mount_failed", message: expect.stringMatching(/EACCES/) })
  expect(await Fs.readdir(stateDir)).toEqual([])
})

posix("bounds probes, rejects partial output and preserves only the diagnostic tail", async ({ expect }) => {
  await expect(execute("/bin/sleep", ["20"], 250)).rejects.toThrow(/timed out after .*250ms/i)
  await expect(execute(process.execPath, ["-e", "process.stdout.write('x'.repeat(1024 * 1024 + 1))"], 5000))
    .rejects.toThrow(/output limit/)
  const error = await execute(process.execPath, [
    "-e",
    "process.stderr.write(\"discard\" + \"x\".repeat(4096) + \"denied\"); process.exitCode = 17"
  ], 5000).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toContain("code 17")
  expect(String(error)).toContain("denied")
  expect(String(error)).not.toContain("discard")
})

posix("cleans the daemon process group when readiness fails", async ({ expect, onTestFinished }) => {
  const { root, install, startFailure } = await checkout(onTestFinished)
  await install([
    "/bin/sleep 15 </dev/null >/dev/null 2>&1 &",
    "echo $! > \"$0.descendant\"",
    "echo 'not-json'",
    "exec /bin/sleep 15"
  ].join("\n"))
  expect((await startFailure()).message).toMatch(/JSON/)
  const pid = Number(await Fs.readFile(join(root, "sfs.descendant"), "utf8"))
  expect(pid).toBeGreaterThan(1)
  await expect.poll(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ESRCH"
    }
  }).toBe(true)
})

posix("bounds partial ready messages from a daemon that never sends a newline", async ({ onTestFinished }) => {
  const { stateDir, install, startFailure } = await checkout(onTestFinished)
  await install("exec \"" + process.execPath + "\" -e 'setInterval(() => process.stdout.write(\"x\".repeat(8192)), 5)'")
  expect(await startFailure()).toMatchObject({
    code: "mount_failed",
    message: expect.stringMatching(/oversized sfsd ready payload/)
  })
  expect(await Fs.readdir(stateDir)).toEqual([])
})

posix("bounds a ready message even when the last chunk also includes a newline", async ({ onTestFinished }) => {
  const { install, startFailure } = await checkout(onTestFinished)
  await install(
    `exec "${process.execPath}" -e 'console.log(" ".repeat(65537) + JSON.stringify({ ready: true, ctlPort: 1 }))'`
  )
  expect((await startFailure()).message).toMatch(/oversized sfsd ready payload/)
})

posix("quarantines a nonempty mount if a daemon falsely reports FUSE readiness", async ({ onTestFinished }) => {
  const { stateDir, install, startFailure } = await checkout(onTestFinished)
  await install(
    [
      "while [ \"$1\" != --mount ]; do shift; done",
      "echo keep > \"$2/protected\"",
      "echo '{\"ready\":true,\"ctlPort\":1}'",
      "exec /bin/sleep 60"
    ].join("\n"),
    "fuse"
  )
  expect(await startFailure()).toMatchObject({
    code: "mount_failed",
    message: expect.stringMatching(/failed fuse.sfs mountinfo verification/)
  })
  const sessions = await Fs.readdir(stateDir)
  expect(sessions).toHaveLength(1)
  expect(await Fs.readFile(join(stateDir, sessions[0]!, "mnt", "protected"), "utf8")).toBe("keep\n")
})

posix(
  "escalates an unresponsive daemon and preserves its state until exit can be confirmed",
  async ({ expect, onTestFinished }) => {
    const { root, stateDir, install, startFailure } = await checkout(onTestFinished)
    await install([
      "trap \"\" TERM",
      "echo $$ > \"$0.pid\"",
      "echo '{\"ready\":true,\"ctlPort\":\"wrong type\"}'",
      "exec /bin/sleep 60"
    ].join("\n"))
    expect(await startFailure()).toMatchObject({
      code: "mount_failed",
      message: expect.stringMatching(/unexpected sfsd ready payload/)
    })
    const pid = Number(await Fs.readFile(join(root, "sfs.pid"), "utf8"))
    expect(pid).toBeGreaterThan(1)
    await expect.poll(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "ESRCH"
      }
    }).toBe(true)
    expect(await Fs.readdir(stateDir)).toHaveLength(1)
  }
)

posix(
  "limits readiness diagnostics to the last 4096 bytes and cleans up at the real deadline",
  async ({ onTestFinished }) => {
    const { stateDir, install, startFailure } = await checkout(onTestFinished)
    await install(
      "exec \"" + process.execPath +
        "\" -e 'process.stderr.write(\"old\" + \"x\".repeat(4100) + \"tail\"); setTimeout(() => {}, 60000)'"
    )
    const error = await startFailure()
    expect(error.code).toBe("mount_failed")
    expect(error.message).toBe("failed to start local sfsd: sfsd ready timeout: " + "x".repeat(4092) + "tail")
    expect(await Fs.readdir(stateDir)).toEqual([])
  }
)

const endpoint = async (onTestFinished: TestContext["onTestFinished"], handle: Http.RequestListener) => {
  const server = Http.createServer(handle)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  onTestFinished(() =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  )
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("expected loopback control port")
  return address.port
}

posix(
  "aborts an unresponsive control request and cleans up both the snapshot and daemon",
  async ({ onTestFinished }) => {
    const { executable, stateDir, sourceDir, install } = await checkout(onTestFinished)
    const requests: Array<string> = []
    const port = await endpoint(onTestFinished, (req) => {
      req.resume()
      requests.push(req.method + " " + req.url)
    })
    await install(
      "echo '" + JSON.stringify({ ready: true, ctlPort: port }) + "'; sleep 1; echo diagnostic; exec /bin/sleep 60"
    )
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ executable, stateDir })
      const err = yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir }))
      expect(err).toMatchObject({
        code: "snapshot_failed",
        message: expect.stringMatching(/control request timed out: POST \/ctl\/snapshots\/local/)
      })
    })))
    expect(requests).toEqual(["POST /ctl/snapshots/local"])
    expect(await Fs.readdir(stateDir)).toEqual(["clones"])
    expect(await Fs.readdir(join(stateDir, "clones"))).toEqual([])
  },
  45_000
)

posix(
  "reuses one authenticated daemon across concurrent imports and preserves the first pin on errors",
  async ({ onTestFinished }) => {
    const { executable, stateDir, sourceDir, install } = await checkout(onTestFinished)
    const auth: Array<string | undefined> = []
    const id = "stable"
    const digest = "a".repeat(64)
    let response = "valid"
    const port = await endpoint(onTestFinished, (req, res) => {
      req.resume()
      auth.push(req.headers.authorization)
      if (response === "empty") return res.end()
      if (response === "abort") {
        res.writeHead(200, { "content-length": 100 })
        res.write("incomplete", () => res.destroy())
        return
      }
      if (response === "full") {
        res.writeHead(413)
        return res.end(JSON.stringify({ error: "CacheFull" }))
      }
      res.end(JSON.stringify({ snapshotId: id, manifestDigest: response === "valid" ? digest : "b".repeat(64) }))
    })
    await install([
      "printf \"%s\\n\" \"$@\" >> \"$0.args\"",
      "echo '" + JSON.stringify({ ready: true, ctlPort: port }) + "'",
      "exec /bin/sleep 60"
    ].join("\n"))
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ executable, stateDir, cacheMaxBytes: 321 })
      const pin = () => ws.pinLocalSnapshot({ sourceDir, snapshotId: id })
      const [first, second] = yield* Effect.all([pin(), pin()], { concurrency: 2 })
      expect(second).toBe(first)
      expect(first).toMatchObject({ manifestDigest: digest, snapshotId: id })
      response = "empty"
      expect((yield* Effect.flip(pin())).message).toMatch(/HTTP 200/)
      response = "abort"
      expect((yield* Effect.flip(pin())).code).toBe("snapshot_failed")
      response = "changed"
      expect((yield* Effect.flip(pin())).message).toMatch(/already pins different content/)
      response = "full"
      expect(yield* pin()).toBe(first)
      expect(readdirSync(join(stateDir, "clones"))).toHaveLength(1)
    })))
    const args = (await Fs.readFile(executable + ".args", "utf8")).trim().split("\n")
    expect(args.filter((arg) => arg === "daemon")).toHaveLength(1)
    expect(args[args.indexOf("--cache-max-bytes") + 1]).toBe("321")
    const token = args[args.indexOf("--ctl-token") + 1]
    expect(token).toMatch(/^[a-f0-9]{48}$/)
    expect(auth).toEqual(Array(6).fill("Bearer " + token))
    expect(await Fs.readdir(stateDir)).toEqual(["clones"])
    expect(await Fs.readdir(join(stateDir, "clones"))).toEqual([])
  }
)

posix(
  "preserves empty directories, modes and pin metadata while excluding only the selected subtree",
  async ({ onTestFinished }) => {
    const { stateDir, sourceDir } = await checkout(onTestFinished)
    await Fs.mkdir(join(sourceDir, "nested", "empty"), { recursive: true })
    await Fs.chmod(join(sourceDir, "nested"), 0o751)
    await Fs.writeFile(join(sourceDir, "nested", "skip"), "omit")
    await Fs.writeFile(join(sourceDir, "nested", "test"), "nested")
    await Fs.writeFile(join(sourceDir, "skip"), "keep")
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, defaultMode: "off" })
      const snapshot = yield* ws.pinLocalSnapshot({ sourceDir, exclude: ["nested/skip"] })
      expect(snapshot).toMatchObject({ blobCount: 2, bytesCaptured: 10, entryCount: 4 })
      const pin = { treeDigest: snapshot.manifestDigest }
      const lease = yield* ws.acquireLease({ idempotencyKey: "root", snapshotId: snapshot.snapshotId, pin })
      const child = yield* ws.forkLease(lease, { idempotencyKey: "child" })
      expect(child.pin).toEqual(pin)
      expect(child.baseDigest).toBe(snapshot.manifestDigest)
      expect(readdirSync(child.root)).toEqual(["nested", "skip"])
      expect(readdirSync(join(child.root, "nested"))).toEqual(["empty", "test"])
      const stat = yield* Effect.promise(() => Fs.stat(join(child.root, "nested")))
      expect(stat.mode & 0o777).toBe(0o751)
    })))
  }
)

posix(
  "refuses recursive capture and special files without retaining a partial snapshot",
  async ({ onTestFinished }) => {
    const { stateDir, sourceDir } = await checkout(onTestFinished)
    execFileSync("/usr/bin/mkfifo", [join(sourceDir, "pipe")])
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, defaultMode: "off" })
      const unsupported = yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir }))
      expect(unsupported.message).toMatch(/unsupported file in clone snapshot: pipe/)
      const recursive = yield* Effect.flip(ws.pinLocalSnapshot({ sourceDir: stateDir }))
      expect(recursive.message).toMatch(/clone state directory must be outside/)
      expect(readdirSync(join(stateDir, "clones"))).toEqual([])
    })))
  }
)

posix(
  "quarantines symlink substitutions at both lease release and snapshot finalization",
  async ({ onTestFinished }) => {
    const { stateDir, sourceDir } = await checkout(onTestFinished)
    const clones = join(stateDir, "clones")
    const replace = async (target: string) => {
      await Fs.rmdir(target)
      await Fs.symlink(sourceDir, target)
    }
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, defaultMode: "off" })
      yield* ws.pinLocalSnapshot({ sourceDir })
      const base = join(clones, readdirSync(clones)[0]!)
      const lease = yield* ws.acquireLease({ idempotencyKey: "empty" })
      yield* Effect.promise(() => replace(lease.root))
      yield* Effect.promise(() => replace(base))
      const error = yield* Effect.flip(ws.releaseLease(lease))
      expect(error).toMatchObject({ code: "unmount_quarantined", message: expect.stringMatching(/refusing to delete/) })
    })))
    const retained = await Fs.readdir(clones)
    expect(retained).toHaveLength(2)
    for (const name of retained) expect(await Fs.readlink(join(clones, name))).toBe(sourceDir)
    expect(await Fs.readdir(sourceDir)).toEqual([])
  }
)

it("confines leases to their owning service even when sharing keys with a default layer", async ({ onTestFinished }) => {
  const { stateDir } = await checkout(onTestFinished)
  await Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const owner = yield* NodeSfsWorkspace.make({ stateDir, defaultMode: "off" })
      const lease = yield* owner.acquireLease({ idempotencyKey: "local" })
      const layered = yield* SfsWorkspace.SfsWorkspace
      const separate = yield* NodeSfsWorkspace.make()
      for (const other of [layered, separate]) {
        yield* other.releaseLease(lease)
        const rejected = yield* Effect.flip(other.forkLease(lease, { idempotencyKey: "child" }))
        expect(rejected.message).toMatch(/parent lease is not active/)
      }
      expect(existsSync(lease.root)).toBe(true)
      yield* owner.releaseLease(lease)
      expect(existsSync(lease.root)).toBe(false)
    }).pipe(Effect.provide(NodeSfsWorkspace.layer()))
  ))
})

posix("discards a fork if its parent is released while hashing the copied file", async ({ onTestFinished }) => {
  const { stateDir } = await checkout(onTestFinished)
  const clones = join(stateDir, "clones")
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* NodeSfsWorkspace.make({ stateDir, defaultMode: "off" })
    const parent = yield* ws.acquireLease({ idempotencyKey: "parent" })
    yield* Effect.promise(() => Fs.writeFile(join(parent.root, "payload"), Buffer.alloc(8 * 1024 * 1024)))
    const childKey = "fork"
    const prefix = SfsWorkspace.viewIdFromKey(childKey) + "-"
    const fork = yield* Effect.forkChild(Effect.flip(ws.forkLease(parent, { idempotencyKey: childKey })))
    // Wait for the actual copy, before the stream reading the destination can finish.
    yield* Effect.promise(async () => {
      const limit = Date.now() + 5_000
      while (Date.now() < limit) {
        if (readdirSync(clones).some((name) => name.startsWith(prefix) && existsSync(join(clones, name, "payload")))) {
          return
        }
        await nextTurn()
      }
      throw new Error("fork never copied the parent file")
    })
    yield* ws.releaseLease(parent)
    const error = yield* Fiber.join(fork)
    expect(error.message).toMatch(/parent released during fork/)
    expect(readdirSync(clones)).toEqual([])
  })))
})

posix(
  "sends shadow repository requests without a local import and refuses a denied view",
  async ({ onTestFinished }) => {
    const { stateDir, executable, install } = await checkout(onTestFinished)
    const urls: Array<string | undefined> = []
    let body = ""
    const port = await endpoint(onTestFinished, (req, res) => {
      urls.push(req.url)
      req.setEncoding("utf8")
      req.on("data", (chunk: string) => {
        body += chunk
      })
      req.on("end", () => {
        res.writeHead(403)
        res.end("repository unavailable")
      })
    })
    await install("echo '" + JSON.stringify({ ready: true, ctlPort: port }) + "'; exec /bin/sleep 60")
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, executable })
      const refused = yield* Effect.flip(ws.acquireLease({
        idempotencyKey: "remote",
        mode: "shadow",
        repoId: "org/repo",
        writable: false
      }))
      expect(refused).toMatchObject({
        code: "view_failed",
        message: expect.stringMatching(/HTTP 403: repository unavailable/)
      })
    })))
    expect(urls).toEqual(["/ctl/views"])
    expect(JSON.parse(body)).toMatchObject({
      viewId: SfsWorkspace.viewIdFromKey("remote"),
      repoId: "org/repo",
      observed: true,
      writable: false
    })
    expect(await Fs.readdir(stateDir)).toEqual([])
  }
)

// Root may delete a directory despite its owner's access bits.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0).concurrent(
  "keeps the original daemon error when private cache permissions prevent session cleanup",
  async ({ onTestFinished }) => {
    const { executable, install, startFailure } = await checkout(onTestFinished)
    await install([
      "while [ \"$1\" != --cache ]; do shift; done",
      "echo \"$2\" > \"$0.cache\"",
      "echo retained > \"$2/entry\"",
      "chmod 000 \"$2\"",
      "exit 19"
    ].join("\n"))
    const error = await startFailure()
    const cache = (await Fs.readFile(executable + ".cache", "utf8")).trim()
    await Fs.chmod(cache, 0o700)
    expect(await Fs.readFile(join(cache, "entry"), "utf8")).toBe("retained\n")
    expect(error).toMatchObject({
      code: "mount_failed",
      message: expect.stringMatching(/exited early with code 19/)
    })
  }
)
