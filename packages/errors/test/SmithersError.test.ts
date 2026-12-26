import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { inspect } from "node:util"
import { describe, expect, expectTypeOf, it } from "vitest"
import {
  ERROR_REFERENCE_URL,
  getSmithersErrorDefinition,
  isSmithersErrorCode,
  type SmithersErrorCode,
  smithersErrorCodes,
  type SmithersErrorDefinition,
  smithersErrorDefinitions
} from "../src/ErrorCode.ts"
import type { SmithersErrorShape } from "../src/index.ts"
import {
  hasSmithersErrorShape,
  isSmithersError,
  SmithersError,
  type SmithersErrorOptions
} from "../src/SmithersError.vibe"

describe("SmithersError", () => {
  it("keeps construction options readonly for consumers", () => {
    const pin = (options: SmithersErrorOptions): void => {
      // @ts-expect-error Construction options retain the readonly cause contract.
      options.cause = undefined
      // @ts-expect-error Construction options retain the readonly documentation switch.
      options.includeDocsUrl = false
    }

    expect(typeof pin).toBe("function")
  })

  it("keeps its public fields readonly", () => {
    const pin = (error: SmithersError): void => {
      // @ts-expect-error SmithersError.details must remain readonly.
      error.details = undefined
    }

    expect(typeof pin).toBe("function")
  })

  it("uses the default name", () => {
    expect(new SmithersError("INVALID_INPUT", "x").name).toBe("SmithersError")
  })

  it("is an Error", () => {
    expect(new SmithersError("INVALID_INPUT", "x")).toBeInstanceOf(Error)
  })

  it("appends the documentation URL once", () => {
    const error = new SmithersError("INVALID_INPUT", "no bot token")
    expect(error.message).toBe(`no bot token See ${ERROR_REFERENCE_URL}`)
    expect(error.summary).toBe("no bot token")
    expect(error.docsUrl).toBe(ERROR_REFERENCE_URL)
    const rewrapped = new SmithersError("INVALID_INPUT", error.message)
    expect(rewrapped.message).toBe(error.message)
    expect(rewrapped.summary).toBe("no bot token")
  })

  // Spelled out rather than interpolated on purpose: this is the string a user
  // reads in a log, so a change to ERROR_REFERENCE_URL has to be deliberate
  // enough to edit a test. The reference lives in the package-owned Markdown
  // so the message does not depend on the removed website page.
  it("freezes the wire-visible message format", () => {
    expect(new SmithersError("INVALID_INPUT", "no bot token").message).toBe(
      "no bot token See https://github.com/smithersai/smithers/blob/main/packages/errors/docs/reference/error-codes.md"
    )
  })

  it("collapses duplicate documentation URL suffixes", () => {
    const suffix = ` See ${ERROR_REFERENCE_URL}`
    const error = new SmithersError("INVALID_INPUT", `x${suffix}${suffix}`)
    expect(error.summary).toBe("x")
    expect(error.message).toBe(`x${suffix}`)
  })

  it("ignores trailing whitespace when removing the documentation URL suffix", () => {
    const suffix = ` See ${ERROR_REFERENCE_URL}`
    const error = new SmithersError("INVALID_INPUT", `no token${suffix} `)
    expect(error.summary).toBe("no token")
    expect(error.message).toBe(`no token${suffix}`)
  })

  it("collapses documentation URL suffixes separated by whitespace", () => {
    const suffix = ` See ${ERROR_REFERENCE_URL}`
    const error = new SmithersError("INVALID_INPUT", `no token${suffix}   ${suffix}`)
    expect(error.summary).toBe("no token")
    expect(error.message).toBe(`no token${suffix}`)
  })

  it("keeps a summary's own trailing whitespace across a rewrap", () => {
    for (const summary of ["x ", "no token  ", "no token\n", "no token\t "]) {
      const first = new SmithersError("INVALID_INPUT", summary)
      expect(first.summary).toBe(summary)
      expect(first.message).toBe(`${summary} See ${ERROR_REFERENCE_URL}`)
      const rewrapped = new SmithersError("INVALID_INPUT", first.message)
      expect(rewrapped.message).toBe(first.message)
      expect(rewrapped.summary).toBe(first.summary)
      const twice = new SmithersError("INVALID_INPUT", rewrapped.message)
      expect(twice.message).toBe(first.message)
      expect(twice.summary).toBe(first.summary)
    }
  })

  it("rewraps a blank summary to the same blank message", () => {
    for (const summary of ["", "   "]) {
      const first = new SmithersError("INVALID_INPUT", summary)
      const rewrapped = new SmithersError("INVALID_INPUT", first.message)
      expect(rewrapped.message).toBe(summary)
      expect(rewrapped.summary).toBe(summary)
    }
  })

  it("appends the pointer when the URL is only embedded in the summary", () => {
    const summary = `see ${ERROR_REFERENCE_URL} for more; token bad`
    const error = new SmithersError("INVALID_INPUT", summary)
    expect(error.message).toBe(`${summary} See ${ERROR_REFERENCE_URL}`)
    expect(error.summary).toBe(summary)
  })

  it("does not append the documentation URL to blank summaries", () => {
    expect(new SmithersError("INVALID_INPUT", "").message).toBe("")
    expect(new SmithersError("INVALID_INPUT", "").summary).toBe("")
    expect(new SmithersError("INVALID_INPUT", "   ").message).toBe("   ")
  })

  it("suppresses the documentation URL on request", () => {
    const error = new SmithersError("INVALID_INPUT", "invalid signal name", undefined, { includeDocsUrl: false })
    expect(error.message).toBe("invalid signal name")
    expect(error.details).toBeUndefined()
    const suffix = ` See ${ERROR_REFERENCE_URL}`
    const stripped = new SmithersError("INVALID_INPUT", `invalid signal name${suffix}`, undefined, {
      includeDocsUrl: false
    })
    expect(stripped.message).toBe("invalid signal name")
    expect(stripped.summary).toBe("invalid signal name")
  })

  it("treats an explicit includeDocsUrl true like the default", () => {
    expect(new SmithersError("INVALID_INPUT", "x", undefined, { includeDocsUrl: true }).message)
      .toBe(`x See ${ERROR_REFERENCE_URL}`)
  })

  it("starts the stack with its name and message", () => {
    const error = new SmithersError("INVALID_INPUT", "x")
    expect(error.stack?.startsWith(`${error.name}: ${error.message}`)).toBe(true)
  })

  it("carries a cause and caller-supplied details", () => {
    const cause = new Error("socket hang up")
    const error = new SmithersError("INTEGRATION_ERROR", "poll failed", { reason: "poll-failed" }, { cause })
    expect(error.cause).toBe(cause)
    expect(error.details).toEqual({ reason: "poll-failed" })
  })

  it("enumerates details only when the caller supplies them", () => {
    const withoutDetails = new SmithersError("INVALID_INPUT", "x")
    const withDetails = new SmithersError("INVALID_INPUT", "x", { reason: "r" })

    expect(Object.keys(withoutDetails)).toEqual(["code", "summary", "docsUrl", "_tag"])
    expect(Object.keys(withDetails)).toEqual(["code", "summary", "docsUrl", "details", "_tag"])
    expect(Object.hasOwn(withoutDetails, "details")).toBe(false)
    expect(Object.hasOwn(withDetails, "details")).toBe(true)
  })

  it("reports its tag as its name from the prototype, as Data.TaggedError does", () => {
    const error = new SmithersError("INVALID_INPUT", "x")

    expect(error._tag).toBe("SmithersError")
    expect(error.name).toBe("SmithersError")
    expect(Object.hasOwn(error, "name")).toBe(false)
    expect(Object.keys(error)).not.toContain("name")
  })

  it("keeps absent details and the error name out of inspection and JSON", () => {
    const withoutDetails = new SmithersError("INVALID_INPUT", "x")
    const withDetails = new SmithersError("INVALID_INPUT", "x", { reason: "r" })

    expect(inspect(withoutDetails)).not.toContain("details: undefined")
    expect(inspect(withDetails)).toContain("details:")
    expect(JSON.parse(JSON.stringify(withoutDetails))).toEqual({
      code: "INVALID_INPUT",
      summary: "x",
      docsUrl: ERROR_REFERENCE_URL,
      _tag: "SmithersError"
    })
  })

  it("limits JSON to the enumerable fields while inspection prints the stack and a supplied cause", () => {
    const error = new SmithersError("INTEGRATION_ERROR", "poll failed", { reason: "poll-failed" }, {
      cause: new Error("cause marker")
    })

    expect(Object.keys(JSON.parse(JSON.stringify(error)))).toEqual(["code", "summary", "docsUrl", "details", "_tag"])
    const rendered = inspect(error)
    expect(rendered.startsWith(`SmithersError: ${error.message}`)).toBe(true)
    expect(rendered).toMatch(/\n\s+at /)
    expect(rendered).toContain("code: 'INTEGRATION_ERROR'")
    expect(rendered).toContain("[cause]: Error: cause marker")
  })

  it("only installs an own cause property when cause is supplied", () => {
    expect(Object.hasOwn(new SmithersError("INVALID_INPUT", "x"), "cause")).toBe(false)
    expect(Object.hasOwn(new SmithersError("INVALID_INPUT", "x", undefined, { includeDocsUrl: false }), "cause")).toBe(
      false
    )
    expect(Object.hasOwn(new SmithersError("INVALID_INPUT", "x", undefined, { cause: new Error("root") }), "cause"))
      .toBe(true)
    expect(Object.hasOwn(new SmithersError("INVALID_INPUT", "x", undefined, { cause: undefined }), "cause")).toBe(false)
  })

  it("preserves a cause chain", () => {
    const cause = new Error("middle", { cause: new Error("root") })
    expect((new SmithersError("INTEGRATION_ERROR", "x", undefined, { cause }).cause as Error).cause).toBe(cause.cause)
  })

  it("captures an accessor cause once without losing its first value", () => {
    const cause = new Error("original failure")
    let reads = 0
    const error = new SmithersError("INTEGRATION_ERROR", "poll failed", undefined, {
      get cause() {
        return reads++ === 0 ? cause : undefined
      }
    })
    expect(error.cause).toBe(cause)
    expect(reads).toBe(1)
  })

  it("does not repeat a cause getter that cannot be evaluated twice", () => {
    const cause = new Error("original failure")
    let reads = 0
    const error = new SmithersError("INTEGRATION_ERROR", "poll failed", undefined, {
      get cause() {
        if (reads++ > 0) throw new Error("cause read twice")
        return cause
      }
    })
    expect(error.cause).toBe(cause)
    expect(reads).toBe(1)
  })

  // The falsy rows pin the `!== undefined` check: a truthiness check would
  // drop null, false, 0 and "" while every truthy row still passed.
  it("stores non-Error causes verbatim, including defined falsy ones", () => {
    for (const cause of ["provider failure", { provider: "telegram" }, null, false, 0, ""]) {
      const error = new SmithersError("INTEGRATION_ERROR", "x", undefined, { cause })
      expect(Object.hasOwn(error, "cause")).toBe(true)
      expect(error.cause).toBe(cause)
    }
  })

  it("copies and freezes only the top-level details record", () => {
    const nested = { token: "SECRET" }
    const details = { reason: "poll-failed", context: nested }
    const error = new SmithersError("INTEGRATION_ERROR", "poll failed", details)
    details.reason = "changed"
    details.context = { token: "REPLACEMENT" }
    nested.token = "MUTATED"
    expect(error.details).toEqual({ reason: "poll-failed", context: { token: "MUTATED" } })
    expect(error.details?.context).toBe(nested)
    expect(error.details).not.toBe(details)
    expect(Object.isFrozen(error.details)).toBe(true)
  })

  it("copies an own __proto__ context key without changing the copied prototype", () => {
    const details = JSON.parse("{\"__proto__\":{\"polluted\":true},\"reason\":\"transport\"}")
    const error = new SmithersError("INTEGRATION_ERROR", "failed", details)

    expect(Object.getPrototypeOf(error.details)).toBe(Object.prototype)
    expect(Object.hasOwn(error.details!, "__proto__")).toBe(true)
    expect(error.details?.__proto__).toEqual({ polluted: true })
    expect(error.details?.polluted).toBeUndefined()
    expect(JSON.parse(JSON.stringify(error)).details).toEqual(details)
    expect(Object.isFrozen(error.details)).toBe(true)
  })

  it("copies only enumerable own context and captures each accessor once", () => {
    let reads = 0
    const details = Object.create({ inherited: "excluded" }) as Record<string, unknown>
    Object.defineProperties(details, {
      hidden: { value: "excluded" },
      reason: {
        enumerable: true,
        get() {
          reads++
          if (reads > 1) throw new Error("context read twice")
          return "transport"
        }
      }
    })
    const error = new SmithersError("INTEGRATION_ERROR", "failed", details)

    expect(error.details).toEqual({ reason: "transport" })
    expect(error.toJSON().details).toEqual({ reason: "transport" })
    expect(JSON.parse(JSON.stringify(error)).details).toEqual({ reason: "transport" })
    expect(reads).toBe(1)
    expect(Object.hasOwn(error.details!, "inherited")).toBe(false)
    expect(Object.hasOwn(error.details!, "hidden")).toBe(false)
    expect(Object.isFrozen(details)).toBe(false)
  })

  it("preserves enumerable symbol context while excluding hidden symbols from the copy", () => {
    const visible = Symbol("context")
    const hidden = Symbol("context")
    const nested = { reason: "transport" }
    const details = { reason: "failed", [visible]: nested }
    Object.defineProperty(details, hidden, { value: "excluded" })
    const error = new SmithersError("INTEGRATION_ERROR", "failed", details)

    expect(Object.getOwnPropertySymbols(error.details!)).toEqual([visible])
    expect(Reflect.get(error.details!, visible)).toBe(nested)
    expect(Object.hasOwn(error.details!, hidden)).toBe(false)
    expect(Object.isFrozen(error.details)).toBe(true)
    expect(error.toJSON().details).toBe(error.details)
    expect(JSON.parse(JSON.stringify(error)).details).toEqual({ reason: "failed" })
    details[visible] = { reason: "changed" }
    expect(Reflect.get(error.details!, visible)).toBe(nested)
  })

  it("captures enumerable symbol accessors once and never reads hidden symbol accessors", () => {
    const visible = Symbol("visible")
    const hidden = Symbol("hidden")
    const value = { reason: "transport" }
    let reads = 0
    const details = {
      get [visible]() {
        reads++
        if (reads > 1) throw new Error("symbol context read twice")
        return value
      }
    }
    Object.defineProperty(details, hidden, {
      get(): never {
        throw new Error("hidden symbol context read")
      }
    })

    const error = new SmithersError("INTEGRATION_ERROR", "failed", details)
    expect(Reflect.get(error.details!, visible)).toBe(value)
    expect(Reflect.get(error.toJSON().details as object, visible)).toBe(value)
    expect(JSON.parse(JSON.stringify(error)).details).toEqual({})
    expect(Object.hasOwn(error.details!, hidden)).toBe(false)
    expect(reads).toBe(1)
  })

  it("propagates the exact value thrown by an enumerable symbol context accessor", () => {
    const key = Symbol("failure")
    const failure = { reason: "context unavailable" }
    const details = {
      get [key](): never {
        throw failure
      }
    }

    let caught: unknown
    try {
      new SmithersError("INTEGRATION_ERROR", "failed", details)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
  })

  it("propagates the original failure when copying context invokes a throwing accessor", () => {
    const failure = new Error("context unavailable")
    const details = {
      get reason(): string {
        throw failure
      }
    }

    let caught: unknown
    try {
      new SmithersError("INTEGRATION_ERROR", "failed", details)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
  })
})

describe("error refinements", () => {
  // TaggedFailures.test.vibe covers VibeLang subclass tagging. TypeScript
  // subclasses set their tag and prototype name explicitly.
  it("narrows a local instance to the full tagged error", () => {
    const error: unknown = new SmithersError("INVALID_INPUT", "x")
    if (!isSmithersError(error)) expect.fail("expected a local instance")
    expectTypeOf(error).toEqualTypeOf<SmithersError>()
    expect(error._tag).toBe("SmithersError")
    expect(error.toJSON().code).toBe("INVALID_INPUT")
    expect(hasSmithersErrorShape(error)).toBe(true)
  })

  it("rejects plain errors, forged names, non-errors, and plain shaped objects", () => {
    const forged = new Error("forged")
    forged.name = "SmithersError"
    const values = [new Error("plain"), forged, null, undefined, {
      code: "INVALID_INPUT",
      summary: "x",
      docsUrl: ERROR_REFERENCE_URL
    }]
    for (const value of values) {
      expect(isSmithersError(value)).toBe(false)
      expect(hasSmithersErrorShape(value)).toBe(false)
    }
  })

  it("structurally accepts an instance detached from the package prototype", () => {
    for (const code of smithersErrorCodes) {
      const error = new SmithersError(code, "x")
      Object.setPrototypeOf(error, Object.getPrototypeOf(new Error()))
      expect(isSmithersError(error)).toBe(false)
      expect(hasSmithersErrorShape(error)).toBe(true)
    }
  })

  it("rejects an Error carrying an unknown code", () => {
    const error = Object.assign(new Error("f"), {
      code: "NOT_A_CODE",
      summary: "s",
      docsUrl: "bogus"
    })
    expect(hasSmithersErrorShape(error)).toBe(false)
  })

  it("narrows a foreign Error to the checked fields without promising a tag or serializer", () => {
    const value: unknown = Object.assign(new Error("f"), {
      code: "INVALID_INPUT",
      summary: "s",
      docsUrl: "from-another-package-version"
    })
    expect(isSmithersError(value)).toBe(false)
    if (!hasSmithersErrorShape(value)) expect.fail("expected a structurally compatible error")
    expectTypeOf(value).toEqualTypeOf<SmithersErrorShape>()
    expectTypeOf(value.code).toEqualTypeOf<SmithersErrorCode>()
    expectTypeOf(value.summary).toEqualTypeOf<string>()
    expectTypeOf(value.docsUrl).toEqualTypeOf<string>()
    expectTypeOf(value.details).toEqualTypeOf<object | undefined>()
    expectTypeOf(value).not.toHaveProperty("_tag")
    expectTypeOf(value).not.toHaveProperty("toJSON")
    expect(value).not.toHaveProperty("_tag")
    expect(value).not.toHaveProperty("toJSON")
  })

  it("rejects errors with incomplete structural fields", () => {
    expect(hasSmithersErrorShape(Object.assign(new Error("partial"), { code: "INVALID_INPUT" }))).toBe(false)
    expect(hasSmithersErrorShape(Object.assign(new Error("partial"), {
      code: "INVALID_INPUT",
      summary: "x"
    }))).toBe(false)
  })

  it("rejects structurally invalid details", () => {
    for (const details of ["x", null, 7, [1]]) {
      const error = Object.assign(new Error("f"), {
        code: "INVALID_INPUT",
        summary: "s",
        docsUrl: "d",
        details
      })
      expect(hasSmithersErrorShape(error)).toBe(false)
    }
  })

  it("accepts missing and structurally valid details", () => {
    const base = {
      code: "INVALID_INPUT",
      summary: "s",
      docsUrl: "d"
    }
    class Context {
      retryable = true
    }
    for (
      const error of [
        Object.assign(new Error("f"), base),
        Object.assign(new Error("f"), base, { details: undefined }),
        Object.assign(new Error("f"), base, { details: {} }),
        Object.assign(new Error("f"), base, { details: { retryable: true } }),
        Object.assign(new Error("f"), base, { details: new Date(0) }),
        Object.assign(new Error("f"), base, { details: new Map([["retryable", true]]) }),
        Object.assign(new Error("f"), base, { details: new Context() })
      ]
    ) {
      expect(hasSmithersErrorShape(error)).toBe(true)
    }
  })

  it("answers false when an inspected property getter throws", () => {
    for (const field of ["code", "summary", "docsUrl", "details"]) {
      const error = Object.assign(new Error("original provider failure"), {
        code: "INVALID_INPUT",
        summary: "original provider failure",
        docsUrl: ERROR_REFERENCE_URL,
        details: {}
      })
      Object.defineProperty(error, field, {
        get(): never {
          throw new Error(`${field} getter failed`)
        }
      })
      expect(() => hasSmithersErrorShape(error)).not.toThrow()
      expect(hasSmithersErrorShape(error)).toBe(false)
    }
  })

  it("answers false for a revoked proxy", () => {
    const { proxy, revoke } = Proxy.revocable(
      Object.assign(new Error("f"), {
        code: "INVALID_INPUT",
        summary: "s",
        docsUrl: ERROR_REFERENCE_URL
      }),
      {}
    )
    revoke()
    expect(isSmithersError(proxy)).toBe(false)
    expect(() => hasSmithersErrorShape(proxy)).not.toThrow()
    expect(hasSmithersErrorShape(proxy)).toBe(false)
  })

  it("answers false when the prototype lookup throws", () => {
    const hostile = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error("prototype lookup failed")
      }
    })
    expect(isSmithersError(hostile)).toBe(false)
    expect(() => hasSmithersErrorShape(hostile)).not.toThrow()
    expect(hasSmithersErrorShape(hostile)).toBe(false)
  })
})

