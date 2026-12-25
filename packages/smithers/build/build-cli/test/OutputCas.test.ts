import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as CacheEvidence from "../src/internal/CacheEvidence.ts"
import {
  chunkBytes,
  hasFile,
  hydrate,
  makeLimiter,
  makeOutputBudget,
  prepare,
  readBlob,
  readIndex,
  writeBlob
} from "../src/internal/OutputCas.ts"

const roots: Array<string> = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})
const fresh = async () => {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), "output-cas-"))
  roots.push(root)
  return root
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const fileOutput = (digest: string, index?: string) => ({
  kind: "build",
  manifests: [],
  files: [{ path: "program", digest, ...(index === undefined ? {} : { index }), executable: false }]
})
const storeIndex = async (cas: string, index: unknown) => {
  const bytes = Buffer.from(JSON.stringify(index)), digest = hash(bytes)
  await writeBlob(cas, digest, bytes)
  return digest
}

describe("bounded output CAS", () => {
  it("measures only completed restore operations and cleans up on interruption", async () => {
    const cas = await fresh()
    const bytes = Buffer.from("payload")
    const digest = hash(bytes)
    const phases: Array<string> = []
    const record = (phase: string, ms: number) => {
      expect(ms).toBeGreaterThanOrEqual(0)
      phases.push(phase)
    }
    const restore = (beforeSync?: () => Promise<void>) =>
      writeBlob(cas, digest, bytes, undefined, undefined, undefined, beforeSync, record)
    await expect(restore(async () => {
      throw new Error("interrupted")
    })).rejects.toThrow("interrupted")
    expect(phases).toEqual(["blobDigestMs", "blobOpenMs", "blobWriteMs", "blobCloseMs"])
    expect(await Fs.readdir(cas)).toEqual([])
    phases.length = 0
    await restore()
    expect(phases).toEqual(["blobDigestMs", "blobOpenMs", "blobWriteMs", "blobSyncMs", "blobCloseMs", "blobPublishMs"])
    expect(await Fs.readFile(Path.join(cas, digest))).toEqual(bytes)
  })

  it("initializes a missing store for parallel first writes and refuses a file in its place", async () => {
    const root = await fresh()
    const cas = Path.join(root, "nested", "cas")
    const bytes = [Buffer.from("first"), Buffer.from("second")]
    await Promise.all(bytes.map((body) => writeBlob(cas, hash(body), body)))
    expect((await Fs.readdir(cas)).sort()).toEqual(bytes.map(hash).sort())
    for (const body of bytes) expect(await readBlob(cas, hash(body))).toEqual(body)

    const blocked = Path.join(root, "file")
    const body = Buffer.from("preserved")
    await Fs.writeFile(blocked, body)
    await expect(writeBlob(blocked, hash(body), body)).rejects.toThrow()
    expect(await Fs.readFile(blocked)).toEqual(body)
  })

  it("removes the unpublished file when the wait before sync fails", async () => {
    const cas = await fresh(), bytes = Buffer.from("interrupted")
    await expect(writeBlob(cas, hash(bytes), bytes, undefined, undefined, undefined, async () => {
      throw new Error("sync interrupted")
    })).rejects.toThrow("sync interrupted")
    expect(await Fs.readdir(cas)).toEqual([])
  })

  it("verifies content, rejects non-files and symlinks, and heals corrupt blobs atomically", async () => {
    const cas = await fresh(), bytes = Buffer.from("hello"), digest = hash(bytes)
    expect(await hasFile(cas, digest)).toBe(false)
    await writeBlob(cas, digest, bytes)
    expect(await hasFile(cas, digest)).toBe(true)
    expect(await readBlob(cas, digest)).toEqual(bytes)
    await expect(readBlob(cas, "invalid")).rejects.toThrow("invalid CAS digest")
    await expect(readBlob(cas, digest, 1)).rejects.toThrow("transfer bound")
    await expect(writeBlob(cas, "invalid", bytes)).rejects.toThrow("verification")
    await expect(writeBlob(cas, digest, Buffer.from("bad"))).rejects.toThrow("verification")
    await Fs.writeFile(Path.join(cas, digest), "bad")
    expect(await hasFile(cas, digest)).toBe(false)
    await expect(readBlob(cas, digest)).rejects.toThrow("verification")
    await writeBlob(cas, digest, bytes)
    expect(await readBlob(cas, digest)).toEqual(bytes)
    await Fs.unlink(Path.join(cas, digest))
    await Fs.mkdir(Path.join(cas, digest))
    await expect(readBlob(cas, digest)).rejects.toThrow("regular file")
    await Fs.rmdir(Path.join(cas, digest))
    await Fs.writeFile(Path.join(cas, "other"), bytes)
    await Fs.symlink("other", Path.join(cas, digest))
    expect(await hasFile(cas, digest)).toBe(false)
    await expect(readBlob(cas, digest)).rejects.toThrow("regular file")
  })
  it("accepts a competing verified writer when Windows refuses to replace an open blob", async () => {
    const cas = await fresh(), bytes = Buffer.from("hello"), digest = hash(bytes)
    const refused = Object.assign(new Error("destination in use"), { code: "EPERM" })
    const race: typeof Fs.rename = async () => {
      await writeBlob(cas, digest, bytes)
      throw refused
    }
    await writeBlob(cas, digest, bytes, new AbortController().signal, race)
    expect(await readBlob(cas, digest)).toEqual(bytes)
    expect(await Fs.readdir(cas)).toEqual([digest])

    // A matching destination never excuses unrelated I/O errors or cancellation.
    const io = Object.assign(new Error("I/O failure"), { code: "EIO" })
    await expect(writeBlob(cas, digest, bytes, undefined, async () => {
      throw io
    })).rejects.toBe(io)
    const controller = new AbortController()
    await expect(writeBlob(cas, digest, bytes, controller.signal, async () => {
      controller.abort(new Error("cancelled"))
      throw refused
    })).rejects.toThrow("cancelled")

    const destination = Path.join(cas, digest)
    const blocked = () =>
      writeBlob(cas, digest, bytes, undefined, async () => {
        throw refused
      })
    await Fs.writeFile(destination, "wrong")
    await expect(blocked()).rejects.toBe(refused)
    await Fs.writeFile(destination, "oversized")
    await expect(blocked()).rejects.toBe(refused)
    await Fs.unlink(destination)
    await expect(blocked()).rejects.toBe(refused)
    expect(await Fs.readdir(cas)).toEqual([])
    await Fs.writeFile(Path.join(cas, "other"), bytes)
    await Fs.symlink("other", destination)
    await expect(blocked()).rejects.toBe(refused)
    expect((await Fs.lstat(destination)).isSymbolicLink()).toBe(true)
  })
  it("removes aborted and failed publication temporaries", async () => {
    const cas = await fresh(), bytes = Buffer.from("hello"), digest = hash(bytes)
    await expect(writeBlob(cas, digest, bytes, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled")
    expect(await Fs.readdir(cas)).toEqual([])
    await Fs.mkdir(Path.join(cas, digest))
    await expect(writeBlob(cas, digest, bytes)).rejects.toThrow()
    expect(await Fs.readdir(cas)).toEqual([digest])
    const sparse = "0".repeat(64)
    await Fs.writeFile(Path.join(cas, sparse), "")
    await Fs.truncate(Path.join(cas, sparse), 4 * 1024 * 1024 * 1024 + 1)
    await expect(readBlob(cas, sparse)).rejects.toThrow("file bound")
  })
  it.each([
    null,
    {},
    { kind: "other" },
    { kind: "smithers-build/chunks-v1", size: chunkBytes, chunks: [] },
    { kind: "smithers-build/chunks-v1", size: chunkBytes + 1, chunks: [] },
    { kind: "smithers-build/chunks-v1", size: chunkBytes + 1, chunks: [null, null] },
    {
      kind: "smithers-build/chunks-v1",
      size: chunkBytes + 1,
      chunks: [{ digest: "bad", size: chunkBytes }, { digest: "0".repeat(64), size: 1 }]
    }
  ])("rejects invalid index %#", async (index) => {
    const cas = await fresh(), digest = await storeIndex(cas, index)
    await expect(readIndex(cas, digest)).rejects.toThrow()
  })
  it.each([
    { kind: "build" },
    { kind: "build", manifests: 1 },
    { kind: "build", manifests: [], files: false },
    { kind: "build", manifests: [null] },
    { kind: "build", manifests: [], files: [null] },
    { kind: "build", manifests: [], files: [{ digest: "bad" }] },
    { kind: "build", manifests: [], files: [{ digest: "0".repeat(64), index: "bad" }] }
  ])("rejects invalid output references %#", async (output) => {
    await expect(prepare(await fresh(), output)).rejects.toThrow()
  })
  it.each([null, false, "success", { kind: "other" }])("preserves ordinary result %#", async (output) => {
    const cas = await fresh()
    expect(await prepare(cas, output)).toEqual({ output, digests: [] })
    expect(
      await hydrate(cas, output, async () => {
        throw new Error("must not fetch")
      })
    ).toBe(true)
  })
  it("cleans a partial assembly after a verified chunk contradicts its index", async () => {
    const cas = await fresh()
    const bytes = Buffer.alloc(1), digest = hash(bytes)
    await writeBlob(cas, digest, bytes)
    const index = await storeIndex(cas, {
      kind: "smithers-build/chunks-v1",
      size: chunkBytes + 1,
      chunks: [{ digest, size: chunkBytes }, { digest, size: 1 }]
    })
    await expect(hydrate(cas, fileOutput("a".repeat(64), index), async () => false)).rejects.toThrow("chunk size")
    expect((await Fs.readdir(cas)).some((name) => name.includes(".tmp-"))).toBe(false)
  })
  it.each([1, 4])("cleans a complete assembly whose whole-file digest is wrong (%i permits)", async (permits) => {
    const cas = await fresh()
    const bytes = Buffer.alloc(chunkBytes), digest = hash(bytes), last = hash(Buffer.alloc(1))
    await writeBlob(cas, digest, bytes)
    await writeBlob(cas, last, Buffer.alloc(1))
    const index = await storeIndex(cas, {
      kind: "smithers-build/chunks-v1",
      size: chunkBytes + 1,
      chunks: [{ digest, size: chunkBytes }, { digest: last, size: 1 }]
    })
    await expect(hydrate(cas, fileOutput("a".repeat(64), index), async () => false, makeLimiter(permits))).rejects
      .toThrow("assembled CAS")
    expect((await Fs.readdir(cas)).some((name) => name.includes(".tmp-"))).toBe(false)
  })
  it("skips following references after a missing index or whole blob", async () => {
    const cas = await fresh()
    let fetched = 0
    const output = fileOutput("a".repeat(64), "b".repeat(64))
    output.files.push(output.files[0]!)
    expect(
      await hydrate(cas, output, async () => {
        fetched++
        return false
      })
    ).toBe(false)
    expect(fetched).toBe(1)
    expect(await hydrate(cas, fileOutput("a".repeat(64)), async () => false)).toBe(false)
  })
})

it("round trips deterministic indexes and tree references without whole-file buffers", async () => {
  const source = await fresh(), destination = await fresh()
  const handle = await Fs.open(Path.join(source, "large"), "w")
  const hashing = createHash("sha256")
  try {
    for (const bytes of [Buffer.alloc(chunkBytes, 17), Buffer.alloc(3, 19)]) {
      hashing.update(bytes)
      await handle.writeFile(bytes)
    }
  } finally {
    await handle.close()
  }
  const digest = hashing.digest("hex")
  await Fs.rename(Path.join(source, "large"), Path.join(source, digest))
  const smallBytes = Buffer.from("tiny"), smallDigest = hash(smallBytes)
  await writeBlob(source, smallDigest, smallBytes)
  const output = {
    kind: "target-outputs",
    result: null,
    manifests: [{
      outDir: "dist",
      entries: [
        { kind: "file", path: "large", digest },
        { kind: "file", path: "same-bytes", digest },
        { kind: "link", path: "alias", target: "large", digest: "" },
        { kind: "file", path: "small", digest: smallDigest }
      ]
    }],
    files: []
  }
  const prepared = await prepare(source, output)
  expect(prepared.digests.length).toBe(4)
  expect(await prepare(source, prepared.output)).toEqual(prepared)
  await writeBlob(destination, smallDigest, smallBytes)
  const fetched: Array<string> = []
  expect(
    await hydrate(destination, prepared.output, async (part) => {
      fetched.push(part)
      await writeBlob(destination, part, await readBlob(source, part))
      return true
    })
  ).toBe(true)
  expect(new Set(fetched)).toEqual(new Set(prepared.digests.filter((digest) => digest !== smallDigest)))
  expect(await hasFile(destination, digest)).toBe(true)
  expect(await hasFile(destination, smallDigest)).toBe(true)
  expect(
    await hydrate(destination, prepared.output, async () => {
      throw new Error("local files must suffice")
    })
  ).toBe(true)
})

it("removes partial whole files after a later missing chunk", async () => {
  const cas = await fresh(), bytes = Buffer.alloc(chunkBytes), digest = hash(bytes)
  await writeBlob(cas, digest, bytes)
  const index = await storeIndex(cas, {
    kind: "smithers-build/chunks-v1",
    size: chunkBytes + 1,
    chunks: [
      { digest, size: chunkBytes },
      { digest: "b".repeat(64), size: 1 }
    ]
  })
  expect(await hydrate(cas, fileOutput("a".repeat(64), index), async () => false)).toBe(false)
  expect((await Fs.readdir(cas)).some((name) => name.includes(".tmp-"))).toBe(false)
  expect(await hasFile(cas, "a".repeat(64))).toBe(false)
})

it("bounds indexes at the read boundary and accepts legacy manifests without files", async () => {
  const cas = await fresh()
  expect(await prepare(cas, { kind: "build", manifests: [] })).toEqual({
    output: { kind: "build", manifests: [], files: [] },
    digests: []
  })
  const bytes = Buffer.alloc(64 * 1024 + 1), digest = hash(bytes)
  await writeBlob(cas, digest, bytes)
  await expect(readIndex(cas, digest)).rejects.toThrow("transfer bound")
})

it("refuses a large local file filed under another digest", async () => {
  const cas = await fresh(), digest = "a".repeat(64)
  const handle = await Fs.open(Path.join(cas, digest), "w")
  try {
    await handle.truncate(chunkBytes + 1)
  } finally {
    await handle.close()
  }
  await expect(prepare(cas, fileOutput(digest))).rejects.toThrow("changed during chunking")
})

// Let the test's timeout bound the read loop through `signal`. On a busy
// 4-vCPU box, 512 attempts ran out before a read overlapped the writer.
it("fails closed while another real filesystem writer truncates and regrows artifacts", async ({ signal }) => {
  const { Worker } = await import("node:worker_threads")
  const { once } = await import("node:events")
  const cas = await fresh(), size = chunkBytes, digest = hash(Buffer.alloc(size))
  const path = Path.join(cas, digest)
  const handle = await Fs.open(path, "w")
  try {
    await handle.truncate(size)
  } finally {
    await handle.close()
  }
  const control = new SharedArrayBuffer(4), state = new Int32Array(control)
  const worker = new Worker(
    `
    const { workerData, parentPort } = require("node:worker_threads");
    const fs = require("node:fs");
    const state = new Int32Array(workerData.control);
    const fd = fs.openSync(workerData.path, "r+");
    parentPort.postMessage("ready");
    while (Atomics.load(state, 0) === 0) {
      fs.ftruncateSync(fd, 0);
      fs.ftruncateSync(fd, workerData.size);
    }
    fs.closeSync(fd);
  `,
    { eval: true, workerData: { path, size, control } }
  )
  await once(worker, "message")
  const failures = new Set<string>()
  let truncated = false
  try {
    while (!truncated && !signal.aborted) {
      try {
        expect(hash(await readBlob(cas, digest))).toBe(digest)
      } catch (cause) {
        expect(cause).toBeInstanceOf(Error)
        const message = (cause as Error).message
        expect(message).toMatch(/CAS artifact/)
        failures.add(message)
        truncated = message.includes("truncated")
      }
    }
  } finally {
    Atomics.store(state, 0, 1)
    await worker.terminate()
  }
  expect(failures.size).toBeGreaterThan(0)
  expect(truncated).toBe(true)
})

// The OS can batch fs.watch notifications until after prepare has finished.
// Pause at the actual first chunk publication and mutate the input then.
for (const change of ["truncated", "grown"] as const) {
  it(`refuses a file ${change} while its first chunk is published`, async () => {
    const cas = await fresh(), size = chunkBytes + 1, digest = hash(Buffer.alloc(size))
    const path = Path.join(cas, digest)
    const handle = await Fs.open(path, "w")
    try {
      await handle.truncate(size)
    } finally {
      await handle.close()
    }
    const publish: typeof writeBlob = async (directory, part, bytes) => {
      await writeBlob(directory, part, bytes)
      // Only the first chunk is full-sized. The final byte and index are smaller.
      if (bytes.byteLength !== chunkBytes) return
      if (change === "truncated") await Fs.truncate(path, 0)
      else await Fs.appendFile(path, Buffer.alloc(1))
    }
    const reason = change === "truncated" ? "truncated during chunking" : "changed during chunking"
    await expect(prepare(cas, fileOutput(digest), publish)).rejects.toThrow(reason)
    expect((await Fs.stat(path)).size).toBe(change === "truncated" ? 0 : size + 1)
  })
}

it.each([1, 4])("enforces the byte budget before fetching chunks (%i permits)", async (permits) => {
  const cas = await fresh()
  const indexes = new Map<string, Buffer>()
  const files = Array.from({ length: 5 }, (_, n) => {
    const digest = String(n + 1).repeat(64)
    const bytes = Buffer.from(JSON.stringify({
      kind: "smithers-build/chunks-v1",
      size: 4 * 1024 * 1024 * 1024,
      chunks: Array.from({ length: 256 }, () => ({ digest, size: chunkBytes }))
    }))
    const index = hash(bytes)
    indexes.set(index, bytes)
    return { digest, index, path: "file-" + n }
  })
  let chunks = 0
  await expect(hydrate(cas, { kind: "build", manifests: [], files }, async (digest) => {
    const bytes = indexes.get(digest)
    if (bytes === undefined) {
      chunks++
      return false
    }
    await writeBlob(cas, digest, bytes)
    return true
  }, makeLimiter(permits))).rejects.toThrow("total byte limit")
  expect(chunks).toBe(0)
  expect((await Fs.readdir(cas)).sort()).toEqual([...indexes.keys()].sort())
})

it("keeps a complete legacy local result with more than 1000 artifacts usable", async () => {
  const cas = await fresh()
  const files: Array<{ digest: string; path: string }> = []
  for (let n = 0; n < 1001; n++) {
    const bytes = Buffer.from(String(n)), digest = hash(bytes)
    await writeBlob(cas, digest, bytes)
    files.push({ digest, path: String(n) })
  }
  expect(
    await hydrate(cas, { kind: "build", manifests: [], files }, async () => {
      throw new Error("complete local results must not fetch")
    })
  ).toBe(true)
  await expect(prepare(cas, { kind: "build", manifests: [], files })).rejects.toThrow("artifact reference limit")
})

it("counts unique whole-file bytes and direct references independently", () => {
  const budget = makeOutputBudget()
  const fourGiB = 4 * 1024 * 1024 * 1024
  for (let n = 0; n < 4; n++) {
    budget.file(String(n), fourGiB)
    budget.file(String(n), fourGiB)
  }
  expect(() => budget.file("another file", 1)).toThrow("total byte limit")
  for (let n = 0; n < 1000; n++) {
    budget.reference(String(n))
    budget.reference(String(n))
  }
  expect(budget.digests()).toHaveLength(1000)
  expect(() => budget.reference("another artifact")).toThrow("artifact reference limit")
})

it("transports the Go module-cache archive envelope through the same verified CAS", async () => {
  const a = await fresh(), b = await fresh(), bytes = Buffer.from("archive bytes"), digest = hash(bytes)
  await writeBlob(a, digest, bytes)
  const output = { kind: "directory-archive", outDir: ".gomodcache", digest }
  const prepared = await prepare(a, output)
  expect(prepared).toEqual({ output, digests: [digest] })
  expect(
    await hydrate(b, output, async (part) => {
      await writeBlob(b, part, await readBlob(a, part))
      return true
    })
  ).toBe(true)
  expect(await readBlob(b, digest)).toEqual(bytes)
})

it("transports the files of a result stored with its evidence, and keeps the evidence unchanged", async () => {
  const a = await fresh(), b = await fresh(), bytes = Buffer.from("report"), digest = hash(bytes)
  await writeBlob(a, digest, bytes)
  const reads = [["lib/dist", "tree"]] as const
  const result = { ...fileOutput(digest), kind: "target-outputs", result: { exitCode: 0 } }
  const output = CacheEvidence.record(reads, result)
  const prepared = await prepare(a, output)
  expect(prepared).toEqual({ output, digests: [digest] })
  expect(await hydrate(b, prepared.output, async () => false)).toBe(false)
  expect(
    await hydrate(b, prepared.output, async (part) => {
      await writeBlob(b, part, await readBlob(a, part))
      return true
    })
  ).toBe(true)
  expect(await readBlob(b, digest)).toEqual(bytes)

  // Evidence never excuses a manifest that would be refused without it.
  await expect(prepare(a, CacheEvidence.record(reads, fileOutput("bad")))).rejects.toThrow("content identity")
  // A result without files, and a record that is not valid evidence, name no artifact.
  for (const plain of [CacheEvidence.record(reads, { exitCode: 0 }), { kind: "evidence", reads: 1, result }]) {
    expect(await prepare(a, plain)).toEqual({ output: plain, digests: [] })
  }
})

it("retries one concurrent replacement and refuses three changes between inspection and open", async () => {
  const cas = await fresh(), bytes = Buffer.from("data"), digest = hash(bytes), path = Path.join(cas, digest)
  await writeBlob(cas, digest, bytes)
  // Publish through the real CAS between inspection and open on each affected attempt.
  for (const replacements of [1, 3]) {
    let count = 0, attempts = 0
    const open: typeof Fs.open = async (name, flags, mode) => {
      attempts++
      if (name === path && count < replacements) {
        await writeBlob(cas, digest, bytes)
        count++
      }
      return Fs.open(name, flags, mode)
    }
    const read = readBlob(cas, digest, chunkBytes, open)
    if (replacements === 1) expect(await read).toEqual(bytes)
    else await expect(read).rejects.toThrow("changed while opening")
    expect(count).toBe(replacements)
    expect(attempts).toBe(replacements === 1 ? 2 : 3)
  }
})

it("admits at most its capacity, halves on busy, and grows back one at a time", async () => {
  const limit = makeLimiter(8)
  let active = 0, peak = 0
  const unit = () =>
    limit(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
    })
  await Promise.all(Array.from({ length: 40 }, unit))
  expect(peak).toBe(8)
  limit.busy()
  limit.busy()
  expect(limit.capacity()).toBe(2)
  peak = 0
  await Promise.all(Array.from({ length: 40 }, unit))
  expect(peak).toBe(2)
  limit.busy()
  limit.busy()
  expect(limit.capacity()).toBe(1)
  for (let n = 0; n < 7; n++) limit.admitted()
  expect(limit.capacity()).toBe(1)
  limit.admitted()
  expect(limit.capacity()).toBe(2)
  for (let n = 0; n < 16; n++) limit.admitted()
  expect(limit.capacity()).toBe(3)
  for (let n = 0; n < 1000; n++) limit.admitted()
  expect(limit.capacity()).toBe(8)
  const started = makeLimiter(8, 2)
  expect(started.capacity()).toBe(2)
  expect(() => makeLimiter(0)).toThrow("positive integer")
  expect(() => makeLimiter(2, 3)).toThrow("positive integer")
})

it("starts waiters in arrival order and releases a failed unit's permit", async () => {
  const limit = makeLimiter(1), order: Array<number> = []
  await Promise.all([
    limit(async () => {
      order.push(0)
      throw new Error("unit failed")
    }).catch(() => undefined),
    ...[1, 2, 3].map((n) => limit(async () => void order.push(n)))
  ])
  expect(order).toEqual([0, 1, 2, 3])
})

it("starts the lowest priority waiter first and keeps arrival order within a priority", async () => {
  const limit = makeLimiter(1), order: Array<string> = []
  let release!: () => void
  const held = limit(() => new Promise<void>((resolve) => release = resolve))
  const queued = [
    limit(async () => void order.push("late restore"), 2),
    limit(async () => void order.push("first restore a"), 1),
    limit(async () => void order.push("publication"), 0),
    limit(async () => void order.push("first restore b"), 1)
  ]
  release()
  await held
  await Promise.all(queued)
  expect(order).toEqual(["publication", "first restore a", "first restore b", "late restore"])
})

it("restores verified direct downloads into a new store with one limited operation per digest", async () => {
  const cas = await fresh()
  const data = [Buffer.alloc(0), Buffer.from("file")]
  const files = data.map((bytes, n) => ({ path: String(n), digest: hash(bytes) }))
  const output = { kind: "build", manifests: [], files: [...files, { ...files[0]!, path: "alias" }] }
  const bytes = new Map(data.map((value) => [hash(value), value]))
  const limit = makeLimiter(2)
  let operations = 0
  const restored = await hydrate(cas, output, async (digest, count) => {
    expect(count).toBe(2)
    const value = bytes.get(digest)!
    await writeBlob(cas, digest, value)
    return { verifiedBytes: value.byteLength }
  }, (run) => {
    operations++
    return limit(run)
  }, { emptyAtStart: true })
  expect(restored).toBe(true)
  expect(operations).toBe(2)
  for (const [digest, value] of bytes) expect(await readBlob(cas, digest)).toEqual(value)

  // A retry must verify the local files and only replace the damaged one.
  const damaged = files[1]!.digest
  await Fs.writeFile(Path.join(cas, damaged), "corrupt")
  const fetched: Array<string> = []
  expect(
    await hydrate(cas, output, async (digest, count) => {
      fetched.push(digest)
      expect(count).toBe(1)
      const value = bytes.get(digest)!
      await writeBlob(cas, digest, value)
      return { verifiedBytes: value.byteLength }
    }, limit)
  ).toBe(true)
  expect(fetched).toEqual([damaged])
  expect(await readBlob(cas, damaged)).toEqual(data[1])
})

it.each([Number.NaN, -1, chunkBytes + 1])("rejects an invalid verified download size %s", async (verifiedBytes) => {
  const cas = await fresh()
  const data = Buffer.from("published")
  await expect(
    hydrate(cas, fileOutput(hash(data)), async (digest) => {
      await writeBlob(cas, digest, data)
      return { verifiedBytes }
    })
  ).rejects.toThrow("invalid verified CAS artifact size")
})

it("uses the shared limit for file accounting after the downloads finish", async () => {
  const cas = await fresh()
  const files = Array.from({ length: 12 }, (_, n) => ({ path: String(n), digest: hash(Buffer.from(String(n))) }))
  const bytes = new Map(files.map((file) => [file.digest, Buffer.from(file.path)]))
  const limit = makeLimiter(3)
  let downloaded = 0, active = 0, peak = 0
  const restored = await hydrate(cas, { kind: "build", manifests: [], files }, async (digest) => {
    await writeBlob(cas, digest, bytes.get(digest)!)
    downloaded++
    return true
  }, (run) =>
    limit(async () => {
      if (downloaded < files.length) return run()
      active++
      peak = Math.max(peak, active)
      try {
        return await run()
      } finally {
        active--
      }
    }))
  expect(restored).toBe(true)
  expect(peak).toBe(3)
  expect(active).toBe(0)
  expect((await Fs.readdir(cas)).sort()).toEqual([...bytes.keys()].sort())
})

it("stops fetching after the first missing artifact of a concurrent restore", async () => {
  const cas = await fresh()
  const files = Array.from({ length: 32 }, (_, n) => ({ path: String(n), digest: hash(Buffer.from(String(n))) }))
  let fetched = 0
  expect(
    await hydrate(cas, { kind: "build", manifests: [], files }, async () => {
      fetched++
      await new Promise((resolve) => setTimeout(resolve, 5))
      return false
    }, makeLimiter(4))
  ).toBe(false)
  // Only the units already admitted when the first miss lands fetch.
  expect(fetched).toBeLessThanOrEqual(4)
})
