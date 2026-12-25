// RFC 1951 inflate for git pack entries. A pack concatenates zlib streams without saying where each one ends, and the
// web's DecompressionStream does not report how much input it used, so a browser cannot split a pack with it.
// The caller knows the exact output size from the entry header. Integrity is not checked here: every object that is
// used is later matched against its git object id, which is a stronger check than zlib's Adler-32.

export class InflateError extends Error {
  override readonly name = "InflateError"
}

const FAST_BITS = 10
const FAST_MASK = (1 << FAST_BITS) - 1

/** A canonical Huffman code: short codes resolve in one lookup, long ones by walking `count` and `symbol`. */
interface Code {
  /** `symbol << 4 | length`, or 0 when the code is longer than FAST_BITS (or invalid). */
  readonly fast: Uint16Array
  /** How many codes have each length. */
  readonly count: Uint16Array
  /** Symbols in canonical order. */
  readonly symbol: Uint16Array
}

const newCode = (symbols: number): Code => ({
  fast: new Uint16Array(1 << FAST_BITS),
  count: new Uint16Array(16),
  symbol: new Uint16Array(symbols)
})

const offsets = new Uint16Array(17)
const nextCode = new Uint16Array(17)

const build = (code: Code, lengths: Uint8Array, start: number, n: number, allowIncomplete: boolean): void => {
  const { count, fast, symbol } = code
  count.fill(0)
  fast.fill(0)
  for (let i = 0; i < n; i++) count[lengths[start + i]!]!++
  count[0] = 0
  let left = 1
  for (let len = 1; len <= 15; len++) {
    left = (left << 1) - count[len]!
    if (left < 0) throw new InflateError("oversubscribed code")
  }
  if (left > 0 && !allowIncomplete) throw new InflateError("incomplete code")
  offsets[1] = 0
  let first = 0
  for (let len = 1; len <= 15; len++) {
    nextCode[len] = first
    first = (first + count[len]!) << 1
    offsets[len + 1] = offsets[len]! + count[len]!
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[start + i]!
    if (len === 0) continue
    symbol[offsets[len]!++] = i
    let value = nextCode[len]!++
    if (len > FAST_BITS) continue
    // Codes arrive most significant bit first in a least-significant-bit-first stream, so the index is reversed.
    let reversed = 0
    for (let b = 0; b < len; b++) {
      reversed = (reversed << 1) | (value & 1)
      value >>= 1
    }
    const entry = (i << 4) | len
    for (let slot = reversed; slot <= FAST_MASK; slot += 1 << len) fast[slot] = entry
  }
}

const LENGTH_BASE = new Uint16Array(29)
const LENGTH_EXTRA = new Uint8Array(29)
const DISTANCE_BASE = new Uint16Array(30)
const DISTANCE_EXTRA = new Uint8Array(30)
for (let i = 0, base = 3; i < 28; i++) {
  LENGTH_EXTRA[i] = i < 8 ? 0 : (i >> 2) - 1
  LENGTH_BASE[i] = base
  base += 1 << LENGTH_EXTRA[i]!
}
LENGTH_BASE[28] = 258
for (let i = 0, base = 1; i < 30; i++) {
  DISTANCE_EXTRA[i] = i < 4 ? 0 : (i >> 1) - 1
  DISTANCE_BASE[i] = base
  base += 1 << DISTANCE_EXTRA[i]!
}
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

const fixedLiteral = newCode(288)
const fixedDistance = newCode(30)
{
  const lengths = new Uint8Array(288)
  lengths.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288)
  build(fixedLiteral, lengths, 0, 288, false)
  build(fixedDistance, new Uint8Array(30).fill(5), 0, 30, true)
}

// inflate never yields, so one set of dynamic tables serves every call.
const dynamicLiteral = newCode(288)
const dynamicDistance = newCode(32)
const codeLengthCode = newCode(19)
const dynamicLengths = new Uint8Array(320)

