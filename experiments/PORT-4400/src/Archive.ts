/**
 * The archive: one immutable copy of the database per base, plus a log with
 * one record per commit since. A record holds, for each page the commit
 * changed, the XOR of its bytes before and after, so its size follows what the
 * commit wrote rather than the size of the database.
 *
 *   base-<seq>.db + base-<seq>.json    the whole store at commit <seq>
 *   log-<first seq>-<started ms>.tl    records, appended and fsynced
 *
 * Records chain by SHA-256 and every page change names the CRC of the page
 * before and after, so a lost, reordered or damaged record is refused.
 */
import { createHash } from "node:crypto"
import {
  closeSync,
  existsSync,
  fdatasyncSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync
} from "node:fs"
import { join } from "node:path"
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib"
import { readFully } from "./Wal.ts"

/** Where in the live WAL a commit ended, so a restarted follower can resume. */
export interface WalPosition {
  readonly salt: string
  readonly frame: number
  readonly sums: readonly [number, number]
}

export interface Commit {
  readonly seq: number
  /** When the follower saw the commit: at most one poll after it happened. */
  readonly at: number
  /** Commits before this one were lost one by one: nobody was following. */
  readonly gap: boolean
  /** This commit changed the schema, as a migration does. */
  readonly schema: boolean
  readonly pages: number
  readonly changedPages: number
  readonly bytes: number
  readonly wal: WalPosition
}

export interface Base {
  readonly seq: number
  readonly at: number
  readonly pageSize: number
  readonly pages: number
  readonly sha256: string
  readonly chain: string
  readonly wal: WalPosition
}

export interface PageChange {
  readonly page: number
  readonly before: Uint8Array
  readonly after: Uint8Array
}

interface Stored extends Commit {
  readonly file: string
  readonly offset: number
  readonly rawLength: number
  readonly deflated: boolean
  readonly pagesBefore: number
  readonly chain: string
}

export class ArchiveCorrupt extends Error {}

const headerSize = 112
const recordMagic = 0x314c5454
const padded = (seq: number) => String(seq).padStart(10, "0")
const sha = (...parts: ReadonlyArray<Uint8Array>) => {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(part)
  return hash.digest()
}

/** Byte ranges where two equal-length pages differ, joined across gaps under 8 bytes. */
const encodeChange = (change: PageChange, out: Array<Buffer>): void => {
  const { after, before } = change
  const ranges: Array<Buffer> = []
  let i = 0
  while (i < after.length) {
    if (after[i] === before[i]) {
      i++
      continue
    }
    const from = i
    let end = ++i
    while (i < after.length && i - end < 8) {
      if (after[i] !== before[i]) end = i + 1
      i++
    }
    const range = Buffer.allocUnsafe(4 + end - from)
    range.writeUInt16LE(from, 0)
    range.writeUInt16LE(end - from - 1, 2)
    for (let j = from; j < end; j++) range[4 + j - from] = after[j]! ^ before[j]!
    ranges.push(range)
    i = end
  }
  const head = Buffer.allocUnsafe(16)
  head.writeUInt32LE(change.page, 0)
  head.writeUInt32LE(crc32(before), 4)
  head.writeUInt32LE(crc32(after), 8)
  head.writeUInt32LE(ranges.length, 12)
  out.push(head, ...ranges)
}

export interface State {
  readonly seq: number
  readonly pages: number
  readonly pageSize: number
  readonly base: Base
  /** Every page that differs from the base file. */
  readonly changed: ReadonlyMap<number, Buffer>
  /** Any page as of `seq`; zeros past its end. Valid until {@link close}. */
  readonly read: (page: number) => Buffer
  readonly close: () => void
}

export class Archive {
  readonly directory: string
  readonly bases: Array<Base> = []
  readonly #records: Array<Stored> = []
  #chain = ""
  #log: number | undefined
  #logPath = ""
  #logSize = 0
  #replay = 0

  constructor(directory: string) {
    this.directory = directory
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.refresh()
  }

  basePath(base: Base): string {
    return join(this.directory, `base-${padded(base.seq)}.db`)
  }

