import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { constants, deflateSync } from "node:zlib"
import { inflateAt } from "../src/inflate.ts"

const text = Buffer.from(Array.from({ length: 4000 }, (_, i) => `line ${i * 7919 % 1000} of some text\n`).join(""))
// Skewed enough to need codes longer than the fast table.
const skewed = Buffer.from(Array.from({ length: 60_000 }, (_, i) => Math.floor(Math.log2(((i * 48271) % 65536) + 1) * 12)))
const inputs = [
  Buffer.alloc(0),
  Buffer.from("a"),
  Buffer.alloc(100_000, 97),
  randomBytes(70_000),
  text,
  skewed,
  Buffer.concat([randomBytes(40_000), text, Buffer.alloc(5000)])
]

test("agrees with zlib, and finds where each stream ends", () => {
  for (const input of inputs) {
    for (const level of [0, 1, 6, 9]) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FIXED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE]) {
        const packed = deflateSync(input, { level, strategy })
        const { end, output } = inflateAt(Buffer.concat([randomBytes(3), packed, randomBytes(50)]), 3, input.length)
        assert.equal(end, 3 + packed.length)
        assert.ok(Buffer.from(output).equals(input))
      }
    }
  }
})

test("a cut stream and a wrong size fail", () => {
  const packed = deflateSync(text.subarray(0, 3000))
  for (let length = 0; length < packed.length; length++) {
    assert.throws(() => inflateAt(packed.subarray(0, length), 0, 3000), { name: "InflateError" }, `${length} bytes`)
  }
  assert.throws(() => inflateAt(packed, 0, 2999), { name: "InflateError" })
  assert.throws(() => inflateAt(packed, 0, 3001), { name: "InflateError" })
})

test("altered input ends in bytes or a typed failure, never another error or a hang", () => {
  const packed = deflateSync(text.subarray(0, 2000))
  for (let i = 0; i < packed.length; i++) {
    for (const flip of [1, 16, 128, 255]) {
      const altered = Buffer.from(packed)
      altered[i]! ^= flip
      try {
        assert.equal(inflateAt(altered, 0, 2000).output.length, 2000)
      } catch (error) {
        assert.equal((error as Error).name, "InflateError")
      }
    }
  }
})