describe("error codes", () => {
  it("keeps the error code set closed", () => {
    expectTypeOf<ConstructorParameters<typeof SmithersError>[0]>().toEqualTypeOf<SmithersErrorCode>()
    expectTypeOf<SmithersError["code"]>().toEqualTypeOf<SmithersErrorCode>()
  })

  it("freezes the definitions and code table", () => {
    expect(Object.isFrozen(smithersErrorDefinitions)).toBe(true)
    expect(Object.isFrozen(smithersErrorDefinitions.INVALID_INPUT)).toBe(true)
    expect(Object.isFrozen(smithersErrorCodes)).toBe(true)
  })

  it("lists the supported integration error codes", () => {
    expectTypeOf<SmithersErrorCode>().toEqualTypeOf<"INVALID_INPUT" | "INTEGRATION_ERROR">()
    expect(smithersErrorCodes).toEqual(["INVALID_INPUT", "INTEGRATION_ERROR"])
  })

  it.each(["TELEGRAM_API_ERROR", "TELEGRAM_INIT_DATA_INVALID", "UNSUPPORTED"])(
    "rejects the retired code %s at catalog and structural boundaries",
    (code) => {
      expect(isSmithersErrorCode(code)).toBe(false)
      expect(getSmithersErrorDefinition(code)).toBeUndefined()
      const error = Object.assign(new Error("retired failure"), {
        code,
        summary: "retired failure",
        docsUrl: ERROR_REFERENCE_URL
      })
      expect(hasSmithersErrorShape(error)).toBe(false)
    }
  )

  it("gives every code a trigger description", () => {
    expectTypeOf<SmithersErrorDefinition>().toEqualTypeOf<{
      readonly when: string
      readonly details?: string
    }>()
    for (const code of smithersErrorCodes) {
      const definition = smithersErrorDefinitions[code]
      expect(definition.when.length).toBeGreaterThan(0)
    }
  })

  it("resolves definitions and refuses unknown codes", () => {
    expect(getSmithersErrorDefinition("INVALID_INPUT")).toBeDefined()
    expect(getSmithersErrorDefinition("INVALID_INPUT")).toBe(smithersErrorDefinitions.INVALID_INPUT)
    expect(getSmithersErrorDefinition("NOT_A_CODE")).toBeUndefined()
    expect(isSmithersErrorCode("INVALID_INPUT")).toBe(true)
    expect(isSmithersErrorCode("toString")).toBe(false)
    expect(isSmithersErrorCode(7)).toBe(false)
  })

  it("rejects adversarial unknown codes and accepts every known code", () => {
    const adversaries: unknown[] = [
      "hasOwnProperty",
      "__proto__",
      "constructor",
      "",
      null,
      undefined,
      Symbol("INVALID_INPUT"),
      { toString: () => "INVALID_INPUT" }
    ]
    for (const value of adversaries) expect(isSmithersErrorCode(value)).toBe(false)
    for (const code of smithersErrorCodes) expect(isSmithersErrorCode(code)).toBe(true)
  })

  it("keeps definition details meaningful and code membership exact", () => {
    for (const definition of Object.values(smithersErrorDefinitions)) {
      if ("details" in definition) expect(definition.details.length).toBeGreaterThan(0)
    }
    expect(new Set(smithersErrorCodes)).toEqual(new Set(Object.keys(smithersErrorDefinitions)))
  })

  it("documents the signal-name input failures and their details", () => {
    expect(smithersErrorDefinitions.INVALID_INPUT).toEqual({
      when: "An integration signal service or event segment is empty after trimming or contains a colon.",
      details: "`{ service: value }` or `{ event: value }`, naming the invalid segment"
    })
  })
})