  /** Reads the manifests and every complete record. A torn tail is ignored, never repaired. */
  refresh(): void {
    this.bases.length = 0
    this.#records.length = 0
    const names = readdirSync(this.directory).sort()
    for (const name of names) {
      if (/^base-\d+\.json$/.test(name)) {
        this.bases.push(JSON.parse(readFileSync(join(this.directory, name), "utf8")) as Base)
      }
    }
    if (this.bases.length === 0) return
    let seq = this.bases[0]!.seq
    this.#chain = this.bases[0]!.chain
    for (const name of names) {
      if (!name.startsWith("log-")) continue
      const path = join(this.directory, name)
      const fd = openSync(path, "r")
      try {
        const header = Buffer.allocUnsafe(headerSize)
        let offset = 0
        while (readFully(fd, header, offset) === headerSize && header.readUInt32LE(0) === recordMagic) {
          const payload = Buffer.allocUnsafe(header.readUInt32LE(12))
          if (readFully(fd, payload, offset + headerSize) !== payload.length) break
          const digest = sha(Buffer.from(this.#chain, "hex"), header.subarray(0, 80), payload)
          if (header.readUInt32LE(8) !== seq + 1 || !digest.equals(header.subarray(80))) break
          const flags = header.readUInt32LE(4)
          this.#chain = digest.toString("hex")
          this.#records.push({
            seq: ++seq,
            at: header.readDoubleLE(20),
            gap: (flags & 1) !== 0,
            schema: (flags & 2) !== 0,
            deflated: (flags & 4) !== 0,
            pagesBefore: header.readUInt32LE(28),
            pages: header.readUInt32LE(32),
            changedPages: header.readUInt32LE(36),
            bytes: headerSize + payload.length,
            rawLength: header.readUInt32LE(16),
            wal: {
              salt: header.toString("hex", 40, 48),
              frame: header.readUInt32LE(48),
              sums: [header.readUInt32LE(52), header.readUInt32LE(56)]
            },
            chain: this.#chain,
            file: path,
            offset
          })
          offset += headerSize + payload.length
        }
      } finally {
        closeSync(fd)
      }
    }
    this.#countReplay()
  }

