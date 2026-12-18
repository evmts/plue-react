import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { Effect } from "effect"
import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten-core"
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core"
import { describe, expect, it, vi } from "vitest"
import * as Value from "../src/internal/QuickJsValue.ts"
import * as JsonBoundary from "../src/JsonBoundary.ts"
import * as QuickJsRunner from "../src/QuickJsRunner.ts"
import * as Script from "../src/Script.ts"

// With no explicit heap limit the runner still budgets cumulative transfers.
// Scale only that constant down in this file so ordinary short calls exercise it.
vi.mock(import("../src/internal/QuickJsValue.ts"), async (load) => ({
  ...await load(),
  maxEncodedJsonUnits: 128
}))

describe("QuickJS diagnostic values", () => {
  it.each(
    [
      ["number", 12, "12"],
      ["boolean", true, "true"],
      ["boolean", false, "false"],
      ["undefined", undefined, "undefined"],
      ["null", null, "null"],
      ["symbol", undefined, "[symbol]"]
    ] as const
  )("formats %s without reading properties", (kind, value, expected) => {
    const context = { typeof: () => kind, getNumber: () => value, dump: () => value } as unknown as QuickJSContext
    expect(Value.readFailureMessage(context, {} as QuickJSHandle)).toBe(expected)
  })

  it("falls back when type or property information is unavailable", () => {
    const handle = {} as QuickJSHandle
    const missing = {} as QuickJSContext
    expect(Value.readFailureMessage(missing, handle)).toBe("[error]")
    expect(Value.stringLengthWithin(missing, handle, 4)).toBeUndefined()
    const unreadable = {
      typeof: () => "object",
      getProp: () => {
        throw new Error("cannot read property")
      }
    } as unknown as QuickJSContext
    expect(Value.readFailureMessage(unreadable, handle)).toBe("[object]")
  })

  it("never copies a string when the reported length is not numeric", () => {
    const handle = {} as QuickJSHandle
    const getString = vi.fn()
    const context = {
      typeof: () => "string",
      getNumber: () => Number.NaN,
      getProp: () => ({ consume: (read: (h: QuickJSHandle) => unknown) => read(handle) }),
      getString
    } as unknown as QuickJSContext
    expect(Value.stringOf(context, handle, 8)).toBeUndefined()
    expect(getString).not.toHaveBeenCalled()
  })
})

describe("QuickJS cumulative transfer budget", () => {
  // The initial name (5), encoded input (42) and reply (24) leave 57 of 128 units.
  it.each([
    ["name", "await ctx.call(\"a\".repeat(68)); return done(1)"],
    ["input", "await ctx.call(\"b\", \"a\".repeat(68)); return done(1)"],
    ["outcome", "return done(\"a\".repeat(90))"]
  ])("refuses a %s that only fits in a fresh budget", async (_, next) => {
    const runner = await Effect.runPromise(QuickJsRunner.make({ memoryBytes: undefined }))
    const fresh = await Effect.runPromise(runner.run(Script.make(next), () => Effect.succeed("ok")))
    expect(fresh._tag).toBe("Done")
    const handler = vi.fn(() => Effect.succeed("ok"))
    const error = await Effect.runPromise(
      Effect.flip(runner.run(Script.make("await ctx.call(\"first\", \"x\".repeat(40)); " + next), handler))
    )
    expect(error).toMatchObject({ code: "runtime", message: "out of memory" })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("accounts for a reply larger than the remaining transfer budget", async () => {
    const runner = await Effect.runPromise(QuickJsRunner.make({ memoryBytes: undefined }))
    const handler = vi.fn(() => Effect.succeed("x".repeat(68)))
    const fresh = await Effect.runPromise(
      runner.run(Script.make("await ctx.call(\"a\"); return done(1)"), handler)
    )
    expect(fresh).toEqual({ _tag: "Done", value: 1 })
    handler.mockClear()
    const failure = await Effect.runPromise(
      Effect.flip(runner.run(Script.make("await ctx.call(\"a\".repeat(60)); return done(1)"), handler))
    )
    expect(failure).toMatchObject({ code: "runtime", message: "out of memory" })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("refuses an unreadable name before dispatch", async () => {
    const runner = await Effect.runPromise(QuickJsRunner.make())
    const handler = vi.fn(() => Effect.succeed(null))
    const read = vi.spyOn(Value, "stringOf").mockReturnValueOnce(undefined)
    const length = vi.spyOn(Value, "stringLengthWithin").mockReturnValueOnce(undefined)
    try {
      const result = await Effect.runPromise(runner.run(
        Script.make("try { await ctx.call(\"a\") } catch (e) { return done(e.message) }"),
        handler
      ))
      expect(result).toEqual({ _tag: "Done", value: JsonBoundary.missingCallName })
      expect(read.mock.calls[0]?.[2]).toBe(Value.maxCallNameUnits)
      expect(length).toHaveBeenCalledTimes(1)
      expect(handler).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      length.mockRestore()
    }
  })

  const withMissingHeapStats = async () => {
    const real = await newQuickJSWASMModuleFromVariant(variant)
    const module = {
      newRuntime: () => {
        const runtime = real.newRuntime()
        const createContext = runtime.newContext.bind(runtime)
        runtime.newContext = () => {
          const context = createContext()
          runtime.computeMemoryUsage = () => context.newObject()
          return context
        }
        return runtime
      }
    } as unknown as QuickJSWASMModule
    return Effect.runPromise(QuickJsRunner.make({}, () => Promise.resolve(module)))
  }

  it("refuses replies with missing heap statistics", async () => {
    const runner = await withMissingHeapStats()
    const failed = await Effect.runPromise(
      Effect.flip(runner.run(Script.make("await ctx.call(\"first\")"), () => Effect.succeed(null)))
    )
    expect(failed).toMatchObject({ code: "runtime", message: "out of memory" })
  })

  it("preserves the handler failure when aborting queued calls with missing heap statistics", async () => {
    const runner = await withMissingHeapStats()
    const handler = vi.fn(() => Effect.fail("stopped"))
    const aborted = await Effect.runPromise(
      Effect.flip(runner.run(Script.make("await Promise.all([ctx.call(\"a\"), ctx.call(\"b\")])"), handler))
    )
    expect(aborted).toBe("stopped")
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