describe("API reference", () => {
  it("documents TypeScript subclass tagging", () => {
    const api = readFileSync(new URL("../docs/api.md", import.meta.url), "utf8")
    expect(api).toContain("this._tag = \"AdapterError\"")
    expect(api).toContain("AdapterError.prototype.name = \"AdapterError\"")
    const snippet = api.match(/```ts\n(class AdapterError[\s\S]*?)\n```/)?.[1]
    expect(snippet).toBeDefined()
    execFileSync(process.execPath, [
      "--import=vibelang/register",
      "--input-type=module-typescript",
      "--eval",
      `
        import assert from "node:assert/strict"
        import { Effect } from "effect"
        import { SmithersError } from "./src/SmithersError.vibe"
        ${snippet}
        const error = new AdapterError("INTEGRATION_ERROR", "adapter failed", { retryable: true })
        assert.equal(error._tag, "AdapterError")
        assert.equal(error.name, "AdapterError")
        assert.equal(Object.hasOwn(error, "name"), false)
        assert.ok(error instanceof SmithersError)
        assert.equal(JSON.parse(JSON.stringify(error))._tag, "AdapterError")
        assert.equal(Effect.runSync(
          Effect.fail(error).pipe(
            Effect.catchTag("AdapterError", (caught) => Effect.succeed(caught.summary))
          )
        ), "adapter failed")
      `
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 20_000 })
  })

  it("limits the enumerable-fields guarantee to Object.keys and JSON.stringify", () => {
    const api = readFileSync(new URL("../docs/api.md", import.meta.url), "utf8").replaceAll(/\s+/g, " ")
    expect(api).not.toContain("`JSON.stringify` and `util.inspect` therefore show")
    expect(api).toContain("`Object.keys` and `JSON.stringify` therefore show those and nothing else.")
    expect(api).toContain("and a `[cause]` entry when a cause is supplied.")
  })
})