  #countReplay(): void {
    const from = this.bases.at(-1)?.seq ?? 0
    this.#replay = this.#records.reduce((total, record) => record.seq > from ? total + record.bytes : total, 0)
  }

  get commits(): ReadonlyArray<Commit> {
    return this.#records
  }

  /** The newest archived commit, or the base when nothing followed it. */
  get head(): { readonly seq: number; readonly pages: number; readonly wal: WalPosition; readonly at: number } | undefined {
    return this.#records.at(-1) ?? this.bases.at(-1)
  }

  /** Log bytes a restore from the newest base has to replay. */
  get replayBytes(): number {
    return this.#replay
  }

  /** Copies the store as of the newest commit into a new base, from the archive alone. */
  *rebase(): Generator<void, void> {
    const record = this.#records.at(-1)
    if (record === undefined) return
    const state = this.materialize(record.seq)
    try {
      const { at, chain, pages, seq, wal } = record
      yield* this.writeBase({ seq, at, pages, pageSize: state.pageSize, wal }, state.read, chain)
    } finally {
      state.close()
    }
  }

  /**
   * Writes a base 1 MiB at a time, yielding between blocks so a follower keeps
   * archiving. Its manifest is written last and marks it complete.
   */
  *writeBase(
    info: Omit<Base, "sha256" | "chain">,
    read: (page: number) => Uint8Array,
    chain?: string
  ): Generator<void, void> {
    const path = join(this.directory, `base-${padded(info.seq)}.db`)
    const partial = `${path}.partial-${process.pid}`
    const fd = openSync(partial, "wx", 0o400)
    const hash = createHash("sha256")
    const block = Math.max(1, Math.floor((1 << 20) / info.pageSize))
    try {
      for (let first = 1; first <= info.pages; first += block) {
        const content = Buffer.concat(
          Array.from({ length: Math.min(block, info.pages - first + 1) }, (_, i) => read(first + i))
        )
        hash.update(content)
        for (let done = 0; done < content.length;) done += writeSync(fd, content, done)
        yield
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(partial, path)
    const sha256 = hash.digest("hex")
    const base: Base = { ...info, sha256, chain: chain ?? sha256 }
    const manifest = path.replace(/\.db$/, ".json")
    writeFileSync(`${manifest}.partial`, `${JSON.stringify(base)}\n`, { mode: 0o600, flush: true })
    renameSync(`${manifest}.partial`, manifest)
    this.#syncDirectory()
    this.bases.push(base)
    if (chain === undefined) this.#chain = sha256
    this.#countReplay()
  }

  /** Encodes one commit. Nothing is durable until {@link append} returns. */
  append(
    batch: ReadonlyArray<{
      readonly at: number
      readonly gap: boolean
      readonly schema: boolean
      readonly pagesBefore: number
      readonly pages: number
      readonly wal: WalPosition
      readonly changes: ReadonlyArray<PageChange>
    }>
  ): void {
    if (batch.length === 0) return
    if (this.#log === undefined) {
      this.#logPath = join(this.directory, `log-${padded(this.head!.seq + 1)}-${Date.now()}.tl`)
      this.#log = openSync(this.#logPath, "ax", 0o600)
      this.#logSize = 0
      this.#syncDirectory()
    }
    const out: Array<Buffer> = []
    const added: Array<Stored> = []
    let { seq } = this.head!
    let chain = this.#chain
    let offset = this.#logSize
    for (const commit of batch) {
      const parts: Array<Buffer> = []
      for (const change of commit.changes) encodeChange(change, parts)
      const raw = Buffer.concat(parts)
      const packed = deflateRawSync(raw, { level: 1 })
      const deflated = packed.length < raw.length
      const payload = deflated ? packed : raw
      const header = Buffer.alloc(headerSize)
      header.writeUInt32LE(recordMagic, 0)
      header.writeUInt32LE((commit.gap ? 1 : 0) | (commit.schema ? 2 : 0) | (deflated ? 4 : 0), 4)
      header.writeUInt32LE(++seq, 8)
      header.writeUInt32LE(payload.length, 12)
      header.writeUInt32LE(raw.length, 16)
      header.writeDoubleLE(commit.at, 20)
      header.writeUInt32LE(commit.pagesBefore, 28)
      header.writeUInt32LE(commit.pages, 32)
      header.writeUInt32LE(commit.changes.length, 36)
      header.write(commit.wal.salt, 40, "hex")
      header.writeUInt32LE(commit.wal.frame, 48)
      header.writeUInt32LE(commit.wal.sums[0], 52)
      header.writeUInt32LE(commit.wal.sums[1], 56)
      const digest = sha(Buffer.from(chain, "hex"), header.subarray(0, 80), payload)
      digest.copy(header, 80)
      chain = digest.toString("hex")
      out.push(header, payload)
      const { changes, ...rest } = commit
      const bytes = headerSize + payload.length
      added.push({
        ...rest,
        seq,
        changedPages: changes.length,
        bytes,
        rawLength: raw.length,
        deflated,
        chain,
        file: this.#logPath,
        offset
      })
      offset += bytes
      this.#replay += bytes
    }
    const block = Buffer.concat(out)
    for (let done = 0; done < block.length;) done += writeSync(this.#log, block, done)
    fdatasyncSync(this.#log)
    this.#records.push(...added)
    this.#chain = chain
    this.#logSize = offset
  }

  /** Rebuilds the store as of commit `seq`, checking every page it touches. */
  materialize(seq: number): State {
    const base = this.bases.findLast((candidate) => candidate.seq <= seq)
    const last = this.head?.seq ?? -1
    if (base === undefined || seq > last) {
      throw new RangeError(`commit ${seq} is not in this archive (${this.bases[0]?.seq ?? "empty"}..${last})`)
    }
    const { pageSize } = base
    const file = openSync(this.basePath(base), "r")
    const readBase = (page: number): Buffer => {
      const content = Buffer.alloc(pageSize)
      if (page <= base.pages && readFully(file, content, (page - 1) * pageSize) !== pageSize) {
        throw new ArchiveCorrupt(`base ${base.seq} is shorter than its manifest`)
      }
      return content
    }
    const changed = new Map<number, Buffer>()
    let pages = base.pages
    const logs = new Map<string, number>()
    try {
      for (const record of this.#records) {
        if (record.seq <= base.seq || record.seq > seq) continue
        let fd = logs.get(record.file)
        if (fd === undefined) logs.set(record.file, fd = openSync(record.file, "r"))
        const stored = Buffer.allocUnsafe(record.bytes - headerSize)
        readFully(fd, stored, record.offset + headerSize)
        const raw = record.deflated ? inflateRawSync(stored) : stored
        for (let at = 0; at < raw.length;) {
          const page = raw.readUInt32LE(at)
          let content = changed.get(page)
          if (content === undefined) changed.set(page, content = readBase(page))
          if (crc32(content) !== raw.readUInt32LE(at + 4)) throw damaged(record.seq, page, "before")
          const expected = raw.readUInt32LE(at + 8)
          let ranges = raw.readUInt32LE(at + 12)
          for (at += 16; ranges > 0; ranges--) {
            const from = raw.readUInt16LE(at)
            const length = raw.readUInt16LE(at + 2) + 1
            for (let i = 0; i < length; i++) content[from + i]! ^= raw[at + 4 + i]!
            at += 4 + length
          }
          if (crc32(content) !== expected) throw damaged(record.seq, page, "after")
        }
        pages = record.pages
      }
    } catch (error) {
      closeSync(file)
      throw error
    } finally {
      for (const fd of logs.values()) closeSync(fd)
    }
    for (const page of changed.keys()) if (page > pages) changed.delete(page)
    return {
      seq,
      pages,
      pageSize,
      base,
      changed,
      read: (page) => changed.get(page) ?? (page > pages ? Buffer.alloc(pageSize) : readBase(page)),
      close: () => closeSync(file)
    }
  }

  close(): void {
    if (this.#log !== undefined) closeSync(this.#log)
    this.#log = undefined
  }

  #syncDirectory(): void {
    if (process.platform === "win32" || !existsSync(this.directory)) return
    const fd = openSync(this.directory, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
}

const damaged = (seq: number, page: number, side: string) =>
  new ArchiveCorrupt(`commit ${seq}: page ${page} does not match its recorded checksum ${side} the change`)
