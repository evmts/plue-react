import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import * as NodeSfsWorkspace from "../src/NodeSfsWorkspace.js"

let directory: string
let sourceDir: string
let stateDir: string

beforeEach(async () => {
  directory = await Fs.mkdtemp(join(tmpdir(), "smthrs-clone-"))
  sourceDir = join(directory, "source")
  stateDir = join(directory, "state")
  await Fs.mkdir(sourceDir)
  await Fs.writeFile(join(sourceDir, "input"), "first")
})

afterEach(async () => {
  await Fs.rm(directory, { force: true, recursive: true })
})

const make = () => NodeSfsWorkspace.make({ stateDir, environment: {} })
const read = (root: string) => Effect.promise(() => Fs.readFile(join(root, "input"), "utf8"))

it("pins bytes and exclusions once, isolates siblings and removes all clones with their scope", async () => {
  await Fs.writeFile(join(sourceDir, "ignored"), "excluded")
  await Fs.symlink("input", join(sourceDir, "link"))
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* make()
    const pin = yield* ws.pinLocalSnapshot({ sourceDir, exclude: ["ignored"] })
    expect(pin).toMatchObject({ entryCount: 2, blobCount: 1, bytesCaptured: 5 })
    yield* Effect.promise(() => Fs.writeFile(join(sourceDir, "input"), "other"))
    const changed = yield* ws.pinLocalSnapshot({ sourceDir, exclude: ["ignored"] })
    expect(changed.manifestDigest).not.toBe(pin.manifestDigest)
    expect(Exit.isFailure(yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir, snapshotId: pin.snapshotId })))).toBe(
      true
    )
    const first = yield* ws.acquireLease({ idempotencyKey: "one", sourceDir, snapshotId: pin.snapshotId })
    expect(first).toMatchObject({
      backend: "clone-fallback",
      observed: false,
      authoritative: false,
      baseDigest: pin.manifestDigest
    })
    expect(yield* read(first.root)).toBe("first")
    expect(yield* Effect.promise(() => Fs.readdir(first.root))).toEqual(["input", "link"])
    expect(yield* Effect.promise(() => Fs.readlink(join(first.root, "link")))).toBe("input")
    yield* Effect.promise(() => Fs.writeFile(join(first.root, "input"), "dirty"))
    const second = yield* ws.acquireLease({ idempotencyKey: "two", snapshotId: pin.snapshotId })
    expect(yield* read(second.root)).toBe("first")
    const child = yield* ws.acquireLease({ idempotencyKey: "child", parentViewId: first.viewId, sourceDir })
    expect(yield* read(child.root)).toBe("dirty")
    yield* ws.releaseLease(first)
    expect(yield* read(child.root)).toBe("dirty")
  })))
  expect(await Fs.readdir(join(stateDir, "clones"))).toEqual([])
})

it("refuses unavailable pins, stale parents, unsupported clone semantics and false receipts", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* make()
    const opts = { idempotencyKey: "job", sourceDir }
    for (
      const selection of [
        { snapshotId: "missing" },
        { parentViewId: "gone" },
        { repoId: "a/b" },
        { writable: false },
        { mode: "required" as const }
      ]
    ) {
      expect(Exit.isFailure(yield* Effect.exit(ws.acquireLease({ ...opts, ...selection })))).toBe(true)
    }
    const parent = yield* ws.acquireLease(opts)
    expect(Exit.isFailure(yield* Effect.exit(ws.acquireLease(opts)))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ws.forkLease(parent, { idempotencyKey: "child", includeDirty: false }))))
      .toBe(true)
    const failure = yield* Effect.flip(ws.sealLease(parent))
    const detail = `lease ${parent.viewId} has no active SFS view to seal`
    expect(failure).toMatchObject({
      _tag: "@smthrs/sandbox/SfsWorkspace/WorkspaceError",
      code: "seal_failed",
      message: `failed to seal lease ${parent.viewId}: ${detail}`
    })
    expect(failure.cause).toBeInstanceOf(Error)
    expect(failure.cause).toMatchObject({ _tag: "SfsSeal", name: "Error", message: detail })
    expect(Exit.isFailure(yield* Effect.exit(ws.exportDelta(parent)))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ws.readJournal(parent)))).toBe(true)
    yield* ws.releaseLease(parent)
    const replacement = yield* ws.acquireLease(opts)
    yield* ws.releaseLease(parent)
    expect(yield* read(replacement.root)).toBe("first")
    expect(Exit.isFailure(yield* Effect.exit(ws.forkLease(parent, { idempotencyKey: "child" })))).toBe(true)
  })))
})

it("detects a changed pin and removes partial clones after capture errors", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* make()
    const pin = yield* ws.pinLocalSnapshot({ sourceDir })
    const clones = join(stateDir, "clones")
    const entries = yield* Effect.promise(() => Fs.readdir(clones))
    yield* Effect.promise(() => Fs.writeFile(join(clones, entries[0]!, "input"), "other"))
    expect(
      Exit.isFailure(
        yield* Effect.exit(ws.acquireLease({ idempotencyKey: "job", snapshotId: pin.snapshotId, sourceDir }))
      )
    ).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir: join(directory, "absent") })))).toBe(true)
    expect(yield* Effect.promise(() => Fs.readdir(clones))).toEqual(entries)
  })))
})

