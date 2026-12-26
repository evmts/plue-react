/**
 * Records of reads kept in the cache's content store: written one path per
 * line, sorted, compressed, named by the digest of their bytes, and read back
 * a line at a time. The cache entry that is looked up names each record by
 * its digest, its number of paths and its size, so it stays small however
 * many paths a run read. Real files in a temporary directory throughout.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Zlib from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import * as Cache from "../src/Cache.ts"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import * as RecordStore from "../src/internal/RecordStore.ts"

const made: Array<string> = []
afterEach(async () => {
  for (const directory of made.splice(0)) await Fs.rm(directory, { recursive: true, force: true })
})

const store = async (): Promise<string> => {
  const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), "smthrs-record-store-"))
  made.push(directory)
  return Path.join(directory, "cache", "cas")
}

const full: ObservedReads.Record = {
  reads: [["src/b.ts", "f:00"], ["node_modules/a.js", "-", "f:01"], ["src/a.ts", "f:02"]],
  lists: [["src", "00", ["a.ts"], [["made-by-a-step", 0, "f"]]], [".", "01", []]],
  from: [["//:install", "i1"]],
  given: [["node_modules/z.js", "f:03", 0, "f:05"], ["node_modules/y.js", "f:04", 0]],
  left: true,
  // It made `dist` where the commit held nothing.
  made: ["dist"],
  kept: { archive: "a".repeat(64), outside: [["/home/u/bin/tool", "f:00:x"]], gone: ["stale.txt"] },
  variables: [["COMMIT", "-"]],
  // It left a server running for the steps after it, and a program //:db left running answered it.
  running: true,
  served: [["//:db", "7"]],
  id: "1"
}
const plain: ObservedReads.Record = { reads: [["b", "-"], ["a", "f:00"]], lists: [], id: "2" }

/** The record as it comes back: each kind of path sorted. */
const sorted: ObservedReads.Record = {
  ...full,
  reads: [["node_modules/a.js", "-", "f:01"], ["src/a.ts", "f:02"], ["src/b.ts", "f:00"]],
  lists: [[".", "01", []], ["src", "00", ["a.ts"], [["made-by-a-step", 0, "f"]]]],
  given: [["node_modules/y.js", "f:04", 0], ["node_modules/z.js", "f:03", 0, "f:05"]]
}

const lines = (file: string): ReadonlyArray<string> =>
  Zlib.gunzipSync(NodeFs.readFileSync(file)).toString("utf8").trimEnd().split("\n")

