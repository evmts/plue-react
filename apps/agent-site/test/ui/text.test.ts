import { describe, expect, it } from "vitest"
import { split } from "../../src/ui/text.ts"

const prose = (text: string) => ({ code: false, text })
const code = (text: string) => ({ code: true, text })

describe("an agent's text", () => {
  it.each([
    ["", []],
    [" \n\n", []],
    ["\n One line. \n", [prose("One line.")]],
    ["Before.\n\n```ts\n  const a = 1\n\n  a\n```\n\nAfter.", [prose("Before."), code("  const a = 1\n\n  a"), prose("After.")]],
    ["```\na\n```\n```sh\nb\n```", [code("a"), code("b")]],
    ["Working:\n```cell\nctx.call(", [prose("Working:"), code("ctx.call(")]],
    ["Working:\n```", [prose("Working:")]],
    ["Use ```inline``` fences.", [prose("Use ```inline``` fences.")]],
    ["```not a language here\na", [prose("```not a language here\na")]]
  ])("%j", (text, parts) => {
    expect(split(text)).toEqual(parts)
  })

  it("leaves markup and addresses as they are", () => {
    const text = "<img src=x onerror=alert(1)> [a](javascript:alert(1)) https://example.com"
    expect(split(text)).toEqual([prose(text)])
  })
})
