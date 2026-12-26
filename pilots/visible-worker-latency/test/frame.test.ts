import assert from "node:assert/strict"
import { test } from "node:test"
import { crc32, deflateSync } from "node:zlib"
import { decodePng, readId } from "../src/frame.ts"

const width = 160
const height = 128

const chunk = (type: string, body: Buffer): Buffer => {
  const named = Buffer.concat([Buffer.from(type, "latin1"), body])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  const check = Buffer.alloc(4)
  check.writeUInt32BE(crc32(named))
  return Buffer.concat([length, named, check])
}

/** Draws the ids the way `fixture/worker.js` does, and filters each row with a different PNG filter. */
const png = (id: number, options: { readonly channels?: 3 | 4; readonly tornFrom?: number } = {}): Buffer => {
  const channels = options.channels ?? 3
  const stride = width * channels
  const pixel = (x: number, y: number, channel: number): number => {
    if (x < 0 || y < 0) return 0
    if (channel === 3) return 255
    const block = Math.floor(y / 32) * 5 + Math.floor(x / 32)
    const drawn = options.tornFrom !== undefined && y >= options.tornFrom ? 0 : id
    const bit = (drawn >> (block % 10)) & 1
    return (block < 10 ? bit === 1 : bit === 0) ? 255 : 0
  }
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const filter = y % 5
    raw[y * (stride + 1)] = filter
    for (let at = 0; at < stride; at += 1) {
      const x = Math.floor(at / channels)
      const channel = at % channels
      const a = pixel(x - 1, y, channel)
      const b = pixel(x, y - 1, channel)
      const c = x === 0 || y === 0 ? 0 : pixel(x - 1, y - 1, channel)
      const p = a + b - c
      const nearest = [a, b, c].toSorted((l, r) => Math.abs(p - l) - Math.abs(p - r))[0]!
      const guess = [0, a, b, (a + b) >> 1, nearest][filter]!
      raw[y * (stride + 1) + 1 + at] = pixel(x, y, channel) - guess
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = channels === 3 ? 2 : 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ])
}

test("every ten-bit id survives a PNG round trip", () => {
  for (const id of [0, 1, 2, 199, 200, 512, 682, 1023]) {
    assert.equal(readId(decodePng(png(id))), id)
    assert.equal(readId(decodePng(png(id, { channels: 4 }))), id)
  }
})

test("a frame that mixes two ids is rejected", () => {
  assert.equal(readId(decodePng(png(341, { tornFrom: 64 }))), undefined)
})

test("a blank frame is rejected", () => {
  const data = new Uint8Array(width * height * 3).fill(255)
  assert.equal(readId({ width, height, channels: 3, data }), undefined)
})

test("damaged or unsupported images fail loudly", () => {
  assert.throws(() => decodePng(Buffer.from("not a png")), /not a PNG/)
  const palette = png(1)
  palette[25] = 3
  assert.throws(() => decodePng(palette), /unsupported PNG/)
})
