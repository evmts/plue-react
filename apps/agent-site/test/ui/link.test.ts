// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"
import { CODE_ALPHABET, DEFAULT_PORT } from "../../src/bridge/Wire.ts"
import { parseTyped, takeLink } from "../../src/ui/link.ts"

const code = "abcdefghjkmn"

const malformed = [
  "7717",
  "7717.",
  `.${code}`,
  `0.${code}`,
  `07717.${code}`,
  `65536.${code}`,
  `99999999999.${code}`,
  `-1.${code}`,
  `7717.${code}.`,
  `7717.${code}x`,
  `7717.${code.slice(1)}`,
  `7717.${code.toUpperCase()}`,
  `7717.${code}&x=1`,
  "7717.abcdef hjkmn",
  "7717.abcdef%20jkmn",
  "7717.<img src=x>",
  `example.com:7717.${code}`,
  `7717.${"a".repeat(10_000)}`
]

describe("what a visitor puts in the box", () => {
  it.each([
    [`7717.${code}`, 7717],
    [`1.${CODE_ALPHABET.slice(-12)}`, 1],
    [`65535.${code}`, 65_535],
    [`  27001.${code}\n`, 27_001],
    [`https://agent.smithers.sh/#connect=27001.${code}`, 27_001],
    [code, DEFAULT_PORT],
    [` ${code} `, DEFAULT_PORT]
  ])("reads %j", (typed, port) => {
    expect(parseTyped(typed)).toEqual({ port, code: typed.includes(code) ? code : CODE_ALPHABET.slice(-12) })
  })

  it.each(["", " ", ...malformed, "https://agent.smithers.sh/", "https://agent.smithers.sh/#connect=27001."])("refuses %j", (typed) => {
    expect(parseTyped(typed)).toBeNull()
  })
})

describe("the address bar", () => {
  afterEach(() => history.replaceState(null, "", "/"))

  it("loses the link and keeps the rest", () => {
    history.replaceState(null, "", `/?x=1#connect=27001.${code}`)
    const entries = history.length
    expect(takeLink(window)).toBe(`27001.${code}`)
    expect(location.href.endsWith("/?x=1")).toBe(true)
    expect(history.length).toBe(entries)
    expect(takeLink(window)).toBeNull()
  })

  it.each(["", code, ...malformed])("loses #connect=%j too, though it can't be read: it may still hold a code", (text) => {
    history.replaceState(null, "", `/#connect=${text}`)
    expect(takeLink(window)).toBeNull()
    expect(location.hash).toBe("")
  })

  it.each(["#docs", `#Connect=7717.${code}`, `#x#connect=7717.${code}`])("keeps %j", (hash) => {
    history.replaceState(null, "", `/${hash}`)
    expect(takeLink(window)).toBeNull()
    expect(location.hash).toBe(hash)
  })
})
