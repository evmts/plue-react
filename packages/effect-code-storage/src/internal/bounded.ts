/**
 * Reading a response body with a cap, so no answer, however long, can exhaust
 * a Worker's memory, and reading git's pkt-lines off one as they arrive.
 *
 * @since 0.1.0
 */

import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

/**
 * What {@link readAtMost} read: the bytes, and whether the stream had more than the cap.
 *
 * @category models
 * @since 0.1.0
 */
export interface Bounded {
  readonly bytes: Uint8Array
  readonly truncated: boolean
}

/**
 * Whether a cap is finite, integral and can be counted exactly.
 *
 * @category predicates
 * @since 0.1.0
 */
export const isReadLimit = (maxBytes: number): boolean => Number.isSafeInteger(maxBytes) && maxBytes >= 0

const concat = (chunks: ReadonlyArray<Uint8Array>, size: number): Uint8Array => {
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/**
 * Reads a byte stream up to `maxBytes`. A stream longer than the cap is cut
 * there and marked `truncated`; pulling stops, so the rest is never read.
 *
 * @category reads
 * @since 0.1.0
 */
export const readAtMost = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  maxBytes: number
): Effect.Effect<Bounded, E, R> =>
  Effect.suspend(() => {
    if (!isReadLimit(maxBytes)) return Effect.die(new RangeError("Invalid byte read limit"))
    const chunks: Array<Uint8Array> = []
    let size = 0
    let truncated = false
    return Stream.runForEachWhile(stream, (chunk) =>
      Effect.sync(() => {
        if (size + chunk.length > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - size))
          size = maxBytes
          truncated = true
          return false
        }
        chunks.push(chunk)
        size += chunk.length
        return true
      })).pipe(Effect.map(() => ({ bytes: concat(chunks, size), truncated })))
  })

/**
 * How {@link readPackets} stopped, besides its reader saying so.
 *
 * @category models
 * @since 0.2.0
 */
export interface PacketsRead {
  /** The byte budget ran out while the reader was still waiting for another packet. */
  readonly truncated: boolean
  /** A packet header wasn't four lowercase hex digits, or named a length from 1 to 3. */
  readonly invalid: boolean
}

/** A pkt-line header's length, or `undefined` when the four bytes aren't lowercase hex. */
const headerLength = (bytes: Uint8Array): number | undefined => {
  let length = 0
  for (let index = 0; index < 4; index++) {
    const byte = bytes[index]!
    const digit = byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : byte >= 0x61 && byte <= 0x66 ? byte - 0x57 : -1
    if (digit < 0) return undefined
    length = length * 16 + digit
  }
  return length
}

/**
 * Reads git pkt-lines off a byte stream as they arrive, handing `onPacket`
 * each payload's bytes in order, or `null` for a flush packet, until it
 * returns `false`. A length counts bytes, so framing happens on bytes, before
 * any decoding. Reading also stops at a malformed header, at the stream's
 * end, and at `maxBytes`, where it is `truncated` if the reader needs more.
 *
 * Each byte is read once and copied at most a fixed number of times, so the
 * cost is linear in what is read however the network cuts it: only a packet
 * split across chunks is joined, and only once all of it has arrived.
 *
 * @category reads
 * @since 0.2.0
 */
export const readPackets = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  maxBytes: number,
  onPacket: (payload: Uint8Array | null) => boolean
): Effect.Effect<PacketsRead, E, R> =>
  Effect.suspend(() => {
    if (!isReadLimit(maxBytes)) return Effect.die(new RangeError("Invalid byte read limit"))
    if (maxBytes === 0) return Effect.succeed({ truncated: true, invalid: false })
    // Bytes received and not yet delivered, kept as the chunks they came in until a step needs them joined.
    let parts: Array<Uint8Array> = []
    let size = 0
    // The packet being read, once its header is: its whole length, header included.
    let length: number | undefined
    let read = 0
    let truncated = false
    let invalid = false
    /** Delivers every packet complete in `parts`; `false` once reading should stop. */
    const deliver = (): boolean => {
      if (size < (length ?? 4)) return true
      const bytes = parts.length === 1 ? parts[0]! : concat(parts, size)
      let offset = 0
      while (size - offset >= (length ?? 4)) {
        if (length === undefined) {
          const header = headerLength(bytes.subarray(offset, offset + 4))
          if (header === undefined || (header > 0 && header < 4)) {
            invalid = true
            return false
          }
          if (header === 0) {
            offset += 4
            if (!onPacket(null)) return false
            continue
          }
          // The header stays in `bytes` until the whole packet has arrived; `length` counts it.
          length = header
          continue
        }
        const payload = bytes.subarray(offset + 4, offset + length)
        offset += length
        length = undefined
        if (!onPacket(payload)) return false
      }
      const rest = bytes.subarray(offset)
      parts = rest.length === 0 ? [] : [rest]
      size = rest.length
      return true
    }
    return Stream.runForEachWhile(stream, (chunk) =>
      Effect.sync(() => {
        const room = maxBytes - read
        const kept = chunk.length > room ? chunk.subarray(0, room) : chunk
        read += kept.length
        if (kept.length > 0) {
          parts.push(kept)
          size += kept.length
        }
        // The final byte can finish the requested packet. Only a reader still waiting has exhausted its budget.
        if (!deliver()) return false
        truncated = read === maxBytes
        return !truncated
      })).pipe(Effect.map(() => ({ truncated, invalid })))
  })
