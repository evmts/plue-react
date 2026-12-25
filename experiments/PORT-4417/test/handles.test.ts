/**
 * What `layerAt` adds: live handles inside the confined workspace. The published
 * helper refuses all of these, so there is no reference to compare with; each
 * result is checked against `node:fs` instead, and each refusal against a file
 * that must not have been touched.
 */
import * as Capability from "@smthrs/capability/Capability"
import * as Permission from "@smthrs/capability/Permission"
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import * as GrantStore from "@smthrs/kernel/GrantStore"
import * as Workspace from "@smthrs/kernel/Workspace"
import { NodeHost } from "@smthrs/platform-node"
import { Effect, Fiber, Layer, Sink, Stream } from "effect"
import * as ByteSize from "effect/ByteSize"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import * as nodefs from "node:fs"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import type { Session } from "./support.ts"
import { candidate, directory, type FileSystem, original, session } from "./support.ts"

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const openDescriptors = () => nodefs.readdirSync("/proc/self/fd").length

const digestOf = (fs: FileSystem.FileSystem, path: string, options?: Parameters<FileSystem.FileSystem["stream"]>[1]) =>
  Effect.gen(function*() {
    const hash = createHash("sha256")
    yield* Stream.runForEach(fs.stream(path, options), (chunk) => Effect.sync(() => hash.update(chunk)))
    return hash.digest("hex")
  })

