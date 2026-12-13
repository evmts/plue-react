import { describe, expect, it } from "vitest"
import { REDACTED_CREDENTIAL, TerminalRedactor } from "../worker/Redaction.ts"

describe("terminal credential streams", () => {
  for (const token of [
    "sh1.abcdefgh.XY_12-34",
    "eyJabcdefgh12345678.abcdefgh12345678",
    "eyJabcdefgh12345678.abcdefgh12345678.thirdSegment",
  ]) {
    it(`masks ${token.slice(0, 3)} across every read boundary and single-byte reads`, () => {
      const bytes = new TextEncoder().encode(`λ=${token} !${token}\r\n`)
      const masked = (token.startsWith("s") ? "sh1" : "ey") + REDACTED_CREDENTIAL
      const expected = `λ=${masked} !${masked}\r\n`
      const read = (chunks: Uint8Array[]) => {
        const stream = new TerminalRedactor()
        const decoder = new TextDecoder()
        return chunks.map(chunk => stream.write(decoder.decode(chunk, { stream: true }))).join("")
      }
      for (let i = 0; i <= bytes.length; i++)
        expect(read([bytes.slice(0, i), bytes.slice(i)])).toBe(expected)
      expect(read(Array.from(bytes, byte => Uint8Array.of(byte)))).toBe(expected)
    })
  }

  it("withholds unresolved prefixes on disconnect and resumes ordinary text", () => {
    const stream = new TerminalRedactor()
    expect(stream.write("prompt$ sh1.abc")).toBe("prompt$ sh1")
    expect(stream.write("! eye")).toBe(".abc! eye")
    expect(stream.write("cho eyJabcd")).toBe("cho ey")
    expect(new TerminalRedactor().write("new prompt$ ")).toBe("new prompt$ ")
  })

  it("echoes normal interactive keystrokes immediately", () => {
    const stream = new TerminalRedactor()
    for (const key of "ls; echo hey; sh") expect(stream.write(key)).toBe(key)
  })

  it("keeps masking long runs without needing a terminator", () => {
    const stream = new TerminalRedactor()
    expect(stream.write("sh1." + "a".repeat(100000))).toBe("sh1" + REDACTED_CREDENTIAL)
    expect(stream.write("." + "b".repeat(100000))).toBe("")
    expect(stream.write(" ok")).toBe(" ok")
  })
})