describe("the records of reads in the content store", () => {
  it("names each record in the cache entry by digest, paths and size, and reads it back", async () => {
    const cas = await store()
    const entry = await RecordStore.save(cas, ObservedReads.store(full, [plain])!)
    expect(entry.kind).toBe("observed")
    expect(entry.format).toBe(ObservedReads.format)
    expect(await RecordStore.load(cas, { ...entry, format: "smthrs-observed-reads/6" })).toEqual([])
    expect(entry.records.map((reference) => reference.paths)).toEqual([7, 2])
    for (const reference of entry.records) {
      expect(reference.digest).toMatch(/^[0-9a-f]{64}$/)
      expect((await Fs.stat(Path.join(cas, reference.digest))).size).toBe(reference.bytes)
    }
    expect(await RecordStore.load(cas, entry)).toEqual([sorted, { ...plain, reads: [["a", "f:00"], ["b", "-"]] }])
    // The same record is the same bytes: written again, it is the one already there.
    expect(await RecordStore.save(cas, ObservedReads.store(full, [])!)).toEqual({
      ...entry,
      records: [entry.records[0]]
    })
  })

  it("writes a record one path per line, sorted, after one line of what it says of the run", async () => {
    const cas = await store()
    const { records: [reference] } = await RecordStore.save(cas, ObservedReads.store(full, [])!)
    const written = lines(Path.join(cas, reference!.digest))
    expect(JSON.parse(written[0]!)).toEqual({
      format: ObservedReads.format,
      id: "1",
      reads: 3,
      lists: 2,
      given: 2,
      from: full.from,
      left: true,
      made: ["dist"],
      kept: full.kept,
      variables: full.variables,
      running: true,
      served: full.served
    })
    expect(written.slice(1).map((line) => JSON.parse(line))).toEqual([
      ...sorted.reads,
      ...sorted.lists,
      ...sorted.given!
    ])
  })

  // eliza's `turbo run build` read 168,803 paths: its record would be about 25 MiB in one JSON value, over what one
  // cache entry holds (16 MiB, 500,000 members). Here the entry is a few hundred bytes.
  it("keeps the entry of a record of 168,803 paths far under what one cache entry holds", async () => {
    const cas = await store()
    const large: ObservedReads.Record = {
      reads: Array.from({ length: 168_803 }, (_, index) => [
        `node_modules/.bun/package-${index % 4000}/node_modules/package-${index % 4000}/dist/file-${index}.js`,
        `f:${index.toString(16).padStart(64, "0")}`
      ]),
      lists: [],
      id: "large"
    }
    const entry = await RecordStore.save(cas, ObservedReads.store(large, [])!)
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(1024)
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(Cache.entryLimit)
    expect(entry.records[0]!.bytes).toBeLessThan(Cache.entryLimit)
    const [back] = await RecordStore.load(cas, entry)
    expect(back?.reads.length).toBe(168_803)
    expect(back?.id).toBe("large")
  })

  it("leaves out a record whose bytes, size, lines or count are not what the entry names", async () => {
    const cas = await store()
    const entry = await RecordStore.save(cas, ObservedReads.store(full, [])!)
    const [reference] = entry.records
    const file = Path.join(cas, reference!.digest)
    const original = await Fs.readFile(file)
    /** The entry, with the record's bytes replaced. */
    const withBytes = async (bytes: Buffer): Promise<ReadonlyArray<ObservedReads.Record>> => {
      await Fs.writeFile(file, bytes)
      return RecordStore.load(cas, entry)
    }
    const gzipped = (text: string): Buffer => Zlib.gzipSync(Buffer.from(text))
    const head = lines(file)[0]!
    const body = lines(file).slice(1).join("\n")
    // One byte changed: the digest is not the entry's.
    const changed = Buffer.from(original)
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1
    expect(await withBytes(changed)).toEqual([])
    // Bytes that are not gzip, lines that are not JSON, a line more than the head counts, another format, no id.
    for (
      const bytes of [
        Buffer.from("plain text, not gzip".padEnd(original.length, ".")),
        gzipped(`${head}\nnot json\n`),
        gzipped(`${head}\n${body}\n["extra", "-"]\n`),
        gzipped(`${head.replace(ObservedReads.format, "smthrs-observed-reads/2")}\n${body}\n`),
        gzipped(`${head.replace(/"id":"1",/, "")}\n${body}\n`),
        gzipped(`${head.replace(/"reads":3/, "\"reads\":4")}\n${body}\n`),
        gzipped(`${head}\n${body.replace("\"f:02\"", "2")}\n`),
        gzipped("")
      ]
    ) {
      // Each is checked by its own digest and size, so only the lines can be wrong.
      const named = {
        digest: createHash("sha256").update(bytes).digest("hex"),
        paths: reference!.paths,
        bytes: bytes.length
      }
      await Fs.writeFile(Path.join(cas, named.digest), bytes)
      expect(await RecordStore.load(cas, { ...entry, records: [named] })).toEqual([])
    }
    await Fs.writeFile(file, original)
    // Another size, another count of paths, or no file at all.
    expect(await RecordStore.load(cas, { ...entry, records: [{ ...reference!, bytes: reference!.bytes + 1 }] }))
      .toEqual([])
    expect(await RecordStore.load(cas, { ...entry, records: [{ ...reference!, paths: 6 }] })).toEqual([])
    await Fs.rm(file)
    expect(await RecordStore.load(cas, entry)).toEqual([])
  })

  it("reads none of a record that cannot be opened or read, and ends without an error of its own", async () => {
    const cas = await store()
    const reference = await RecordStore.write(cas, full)
    const file = Path.join(cas, reference.digest)
    const bytes = NodeFs.readFileSync(file)
    // Taken away, a directory in its place, and a file the build may not read.
    await Fs.rm(file)
    expect(await RecordStore.read(cas, reference)).toBeUndefined()
    await Fs.mkdir(file)
    expect(await RecordStore.read(cas, reference)).toBeUndefined()
    await Fs.rmdir(file)
    await Fs.writeFile(file, bytes, { mode: 0o000 })
    if (process.getuid?.() !== 0) expect(await RecordStore.read(cas, reference)).toBeUndefined()
    await Fs.chmod(file, 0o644)
    expect(await RecordStore.read(cas, reference)).toEqual(sorted)
    // Bytes of the right size that are no gzip stream fail in the middle of the read, not at its start.
    const broken = Buffer.concat([bytes.subarray(0, 20), Buffer.alloc(bytes.length - 20, 0xff)])
    await Fs.writeFile(file, broken)
    expect(await RecordStore.read(cas, reference)).toBeUndefined()
    expect(await RecordStore.loadAll(cas, { kind: "observed", format: ObservedReads.format, records: [reference] }))
      .toEqual({ records: [], unread: ["changed"] })
  })

  it.skipIf(process.platform === "win32")(
    "opens only regular CAS objects, even when a FIFO has no writer",
    async () => {
      const cas = await store()
      const reference = await RecordStore.write(cas, full)
      const file = Path.join(cas, reference.digest)
      await Fs.rename(file, file + ".saved")
      await Fs.symlink(file + ".saved", file)
      expect(await RecordStore.read(cas, reference)).toBeUndefined()

      await Fs.unlink(file)
      execFileSync("mkfifo", [file])
      // Release a blocking reader on regression so the test can fail and the worker can still exit.
      let rescued = false
      const unblock = setTimeout(() => {
        rescued = true
        const fd = NodeFs.openSync(file, NodeFs.constants.O_RDWR | NodeFs.constants.O_NONBLOCK)
        NodeFs.closeSync(fd)
      }, 2000)
      try {
        expect(await RecordStore.read(cas, reference)).toBeUndefined()
        expect(rescued).toBe(false)
      } finally {
        clearTimeout(unblock)
      }
    }
  )

  it("gives up on a record that unpacks to more than a record holds, before it holds it", async () => {
    const cas = await store()
    /** A stored file of these lines, named by its digest, as an entry would name it. */
    const stored = async (text: string, paths: number): Promise<RecordStore.Reference> => {
      const bytes = Zlib.gzipSync(text)
      const digest = createHash("sha256").update(bytes).digest("hex")
      await Fs.mkdir(cas, { recursive: true })
      await Fs.writeFile(Path.join(cas, digest), bytes)
      return { digest, paths, bytes: bytes.length }
    }
    const head = (counts: object): string => JSON.stringify({ format: ObservedReads.format, id: "1", ...counts })
    const row = (name: string): string => JSON.stringify([name, "f:00"])
    const good = await stored(`${head({ reads: 2, lists: 0 })}\n${row("a")}\n${row("b")}\n`, 2)
    expect(await RecordStore.read(cas, good)).toEqual({ reads: [["a", "f:00"], ["b", "f:00"]], lists: [], id: "1" })
    // The same record under limits it is over: its whole size, and the length of one line.
    expect(await RecordStore.read(cas, good, { bytes: 40, line: 1024 })).toBeUndefined()
    expect(await RecordStore.read(cas, good, { bytes: 4096, line: 8 })).toBeUndefined()
    expect(await RecordStore.read(cas, good, { bytes: 4096, line: 1024 })).toBeDefined()
    expect(await RecordStore.read(cas, good, { bytes: RecordStore.readLimits.bytes, line: 8 })).toBeUndefined()
    // A small compressed file can still need streaming. Restart at byte zero and keep the line limit.
    const largeName = "€".repeat(60_000)
    const large = await stored(`${head({ reads: 1, lists: 0 })}\n${row(largeName)}\n`, 1)
    expect(large.bytes).toBeLessThan(16_384)
    const size = Buffer.byteLength(row(largeName))
    expect((await RecordStore.read(cas, large, { bytes: size + 1024, line: size }))?.reads)
      .toEqual([[largeName, "f:00"]])
    expect(await RecordStore.read(cas, large, { bytes: size + 1024, line: size - 1 })).toBeUndefined()
    // Split UTF-8 code points across gunzip chunks and count their bytes, including an unterminated last row.
    const name = "€".repeat(20_000)
    const longRow = row(name)
    const lineBytes = Buffer.byteLength(longRow)
    for (const ending of ["", "\n"]) {
      const utf8 = await stored(`${head({ reads: 1, lists: 0 })}\n${longRow}${ending}`, 1)
      expect((await RecordStore.read(cas, utf8, { bytes: lineBytes + 1024, line: lineBytes }))?.reads)
        .toEqual([[name, "f:00"]])
      expect(await RecordStore.read(cas, utf8, { bytes: lineBytes + 1024, line: lineBytes - 1 })).toBeUndefined()
    }
    for (const ending of ["", "\n"]) {
      const extra = await stored(`${head({ reads: 0, lists: 0 })}\n${longRow}${ending}`, 0)
      expect(await RecordStore.read(cas, extra)).toBeUndefined()
    }
    const incomplete = await stored(`${head({ reads: 2, lists: 0 })}\n${row("a")}\n`, 2)
    expect(await RecordStore.read(cas, incomplete)).toBeUndefined()
    // A few kilobytes that unpack to megabytes of one line, with its digest right.
    const bomb = await stored(`${head({ reads: 1, lists: 0 })}\n["${"a".repeat(8 * 1024 * 1024)}`, 1)
    expect(bomb.bytes).toBeLessThan(64 * 1024)
    expect(await RecordStore.read(cas, bomb, { bytes: 1024 * 1024, line: 1024 * 1024 })).toBeUndefined()
    expect(await RecordStore.read(cas, bomb, { bytes: 64 * 1024 * 1024, line: 1024 })).toBeUndefined()
    // A head that is no head, or that counts other rows than the entry names, is refused at its line.
    for (
      const first of [
        "null",
        "[]",
        "7",
        "\"head\"",
        head({ reads: 1 }),
        head({ reads: -1, lists: 3 }),
        head({ reads: 1.5, lists: 0.5 }),
        head({ reads: "2", lists: 0 }),
        head({ reads: 1, lists: 0, links: 1, given: 1 }),
        head({ reads: 400_001, lists: 0 }),
        JSON.stringify({ format: "smthrs-observed-reads/0", id: "1", reads: 2, lists: 0 }),
        JSON.stringify({ format: ObservedReads.format, id: 1, reads: 2, lists: 0 })
      ]
    ) {
      const reference = await stored(`${first}\n${row("a")}\n${row("b")}\n`, 2)
      expect([first, await RecordStore.read(cas, reference)]).toEqual([first, undefined])
    }
    // More rows than the head counts, and a last line with no end.
    expect(await RecordStore.read(cas, await stored(`${head({ reads: 1, lists: 0 })}\n${row("a")}\n${row("b")}\n`, 1)))
      .toBeUndefined()
    expect(await RecordStore.read(cas, await stored(`${head({ reads: 2, lists: 0 })}\n${row("a")}\n${row("b")}`, 2)))
      .toEqual({ reads: [["a", "f:00"], ["b", "f:00"]], lists: [], id: "1" })
    // A record whose `served` is of another type is none, where reading it on would throw.
    const served = await stored(`${head({ reads: 1, lists: 0, served: 0 })}\n${row("a")}\n`, 1)
    expect(await RecordStore.read(cas, served)).toBeUndefined()
  })

  it("roundtrips optional record stats without altering pathsOf and rejects corrupted stat counts", async () => {
    const cas = await store()
    const withStats: ObservedReads.Record = {
      reads: [["b.txt", "f:00"], ["a.txt", "f:01"]],
      lists: [],
      stats: [["b.txt", 0o644, 2], ["a.txt", 0o755, 1]],
      id: "with-stats"
    }
    const entry = await RecordStore.save(cas, ObservedReads.store(withStats, [])!)
    expect(entry.records[0]!.paths).toBe(2)
    expect(await RecordStore.load(cas, entry)).toEqual([
      {
        reads: [["a.txt", "f:01"], ["b.txt", "f:00"]],
        lists: [],
        stats: [["a.txt", 0o755, 1], ["b.txt", 0o644, 2]],
        id: "with-stats"
      }
    ])

    const [ref] = entry.records
    const file = Path.join(cas, ref!.digest)
    const head = lines(file)[0]!
    const body = lines(file).slice(1).join("\n")
    const badCount = Zlib.gzipSync(`${head.replace(/"stats":2/, "\"stats\":3")}\n${body}\n`)
    const badRef = {
      digest: createHash("sha256").update(badCount).digest("hex"),
      paths: ref!.paths,
      bytes: badCount.length
    }
    await Fs.writeFile(Path.join(cas, badRef.digest), badCount)
    expect(await RecordStore.read(cas, badRef)).toBeUndefined()
  })

  it("names no record from an entry of another shape, or of the form before this one", async () => {
    const cas = await store()
    const reference = { digest: "a".repeat(64), paths: 1, bytes: 10 }
    const entry = { kind: "observed", format: ObservedReads.format, records: [reference] }
    expect(RecordStore.references(entry)).toEqual([reference])
    for (
      const other of [
        undefined,
        null,
        "text",
        { ...entry, kind: "shell-test" },
        { ...entry, format: "smthrs-observed-reads/2", records: [plain] },
        { ...entry, records: "none" },
        { ...entry, records: [null] },
        { ...entry, records: [{ ...reference, digest: "../x" }] },
        { ...entry, records: [{ ...reference, digest: 1 }] },
        { ...entry, records: [{ ...reference, paths: -1 }] },
        { ...entry, records: [{ ...reference, paths: 0.5 }] },
        { ...entry, records: [{ ...reference, paths: ObservedReads.maximumPaths + 1 }] },
        { ...entry, records: [{ ...reference, bytes: 0 }] },
        { ...entry, records: [{ ...reference, bytes: "10" }] }
      ]
    ) {
      expect(RecordStore.references(other)).toEqual([])
      expect(await RecordStore.load(cas, other)).toEqual([])
    }
  })

  it("bounds history before reading and loads each digest once, including missing digests", async () => {
    const cas = await store()
    const entry = await RecordStore.save(cas, ObservedReads.store(full, [plain])!)
    const [first, second] = entry.records
    const missing = { ...first!, digest: "0".repeat(64) }
    expect(await RecordStore.loadAll(cas, { ...entry, records: [first, missing, first, missing] }))
      .toEqual({ records: [sorted], unread: ["missing"] })
    const longHistory = { ...entry, records: Array(ObservedReads.maximumRecords + 1).fill(second) }
    expect(RecordStore.references(longHistory)).toEqual([])
    expect(await RecordStore.loadAll(cas, longHistory)).toEqual({ records: [], unread: [] })
  })

  it("says which records an entry names that could not be read, and why", async () => {
    const cas = await store()
    const entry = await RecordStore.save(cas, ObservedReads.store(full, [plain])!)
    expect(await RecordStore.loadAll(cas, entry)).toEqual({
      records: [sorted, { ...plain, reads: [["a", "f:00"], ["b", "-"]] }],
      unread: []
    })
    expect(RecordStore.unreadReason([])).toBeUndefined()
    // A cache carried without its content store: the entry is there and its records are not.
    const [first, second] = entry.records
    await Fs.rm(Path.join(cas, first!.digest))
    expect((await RecordStore.loadAll(cas, entry)).unread).toEqual(["missing"])
    expect(RecordStore.unreadReason(["missing"])).toBe(
      "its record of what it read is not in the cache's content store, the cas directory beside the cache's entries"
    )
    // Bytes that are not the ones stored.
    await Fs.writeFile(Path.join(cas, second!.digest), "other bytes")
    expect((await RecordStore.loadAll(cas, entry)).unread).toEqual(["missing", "changed"])
    expect(RecordStore.unreadReason(["changed"])).toBe(
      "its record of what it read is not as it was stored in the cache's content store"
    )
  })

  describe("storing a record it read again", () => {
    /** The record's lines compressed at another level, as another build or zlib might have written them. */
    const otherwiseCompressed = async (
      cas: string,
      record: ObservedReads.Record
    ): Promise<{ readonly reference: RecordStore.Reference; readonly bytes: Buffer }> => {
      const scratch = await store()
      const ours = await RecordStore.write(scratch, record)
      const bytes = Zlib.gzipSync(Zlib.gunzipSync(NodeFs.readFileSync(Path.join(scratch, ours.digest))), { level: 1 })
      const digest = createHash("sha256").update(bytes).digest("hex")
      expect(digest).not.toBe(ours.digest)
      await Fs.mkdir(cas, { recursive: true })
      await Fs.writeFile(Path.join(cas, digest), bytes)
      return { reference: { digest, paths: ours.paths, bytes: bytes.length }, bytes }
    }
    /** The one record an entry names, read as a build reads the records it is about to store again. */
    const readFrom = async (cas: string, reference: RecordStore.Reference): Promise<ObservedReads.Record> => {
      const { records, unread } = await RecordStore.loadAll(cas, {
        kind: "observed",
        format: ObservedReads.format,
        records: [reference]
      })
      expect(unread).toEqual([])
      return records[0]!
    }

    it("names the bytes it read, and writes nothing, for a record read from this content store", async () => {
      const cas = await store()
      const { reference, bytes } = await otherwiseCompressed(cas, full)
      const earlier = await readFrom(cas, reference)
      const before = await Fs.readdir(cas)
      const { ino } = await Fs.stat(Path.join(cas, reference.digest))
      const entry = await RecordStore.save(cas, ObservedReads.store(plain, [earlier])!)
      // The new record is written; the one read is named as it was, its file untouched.
      expect(entry.records[1]).toEqual(reference)
      expect((await Fs.readdir(cas)).sort()).toEqual([...before, entry.records[0]!.digest].sort())
      expect((await Fs.stat(Path.join(cas, reference.digest))).ino).toBe(ino)
      expect(await Fs.readFile(Path.join(cas, reference.digest))).toEqual(bytes)
      // Read back, it is the same record.
      const fresh = { ...plain, reads: [["a", "f:00"], ["b", "-"]] as const }
      expect(await RecordStore.load(cas, entry)).toEqual([fresh, sorted])
    })

    it("writes the record again when the original disappears or its content changes", async () => {
      const cas = await store()
      for (
        const replace of [
          (file: string) => Fs.rm(file),
          (file: string) => Fs.writeFile(file, "short"),
          async (file: string) => Fs.writeFile(file, Buffer.alloc((await Fs.stat(file)).size))
        ]
      ) {
        const { reference } = await otherwiseCompressed(cas, full)
        const earlier = await readFrom(cas, reference)
        await replace(Path.join(cas, reference.digest))
        const written = await RecordStore.write(cas, earlier)
        // Written as this build writes it: under the digest of its own bytes, and readable.
        expect(written.digest).not.toBe(reference.digest)
        expect(await RecordStore.read(cas, written)).toEqual(sorted)
        await Fs.rm(Path.join(cas, written.digest))
      }
      // A directory where its file was is no file of its size.
      const { reference } = await otherwiseCompressed(cas, plain)
      const earlier = await readFrom(cas, reference)
      await Fs.rm(Path.join(cas, reference.digest))
      await Fs.mkdir(Path.join(cas, reference.digest))
      expect((await RecordStore.write(cas, earlier)).digest).not.toBe(reference.digest)
    })

    it("writes into another content store, and writes a record it did not read, whatever it holds", async () => {
      const cas = await store()
      const { reference } = await otherwiseCompressed(cas, full)
      const earlier = await readFrom(cas, reference)
      const other = await store()
      const there = await RecordStore.write(other, earlier)
      expect(there.digest).not.toBe(reference.digest)
      expect(await RecordStore.read(other, there)).toEqual(sorted)
      // An equal record that was not read here is encoded, not looked up.
      const copy = await RecordStore.write(cas, { ...earlier })
      expect(copy.digest).not.toBe(reference.digest)
      // The same content store named another way is the same content store.
      const same = await RecordStore.write(Path.join(cas, "..", "cas"), earlier)
      expect(same).toEqual(reference)
    })
  })

  it("is the cache directory's content store", () => {
    expect(RecordStore.contentStore("/w", ".smithers/cache")).toBe(Path.join("/w", ".smithers", "cache", "cas"))
  })

  it("round-trips a record that holds directory link counts", async () => {
    const cas = await Fs.mkdtemp(Path.join(Os.tmpdir(), "record-store-links-"))
    try {
      const base = {
        reads: [["nl", "d"]] as const,
        lists: [] as const,
        links: [["nl", 3, ["own-dir"]]] as const
      }
      const record: ObservedReads.Record = { ...base, id: ObservedReads.idOf(base) }
      const reference = await RecordStore.write(cas, record)
      expect(reference.paths).toBe(2)
      expect(await RecordStore.read(cas, reference)).toEqual(record)
    } finally {
      await Fs.rm(cas, { recursive: true, force: true })
    }
  })
})