describe("published module formats", () => {
  it("documents the bundled runtime core and its source version", () => {
    const installation = readFileSync(new URL("../docs/installation.md", import.meta.url), "utf8")
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    expect(installation).not.toContain("no runtime dependencies")
    expect(installation).toContain("bundles the runtime core")
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      expect(installation).toContain(`\`${name}\` \`${version}\``)
    }
  })

  it("documents distinct ESM and CommonJS constructor identities", () => {
    const installation = readFileSync(new URL("../docs/installation.md", import.meta.url), "utf8")
    expect(installation).not.toContain("both resolve to the same class")
    expect(installation).toContain("distinct constructor identities")
  })

  // Run `pnpm build` first to exercise the published artifacts. Source-only
  // checkouts can still run the rest of the suite without generated files.
  it.skipIf(
    !existsSync(new URL("../dist/esm/index.js", import.meta.url))
      || !existsSync(new URL("../dist/cjs/index.js", import.meta.url))
  )("recognizes mixed-loader errors structurally across the module-copy boundary", () => {
    // Native Node loaders avoid Vitest transforming or deduplicating the modules.
    execFileSync(process.execPath, [
      "--input-type=module",
      "--eval",
      `
        import assert from "node:assert/strict"
        import { createRequire } from "node:module"
        import * as esm from "./dist/esm/index.js"
        const cjs = createRequire(import.meta.url)("./dist/cjs/index.js")
        assert.notEqual(esm.SmithersError, cjs.SmithersError)
        for (const [producer, consumer] of [[cjs, esm], [esm, cjs]]) {
          const error = new producer.SmithersError("INVALID_INPUT", "bad input")
          assert.equal(producer.isSmithersError(error), true)
          assert.equal(consumer.isSmithersError(error), false)
          assert.equal(consumer.hasSmithersErrorShape(error), true)
        }
      `
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 20_000 })
  })
})