describe("live handles in a confined workspace", () => {
  const parent = directory("handles")
  const root = join(parent, "workspace")
  const outside = join(parent, "outside")
  const at = (name: string) => join(root, name)
  const large = randomBytes(17 * 1024 * 1024 + 3)
  let candidateSession: Session
  let originalSession: Session

  before(async () => {
    nodefs.mkdirSync(at("logs"), { recursive: true })
    nodefs.mkdirSync(outside)
    nodefs.writeFileSync(join(outside, "secret.txt"), "outside\n")
    nodefs.writeFileSync(at("large.bin"), large)
    nodefs.writeFileSync(at("small.txt"), "0123456789")
    nodefs.writeFileSync(at("twice"), "linked")
    nodefs.linkSync(at("twice"), at("twice-again"))
    nodefs.symlinkSync(join(outside, "secret.txt"), at("to-secret"))
    nodefs.symlinkSync(outside, at("to-outside"))
    execFileSync("mkfifo", [at("pipe")])
    candidateSession = await session(root, candidate(root))
    originalSession = await session(root, original)
  })
  after(() => Promise.all([candidateSession.close(), originalSession.close()]))

  it("the published host refuses every one of them", async () => {
    const { fs, outcome } = originalSession
    assert.equal(await outcome(digestOf(fs, "small.txt")), "!PermissionDenied")
    assert.equal(await outcome(Effect.asVoid(fs.open("small.txt"))), "!PermissionDenied")
    assert.equal(await outcome(Stream.run(Stream.make(new Uint8Array(1)), fs.sink("new"))), "!PermissionDenied")
    assert.equal(await outcome(fs.copyFile("small.txt", "copy")), "!PermissionDenied")
    assert.equal(await outcome(fs.truncate("small.txt", 1)), "!PermissionDenied")
    assert.equal(await outcome(fs.access("small.txt")), "!PermissionDenied")
    assert.equal(await outcome(fs.utimes("small.txt", new Date(0), new Date(0))), "!PermissionDenied")
    assert.equal(await outcome(Effect.asVoid(fs.readFile("large.bin"))), "!BadResource")
  })

  it("streams a file over the whole-read ceiling, whole and in ranges", async () => {
    const { fs, outcome, run } = candidateSession
    // The ceiling on one in-memory read is a policy and stays where it was.
    assert.equal(await outcome(Effect.asVoid(fs.readFile("large.bin"))), "!BadResource")
    assert.equal(await run(digestOf(fs, "large.bin")), sha(large))
    for (const [offset, bytesToRead] of [[0, 1], [65_535, 2], [large.length - 5, 100], [large.length + 5, 9]] as const) {
      assert.equal(
        await run(digestOf(fs, "large.bin", { offset: BigInt(offset), bytesToRead: BigInt(bytesToRead) })),
        sha(large.subarray(offset, offset + bytesToRead)),
        `range ${offset}+${bytesToRead}`
      )
    }
  })

  it("writes through a sink and copies by descriptor", async () => {
    const { fs, outcome, run } = candidateSession
    const chunks = Array.from({ length: 40 }, (_, index) => new Uint8Array(100_000).fill(index))
    await run(Stream.run(Stream.fromIterable(chunks), fs.sink("logs/out.bin", { mode: 0o600 })))
    assert.equal(sha(nodefs.readFileSync(at("logs/out.bin"))), sha(Buffer.concat(chunks)))
    assert.equal(nodefs.statSync(at("logs/out.bin")).mode & 0o777, 0o600)
    assert.equal(await outcome(Stream.run(Stream.empty, fs.sink("logs/out.bin", { flag: "wx" }))), "!AlreadyExists")
    await run(fs.copyFile("large.bin", "logs/large-copy.bin"))
    assert.equal(sha(nodefs.readFileSync(at("logs/large-copy.bin"))), sha(large))
    assert.equal(await outcome(fs.copyFile("large.bin", "large.bin")), "!Unknown")
    assert.equal(nodefs.statSync(at("large.bin")).size, large.length)
  })

  it("keeps handle semantics: position, append, truncate, exclusive read-only creation", async () => {
    const { fs, run } = candidateSession
    nodefs.writeFileSync(at("handle.txt"), "0123456789")
    const seen = await run(Effect.gen(function*() {
      const file = yield* fs.open("handle.txt", { flag: "r+" })
      yield* file.seek(4n, "start")
      const buffer = new Uint8Array(3)
      yield* file.read(buffer)
      yield* file.writeAll(new TextEncoder().encode("XY"))
      yield* file.truncate(9)
      const appended = yield* fs.open("handle.txt", { flag: "a" })
      yield* appended.writeAll(new TextEncoder().encode("!"))
      yield* appended.sync
      return { read: new TextDecoder().decode(buffer), size: (yield* file.stat).size }
    }))
    assert.deepEqual(seen, { read: "456", size: ByteSize.bytes(10n) })
    assert.equal(nodefs.readFileSync(at("handle.txt"), "utf8"), "0123456XY!")
    // A file created without its own write permission stays writable through
    // the handle that created it, as with open(2).
    await run(Effect.gen(function*() {
      const file = yield* fs.open("sealed.txt", { flag: "wx", mode: 0o400 })
      yield* file.writeAll(new TextEncoder().encode("sealed"))
    }))
    assert.equal(nodefs.readFileSync(at("sealed.txt"), "utf8"), "sealed")
    await run(fs.utimes("handle.txt", new Date(1000), new Date(2000)))
    assert.equal(nodefs.statSync(at("handle.txt")).mtimeMs, 2000)
    await run(fs.access("handle.txt"))
  })

  it("refuses links, hard links, special files and paths outside, touching nothing", { timeout: 20_000 }, async () => {
    const { fs, outcome } = candidateSession
    const bytes = new Uint8Array(3)
    const listed = nodefs.readdirSync(outside)
    for (const path of ["to-secret", "to-outside/secret.txt", "to-outside/new", "twice", "pipe", "../outside/secret.txt", "."]) {
      const answers = {
        stream: await outcome(digestOf(fs, path)),
        open: await outcome(Effect.asVoid(fs.open(path, { flag: "r+" }))),
        sink: await outcome(Stream.run(Stream.make(bytes), fs.sink(path))),
        truncate: await outcome(fs.truncate(path, 0)),
        copyFrom: await outcome(fs.copyFile(path, "copied")),
        copyTo: await outcome(fs.copyFile("small.txt", path)),
        utimes: await outcome(fs.utimes(path, new Date(0), new Date(0)))
      }
      for (const [name, answer] of Object.entries(answers)) {
        assert.ok(typeof answer === "string" && answer.startsWith("!"), `${name} ${path} answered ${String(answer)}`)
      }
    }
    assert.equal(nodefs.readFileSync(join(outside, "secret.txt"), "utf8"), "outside\n")
    assert.deepEqual(nodefs.readdirSync(outside), listed)
    assert.equal(nodefs.readFileSync(at("twice"), "utf8"), "linked")
    assert.equal(nodefs.existsSync(at("copied")), false)
    assert.ok(nodefs.statSync(join(outside, "secret.txt")).mtimeMs > 0)
  })

  it("asks the grant store before a handle exists, and refuses what it refuses", async () => {
    const rule = (effect: "allow" | "deny", action: Capability.Action, resource: string) =>
      new Permission.Rule({ effect, pattern: new Capability.CapabilityPattern({ action, resource }) })
    const limited = await session(
      root,
      candidate(root),
      Layer.orDie(GrantStore.layer({
        attended: false,
        rules: [rule("allow", "fs:read", `${root}/**`), rule("deny", "fs:read", `${root}/logs/**`)]
      })).pipe(Layer.provide(Workspace.layer(root)))
    )
    assert.equal(await limited.run(digestOf(limited.fs, "small.txt")), sha(Buffer.from("0123456789")))
    assert.equal(await limited.outcome(digestOf(limited.fs, "logs/out.bin")), "!PermissionDenied")
    assert.equal(await limited.outcome(Stream.run(Stream.make(new Uint8Array(1)), limited.fs.sink("small.txt"))), "!PermissionDenied")
    assert.equal(nodefs.readFileSync(at("small.txt"), "utf8"), "0123456789")
    await limited.close()
  })

  it("does not follow a directory swapped for a link while the grant was pending", async () => {
    nodefs.mkdirSync(at("swap"))
    nodefs.writeFileSync(at("swap/secret.txt"), "inside\n")
    let armed = false
    const swapping = await session(
      root,
      candidate(root),
      Layer.succeed(GrantStore.GrantStore, {
        ...GrantStore.makeNoop,
        check: () =>
          Effect.sync(() => {
            if (!armed) return
            armed = false
            nodefs.renameSync(at("swap"), at("swap-moved"))
            nodefs.symlinkSync(outside, at("swap"))
          })
      })
    )
    assert.equal(await swapping.run(digestOf(swapping.fs, "swap/secret.txt")), sha(Buffer.from("inside\n")))
    armed = true
    assert.equal(await swapping.outcome(digestOf(swapping.fs, "swap/secret.txt")), "!PermissionDenied")
    await swapping.close()
  })

  it("keeps reading the inode it opened when the name is replaced mid-stream", async () => {
    const { fs, run } = candidateSession
    const content = randomBytes(1_000_000)
    nodefs.writeFileSync(at("rotating.log"), content)
    let swapped = false
    const hash = createHash("sha256")
    await run(Stream.runForEach(fs.stream("rotating.log", { chunkSize: 10_000 }), (chunk) =>
      Effect.sync(() => {
        hash.update(chunk)
        if (swapped) return
        swapped = true
        nodefs.renameSync(at("rotating.log"), at("rotating.log.1"))
        nodefs.symlinkSync(join(outside, "secret.txt"), at("rotating.log"))
      })))
    assert.equal(hash.digest("hex"), sha(content))
  })

  it("closes every descriptor after success, refusal and interruption", async () => {
    const { fs, outcome, run } = candidateSession
    const start = openDescriptors()
    for (let round = 0; round < 50; round++) {
      await run(digestOf(fs, "small.txt"))
      await outcome(digestOf(fs, "to-outside/secret.txt"))
      await outcome(digestOf(fs, "absent"))
      await outcome(fs.readDirectory("src/none", { recursive: true }))
      await run(KernelFileSystem.batch(fs)!.execute([
        { operation: "readDirectory", path: "." },
        { operation: "digest", path: "small.txt" },
        { operation: "digest", path: "absent" }
      ]))
      await outcome(fs.copyFile("small.txt", "pipe"))
      await run(Stream.run(Stream.take(fs.stream("large.bin"), 1), Sink.drain))
      await run(Effect.gen(function*() {
        const reading = yield* Effect.forkChild(digestOf(fs, "large.bin", { chunkSize: 1000 }))
        yield* Effect.sleep(1)
        yield* Fiber.interrupt(reading)
      }))
    }
    assert.equal(openDescriptors(), start)
  })

  it("lets timers run during a long sequence of answers", async () => {
    const { fs, run } = candidateSession
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    const start = performance.now()
    // Each answer is its own run: within one fiber, Effect's scheduler would yield by itself.
    while (performance.now() - start < 400) await run(fs.stat("small.txt"))
    clearInterval(timer)
    // A slice is 4 ms, so 400 ms has room for many turns.
    assert.ok(ticks >= 10, `${ticks} ticks in 400 ms`)
  })

  it("starts no helper process for any of this", async () => {
    const { fs, run } = candidateSession
    const start = NodeHost.AtomicFileSystem.helperSpawns()
    await run(digestOf(fs, "large.bin"))
    await run(fs.readFileString("small.txt"))
    await run(fs.readDirectory(".", { recursive: true }))
    assert.equal(NodeHost.AtomicFileSystem.helperSpawns(), start)
    // Control: the counter does move for an operation that is still delegated.
    await run(fs.chmod("small.txt", 0o600))
    assert.equal(NodeHost.AtomicFileSystem.helperSpawns(), start + 1)
  })
})