/** The zlib stream at `input[start]`: its `size` output bytes, and the offset just past its checksum. */
export const inflateAt = (
  input: Uint8Array,
  start: number,
  size: number
): { readonly output: Uint8Array; readonly end: number } => {
  if (start + 2 > input.length) throw new InflateError("truncated")
  const cmf = input[start]!
  const flags = input[start + 1]!
  if ((cmf & 15) !== 8 || ((cmf << 8) | flags) % 31 !== 0 || (flags & 32) !== 0) throw new InflateError("bad header")
  const output = new Uint8Array(size)
  let at = start + 2
  let hold = 0
  let bits = 0
  let out = 0

  // Reading past the end supplies zero bits; the consumed position is checked as blocks finish.
  const take = (n: number): number => {
    while (bits < n) {
      hold |= (input[at++] ?? 0) << bits
      bits += 8
    }
    const value = hold & ((1 << n) - 1)
    hold >>>= n
    bits -= n
    return value
  }
  const slow = (code: Code): number => {
    let value = 0
    let first = 0
    let index = 0
    for (let len = 1; len <= 15; len++) {
      value = (value << 1) | take(1)
      first <<= 1
      const count = code.count[len]!
      if (value - first < count) return code.symbol[index + value - first]!
      index += count
      first += count
    }
    throw new InflateError("invalid code")
  }
  const decode = (code: Code): number => {
    while (bits < 15) {
      hold |= (input[at++] ?? 0) << bits
      bits += 8
    }
    const entry = code.fast[hold & FAST_MASK]!
    if (entry === 0) return slow(code)
    hold >>>= entry & 15
    bits -= entry & 15
    return entry >> 4
  }

  for (let last = false; !last;) {
    last = take(1) === 1
    const type = take(2)
    if (type === 0) {
      at -= bits >> 3
      hold = 0
      bits = 0
      if (at + 4 > input.length) throw new InflateError("truncated")
      const length = input[at]! | (input[at + 1]! << 8)
      if (length !== (~(input[at + 2]! | (input[at + 3]! << 8)) & 0xffff)) throw new InflateError("bad stored length")
      at += 4
      if (at + length > input.length) throw new InflateError("truncated")
      if (out + length > size) throw new InflateError("longer than declared")
      output.set(input.subarray(at, at + length), out)
      at += length
      out += length
      continue
    }
    if (type === 3) throw new InflateError("bad block type")
    let literal = fixedLiteral
    let distance = fixedDistance
    if (type === 2) {
      const literals = take(5) + 257
      const distances = take(5) + 1
      const codeLengths = take(4) + 4
      if (literals > 286) throw new InflateError("too many codes")
      dynamicLengths.fill(0, 0, 19)
      for (let i = 0; i < codeLengths; i++) dynamicLengths[CODE_LENGTH_ORDER[i]!] = take(3)
      build(codeLengthCode, dynamicLengths, 0, 19, false)
      let i = 0
      while (i < literals + distances) {
        const symbol = decode(codeLengthCode)
        if (symbol < 16) {
          dynamicLengths[i++] = symbol
          continue
        }
        if (symbol === 16 && i === 0) throw new InflateError("repeat of nothing")
        const value = symbol === 16 ? dynamicLengths[i - 1]! : 0
        const repeat = symbol === 16 ? 3 + take(2) : symbol === 17 ? 3 + take(3) : 11 + take(7)
        if (i + repeat > literals + distances) throw new InflateError("repeat too long")
        dynamicLengths.fill(value, i, i + repeat)
        i += repeat
      }
      if (dynamicLengths[256] === 0) throw new InflateError("no end code")
      build(dynamicLiteral, dynamicLengths, 0, literals, false)
      // One or zero distance codes is legal and leaves the code incomplete; using a missing code still fails.
      build(dynamicDistance, dynamicLengths, literals, distances, true)
      literal = dynamicLiteral
      distance = dynamicDistance
    }
    for (;;) {
      const symbol = decode(literal)
      if (symbol < 256) {
        if (out >= size) throw new InflateError("longer than declared")
        output[out++] = symbol
        continue
      }
      if (symbol === 256) break
      if (symbol > 285) throw new InflateError("invalid length")
      const length = LENGTH_BASE[symbol - 257]! + take(LENGTH_EXTRA[symbol - 257]!)
      const code = decode(distance)
      if (code > 29) throw new InflateError("invalid distance")
      const back = DISTANCE_BASE[code]! + take(DISTANCE_EXTRA[code]!)
      if (back > out) throw new InflateError("distance before start")
      if (out + length > size) throw new InflateError("longer than declared")
      if (back >= length && length > 32) output.copyWithin(out, out - back, out - back + length)
      else for (let i = 0; i < length; i++) output[out + i] = output[out - back + i]!
      out += length
    }
    // Zero bits past the end decode to something, so a cut stream must not run on.
    if (at - (bits >> 3) > input.length) throw new InflateError("truncated")
  }
  at -= bits >> 3
  if (out !== size) throw new InflateError("shorter than declared")
  if (at + 4 > input.length) throw new InflateError("truncated")
  return { output, end: at + 4 }
}