// Only the two daemon fixtures need a POSIX executable. Clone tests above run on every host.
const daemonIt = it.skipIf(process.platform === "win32")

daemonIt("terminates an unready daemon and removes its private state", async () => {
  const executable = join(directory, "fixture-sfs")
  await Fs.writeFile(
    executable,
    `#!/bin/sh
if [ "$1" = "doctor" ]; then
  echo '{"recommendedBackend":"nfs"}'
else
  echo '{"ready":false}'
  exec /bin/sleep 30
fi
`,
    { mode: 0o700 }
  )
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ws = yield* NodeSfsWorkspace.make({ stateDir, executable, defaultMode: "required" })
    expect(Exit.isFailure(yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir })))).toBe(true)
    expect(yield* Effect.promise(() => Fs.readdir(stateDir))).toEqual([])
  })))
})

const startFixtureControlPlane = async (
  handler: (req: Http.IncomingMessage, res: Http.ServerResponse) => void
) => {
  const server = Http.createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  const executable = join(directory, `fixture-sfs-${port}`)
  await Fs.writeFile(
    executable,
    `#!/bin/sh
if [ "$1" = "doctor" ]; then
  echo '{"recommendedBackend":"nfs"}'
else
  echo '{"ready":true,"ctlPort":${port},"nfsPort":0}'
  exec /bin/sleep 30
fi
`,
    { mode: 0o700 }
  )
  return {
    executable,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

daemonIt("uses a verified clone on CacheFull in auto mode and fails in required mode", async () => {
  const seen: Array<string> = []
  let reason = "CacheFull"
  const fixture = await startFixtureControlPlane((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    req.resume()
    res.writeHead(413, { "content-type": "application/json", connection: "close" })
    res.end(JSON.stringify({ error: "snapshot_failed", reason }))
  })
  try {
    await Fs.writeFile(join(sourceDir, "ignored"), "excluded")
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, executable: fixture.executable, defaultMode: "auto" })
      const pin = yield* ws.pinLocalSnapshot({ sourceDir, exclude: ["ignored"] })
      expect(pin.snapshotId.startsWith("clone-")).toBe(true)
      expect(pin).toMatchObject({ entryCount: 1, blobCount: 1, bytesCaptured: 5 })

      // Mutate sourceDir after pin to verify the clone fallback uses the immutable pinned base.
      yield* Effect.promise(() => Fs.writeFile(join(sourceDir, "input"), "second"))

      const fromPin = yield* ws.acquireLease({ idempotencyKey: "from-pin", snapshotId: pin.snapshotId, mode: "auto" })
      expect(fromPin).toMatchObject({
        backend: "clone-fallback",
        observed: false,
        authoritative: false,
        baseDigest: pin.manifestDigest
      })
      expect(yield* read(fromPin.root)).toBe("first")
      expect(yield* Effect.promise(() => Fs.readdir(fromPin.root))).toEqual(["input"])

      // A clone-only fallback snapshot must never satisfy required mode.
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            ws.acquireLease({ idempotencyKey: "from-pin-req", snapshotId: pin.snapshotId, mode: "required" })
          )
        )
      ).toBe(true)

      // Direct acquireLease in auto mode also falls back to a verified clone on 413 CacheFull.
      const direct = yield* ws.acquireLease({
        idempotencyKey: "direct-auto",
        sourceDir,
        exclude: ["ignored"],
        mode: "auto"
      })
      expect(direct).toMatchObject({ backend: "clone-fallback", observed: false, authoritative: false })
      expect(yield* read(direct.root)).toBe("second")
      expect(yield* Effect.promise(() => Fs.readdir(direct.root))).toEqual(["input"])

      // Direct acquireLease in required mode must fail on 413 CacheFull.
      expect(
        Exit.isFailure(
          yield* Effect.exit(ws.acquireLease({ idempotencyKey: "direct-req", sourceDir, mode: "required" }))
        )
      ).toBe(true)

      // Non-CacheFull 413 responses (e.g. FileTooBig) must still fail in auto mode.
      reason = "FileTooBig"
      expect(Exit.isFailure(yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir, exclude: ["ignored"] })))).toBe(true)
    })))

    // Control plane should never have been asked to open a daemon view for clone-only fallbacks.
    expect(seen.length).toBeGreaterThanOrEqual(4)
    expect(seen.every((entry) => entry === "POST /ctl/snapshots/local")).toBe(true)
    expect(await Fs.readdir(stateDir)).toEqual(["clones"])
    expect(await Fs.readdir(join(stateDir, "clones"))).toEqual([])

    // defaultMode: "required" must also fail pinLocalSnapshot directly on 413 CacheFull without leaking clones.
    reason = "CacheFull"
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ws = yield* NodeSfsWorkspace.make({ stateDir, executable: fixture.executable, defaultMode: "required" })
      expect(Exit.isFailure(yield* Effect.exit(ws.pinLocalSnapshot({ sourceDir })))).toBe(true)
      expect(yield* Effect.promise(() => Fs.readdir(join(stateDir, "clones")))).toEqual([])
    })))
    expect(await Fs.readdir(stateDir)).toEqual(["clones"])
    expect(await Fs.readdir(join(stateDir, "clones"))).toEqual([])
  } finally {
    await fixture.close()
  }
})
