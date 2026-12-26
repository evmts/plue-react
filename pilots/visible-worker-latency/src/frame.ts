/** Reads the interaction id back out of a captured PNG. */
import { inflateSync } from "node:zlib"

export interface Image {
  readonly width: number
  readonly height: number
  readonly channels: number
  readonly data: Uint8Array
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Decodes the 8-bit, non-interlaced RGB and RGBA images Chromium's screencast writes. */
export const decodePng = (png: Buffer): Image => {
  if (!png.subarray(0, 8).equals(signature)) throw new Error("not a PNG")
  let width = 0
  let height = 0
  let channels = 0
  const parts: Array<Buffer> = []
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at)
    const type = png.toString("latin1", at + 4, at + 8)
    const body = png.subarray(at + 8, at + 8 + length)
    if (type === "IHDR") {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      channels = body[9] === 2 ? 3 : body[9] === 6 ? 4 : 0
      if (body[8] !== 8 || channels === 0 || body[12] !== 0) throw new Error("unsupported PNG format")
    }
    if (type === "IDAT") parts.push(body)
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(parts))
  const stride = width * channels
  if (raw.length !== (stride + 1) * height) throw new Error("truncated PNG")
  const data = new Uint8Array(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!
    if (filter > 4) throw new Error("bad PNG filter")
    for (let x = 0; x < stride; x += 1) {
      const at = y * stride + x
      const left = x >= channels ? data[at - channels]! : 0
      const up = y > 0 ? data[at - stride]! : 0
      const corner = x >= channels && y > 0 ? data[at - stride - channels]! : 0
      const add = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter]!
      data[at] = raw[y * (stride + 1) + 1 + x]! + add
    }
  }
  return { width, height, channels, data }
}

/** The id drawn by `fixture/worker.js`, or undefined when the blocks disagree with their inverse. */
export const readId = ({ channels, data, height, width }: Image): number | undefined => {
  const bits: Array<number> = []
  for (let block = 0; block < 20; block += 1) {
    const x = Math.floor(((block % 5) + 0.5) * width / 5)
    const y = Math.floor((Math.floor(block / 5) + 0.5) * height / 4)
    const value = data[(y * width + x) * channels]!
    if (value > 64 && value < 192) return undefined
    bits.push(value >= 192 ? 1 : 0)
  }
  let id = 0
  for (let bit = 0; bit < 10; bit += 1) {
    if (bits[bit] === bits[bit + 10]) return undefined
    id |= bits[bit]! << bit
  }
  return id
}
