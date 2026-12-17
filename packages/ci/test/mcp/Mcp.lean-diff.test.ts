import { expect, it } from "vitest"
import { frameSegment } from "../../src/mcp/Server.vibe"
import fixture from "../fixtures/lifecycle.ts"

// Mcp.vectors packs the three observations into base 65538. Zero means no
// dispatch. One represents the empty frame sent to the JSON parser on overflow.
it("agrees with Lean on split MCP frames at the UTF-16 limit and recovery after overflow", () => {
  const parts = ["", "a", "🚦", "a".repeat(65535), "🚦".repeat(32768), "a".repeat(65537)]
  let index = 0
  for (const a of parts) {
    for (const b of parts) {
      for (const c of parts) {
        for (const x of [false, true]) {
          for (const y of [false, true]) {
            let pending: string | undefined = ""
            let code = 0
            for (const [text, newline] of [[a, x], [b, y], [c, true]] as const) {
              const next = frameSegment(pending, text, newline)
              pending = next.pending
              code = code * 65538 + (next.frame === undefined ? 0 : next.frame.length + 1)
            }
            expect(code, JSON.stringify([a.length, b.length, c.length, x, y])).toBe(fixture.mcp[index++])
            expect(pending).toBe("")
          }
        }
      }
    }
  }
  expect(fixture.mcp).toHaveLength(index)
})
