import { expect, it } from "vitest"
import { createLineSplitter } from "../../src/replay/CoordinatorProtocol.ts"
import lifecycle from "../fixtures/lifecycle.ts"

// Framing.vectors uses this alphabet. The digits include every emitted
// byte, line boundary and operation result in callback order.
const chunks = ["a", "é", "\r", "\n", "a\nb", null]
const alphabet = [13, 97, 98, 195, 169]
const encoder = new TextEncoder()

const trace = (limit: number, operations: ReadonlyArray<string | null>) => {
  let code = 0
  const splitter = createLineSplitter((line) => {
    for (const byte of encoder.encode(line)) {
      const digit = alphabet.indexOf(byte) + 1
      if (digit === 0) throw new Error("Unexpected byte in framed output")
      code = code * 10 + digit
    }
    code = code * 10 + 6
  }, limit)
  for (const chunk of operations) {
    if (chunk === null) {
      splitter.flush()
      code = code * 10 + 7
    } else {
      const accepted = splitter.push(chunk)
      code = code * 10 + (accepted ? 8 : 9)
    }
  }
  return code
}

it("matches the Lean framer on every three-operation trace followed by a flush", () => {
  let index = 0
  for (const limit of [0, 1, 2]) {
    for (const a of chunks) {
      for (const b of chunks) {
        for (const c of chunks) {
          const operations = [a, b, c, null]
          expect(trace(limit, operations), JSON.stringify({ limit, operations })).toBe(lifecycle.framing[index++])
        }
      }
    }
  }
  expect(lifecycle.framing).toHaveLength(index)
})
