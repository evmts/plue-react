/** Growable byte sink and its cursor. Integers are LEB128 varints, exact over the whole safe-integer range. */

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

export class ByteWriter {
  private buffer = new Uint8Array(1024)
  private size = 0

  private reserve(extra: number): void {
    if (this.size + extra <= this.buffer.length) return
    const grown = new Uint8Array(Math.max(this.buffer.length * 2, this.size + extra))
    grown.set(this.buffer.subarray(0, this.size))
    this.buffer = grown
  }

  varint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`not an unsigned safe integer: ${value}`)
    this.reserve(8)
    let rest = value
    while (rest >= 0x80) {
      this.buffer[this.size++] = (rest % 0x80) | 0x80
      rest = Math.floor(rest / 0x80)
    }
    this.buffer[this.size++] = rest
  }

  /** Small magnitudes of either sign take one byte. The sign travels in the lowest bit of the first. */
  signed(value: number): void {
    const magnitude = Math.abs(value)
    const rest = Math.floor(magnitude / 0x40)
    this.varint((magnitude % 0x40) * 2 + (value < 0 ? 1 : 0))
    if (rest === 0) return
    this.buffer[this.size - 1]! |= 0x80
    this.varint(rest)
  }

  bytes(value: Uint8Array): void {
    this.reserve(value.length)
    this.buffer.set(value, this.size)
    this.size += value.length
  }

  text(value: string): void {
    const encoded = encoder.encode(value)
    this.varint(encoded.length)
    this.bytes(encoded)
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.size)
  }
}

export class ByteReader {
  private offset = 0
  private readonly buffer: Uint8Array
  constructor(buffer: Uint8Array) {
    this.buffer = buffer
  }

  varint(): number {
    let value = 0
    let scale = 1
    for (;;) {
      const byte = this.buffer[this.offset++]
      if (byte === undefined) throw new RangeError("segment ends inside a varint")
      value += (byte & 0x7f) * scale
      if (byte < 0x80) break
      scale *= 0x80
    }
    if (!Number.isSafeInteger(value)) throw new RangeError("segment holds an integer outside the safe range")
    return value
  }

  signed(): number {
    const first = this.buffer[this.offset++]
    if (first === undefined) throw new RangeError("segment ends inside an integer")
    const magnitude = ((first & 0x7f) >> 1) + (first < 0x80 ? 0 : this.varint() * 0x40)
    return first % 2 === 0 ? magnitude : -magnitude
  }

  bytes(length: number): Uint8Array {
    if (this.offset + length > this.buffer.length) throw new RangeError("segment ends inside a byte run")
    const slice = this.buffer.subarray(this.offset, this.offset + length)
    this.offset += length
    return slice
  }

  text(): string {
    return decoder.decode(this.bytes(this.varint()))
  }
}

const through = async (
  bytes: Uint8Array<ArrayBuffer>,
  transform: CompressionStream | DecompressionStream
): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer())

/** Web-standard compression: the same bytes in Node, Bun, a browser and a Worker, with no dependency. */
export const deflate = (bytes: Uint8Array<ArrayBuffer>) => through(bytes, new CompressionStream("deflate-raw"))
export const inflate = (bytes: Uint8Array<ArrayBuffer>) => through(bytes, new DecompressionStream("deflate-raw"))
