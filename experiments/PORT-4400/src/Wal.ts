/**
 * The two SQLite files a follower reads beside the database: the write-ahead
 * log and its index. Written from SQLite's published file format
 * (https://sqlite.org/fileformat2.html and https://sqlite.org/walformat.html).
 */
import { readSync } from "node:fs"

export const walHeaderSize = 32
export const frameHeaderSize = 24
/** Little-endian checksum words, which every x64 and arm64 host writes. */
const magic = 0x377f0682
const formatVersion = 3_007_000

export type Sums = readonly [number, number]

/** SQLite's running checksum over 32-bit words, continuing from `[a, b]`. */
export const checksum = (words: Uint32Array, from: number, to: number, [a, b]: Sums): Sums => {
  let s0 = a
  let s1 = b
  for (let i = from; i < to; i += 2) {
    s0 = (s0 + words[i]! + s1) >>> 0
    s1 = (s1 + words[i + 1]! + s0) >>> 0
  }
  return [s0, s1]
}

/** A buffer whose bytes can also be read as aligned 32-bit words. */
export const wordBuffer = (size: number): { readonly bytes: Buffer; readonly words: Uint32Array } => {
  const memory = new ArrayBuffer(size)
  return { bytes: Buffer.from(memory), words: new Uint32Array(memory) }
}

export const readFully = (fd: number, target: Buffer, position: number): number => {
  let done = 0
  while (done < target.length) {
    const read = readSync(fd, target, done, target.length - done, position + done)
    if (read === 0) break
    done += read
  }
  return done
}

/** What the wal-index says is committed right now. */
export interface IndexHeader {
  /** Both salts as hex: the identity of one WAL generation. */
  readonly salt: string
  readonly pageSize: number
  /** The last committed frame of this generation, or 0. */
  readonly frames: number
  /** The database size in pages after that frame. */
  readonly pages: number
  /** The WAL's running checksum at that frame. */
  readonly sums: Sums
  /** Frames already copied into the database file. */
  readonly backfilled: number
}

const index = wordBuffer(136)

/**
 * Reads the committed end of the WAL. The header is stored twice and carries
 * its own checksum; `undefined` means a writer was mid-update, so read again.
 *
 * The end must come from here, not from a commit marker found in the WAL: a
 * COMMIT whose fsync failed leaves a marker behind that never committed.
 */
export const readIndexHeader = (shm: number): IndexHeader | undefined => {
  const { bytes, words } = index
  if (readFully(shm, bytes, 0) < 136 || bytes[12] === 0) return undefined
  if (!bytes.subarray(0, 48).equals(bytes.subarray(48, 96))) return undefined
  const [a, b] = checksum(words, 0, 10, [0, 0])
  if (a !== words[10] || b !== words[11]) return undefined
  if (bytes[13] !== 0) throw new Error("big-endian WAL checksums are not supported")
  const size = bytes.readUInt16LE(14)
  return {
    salt: bytes.toString("hex", 32, 40),
    pageSize: size === 1 ? 65_536 : size,
    frames: words[4]!,
    pages: words[5]!,
    sums: [words[6]!, words[7]!],
    backfilled: words[24]!
  }
}

export interface Frame {
  readonly page: number
  /** Database size in pages when this frame ends a commit, else 0. */
  readonly commitPages: number
}

/**
 * Reads frames `from + 1 ..= to` and calls `each` in order, proving every
 * frame belongs to this generation and continues its checksum chain. Returns
 * the chain's value at `to`.
 */
export const scanFrames = (
  wal: number,
  header: { readonly salt: string; readonly pageSize: number },
  from: number,
  to: number,
  start: Sums,
  each: (frame: Frame, number: number, content: Buffer) => void
): Sums => {
  const size = frameHeaderSize + header.pageSize
  const chunk = Math.max(1, Math.min(to - from, Math.floor((4 << 20) / size)))
  const { bytes, words } = wordBuffer(chunk * size)
  let sums = start
  for (let first = from; first < to; first += chunk) {
    const count = Math.min(chunk, to - first)
    const wanted = bytes.subarray(0, count * size)
    if (readFully(wal, wanted, walHeaderSize + first * size) !== wanted.length) throw new WalMoved("short WAL")
    for (let i = 0; i < count; i++) {
      const at = i * size
      if (bytes.toString("hex", at + 8, at + 16) !== header.salt) throw new WalMoved(`frame ${first + i + 1} salt`)
      sums = checksum(words, at / 4, at / 4 + 2, sums)
      sums = checksum(words, (at + frameHeaderSize) / 4, (at + size) / 4, sums)
      if (bytes.readUInt32BE(at + 16) !== sums[0] || bytes.readUInt32BE(at + 20) !== sums[1]) {
        throw new WalMoved(`frame ${first + i + 1} checksum`)
      }
      each(
        { page: bytes.readUInt32BE(at), commitPages: bytes.readUInt32BE(at + 4) },
        first + i + 1,
        bytes.subarray(at + frameHeaderSize, at + size)
      )
    }
  }
  return sums
}

/** The WAL no longer holds what the follower's lease promised it would. */
export class WalMoved extends Error {}

/** The chain's value before frame 1, which is the WAL header's own checksum. */
export const readWalStart = (wal: number, salt: string): Sums => {
  const { bytes, words } = wordBuffer(walHeaderSize)
  if (readFully(wal, bytes, 0) !== walHeaderSize) throw new WalMoved("short WAL header")
  if (bytes.readUInt32BE(0) !== magic) throw new Error("unsupported WAL byte order")
  const sums = checksum(words, 0, 6, [0, 0])
  if (bytes.toString("hex", 16, 24) !== salt || bytes.readUInt32BE(24) !== sums[0]) throw new WalMoved("WAL header")
  return sums
}

/**
 * Encodes pages as a complete one-commit WAL. Placed beside a database file,
 * SQLite reads the two together as one store, so a past state opens without
 * copying the pages that did not change.
 */
export const encodeWal = (
  pageSize: number,
  databasePages: number,
  pages: ReadonlyArray<readonly [page: number, content: Uint8Array]>,
  salt: Uint8Array
): Buffer => {
  const size = frameHeaderSize + pageSize
  const { bytes, words } = wordBuffer(walHeaderSize + pages.length * size)
  bytes.writeUInt32BE(magic, 0)
  bytes.writeUInt32BE(formatVersion, 4)
  bytes.writeUInt32BE(pageSize, 8)
  bytes.set(salt.subarray(0, 8), 16)
  let sums = checksum(words, 0, 6, [0, 0])
  bytes.writeUInt32BE(sums[0], 24)
  bytes.writeUInt32BE(sums[1], 28)
  pages.forEach(([page, content], i) => {
    const at = walHeaderSize + i * size
    bytes.writeUInt32BE(page, at)
    bytes.writeUInt32BE(i === pages.length - 1 ? databasePages : 0, at + 4)
    bytes.set(salt.subarray(0, 8), at + 8)
    bytes.set(content, at + frameHeaderSize)
    sums = checksum(words, at / 4, at / 4 + 2, sums)
    sums = checksum(words, (at + frameHeaderSize) / 4, (at + size) / 4, sums)
    bytes.writeUInt32BE(sums[0], at + 16)
    bytes.writeUInt32BE(sums[1], at + 20)
  })
  return bytes
}
