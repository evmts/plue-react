import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { Cause, Effect, Logger } from "effect"
import type { ExecutePendingJobsResult, QuickJSWASMModule } from "quickjs-emscripten-core"
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core"
import { describe, expect, it } from "vitest"
import * as QuickJsJobs from "../src/internal/QuickJsJobs.ts"
import * as JsonBoundary from "../src/JsonBoundary.ts"
import * as QuickJsRunner from "../src/QuickJsRunner.ts"
import * as Script from "../src/Script.ts"
import type * as ScriptRunner from "../src/ScriptRunner.ts"

describe("QuickJsRunner load machinery", () => {
  it("caches a successful load and shares it", async () => {
    let loads = 0
    const load = QuickJsRunner.cachedLoad(() => {
      loads = loads + 1
      return Promise.resolve("module")
    })
    expect(await load()).toBe("module")
    expect(await load()).toBe("module")
    expect(loads).toBe(1)
  })

  it("retries after a rejected load instead of caching the failure", async () => {
    let loads = 0
    const load = QuickJsRunner.cachedLoad(() => {
      loads = loads + 1
      return loads === 1 ? Promise.reject(new Error("transient")) : Promise.resolve("module")
    })
    await expect(load()).rejects.toThrow("transient")
    expect(await load()).toBe("module")
    expect(loads).toBe(2)
  })

  it("fails typed — never a defect — when the module cannot load", async () => {
    const error = await Effect.runPromise(
      Effect.flip(QuickJsRunner.make({}, () => Promise.reject(new Error("csp blocked wasm"))))
    ) as ScriptRunner.ScriptFailure
    expect(error._tag).toBe("/chain/ScriptFailure")
    expect(error.code).toBe("runner_unavailable")
    expect(error.message).toBe("csp blocked wasm")
  })
})

describe("QuickJS pending jobs", () => {
  it("dumps and disposes a failed job result", () => {
    let disposed = false
    const messageHandle = {
      kind: "string",
      value: "job interrupted",
      consume: <A>(fn: (h: unknown) => A) => fn(messageHandle)
    }
    const lengthHandle = { kind: "number", value: 15, consume: <A>(fn: (h: unknown) => A) => fn(lengthHandle) }
    const error = {
      context: {
        typeof: (h: { kind?: string }) => h.kind ?? "object",
        getProp: (_h: unknown, key: string) => (key === "message" ? messageHandle : lengthHandle),
        getNumber: (h: { value?: number }) => h.value ?? 0,
        getString: (h: { value?: string }) => h.value ?? "",
        dump: () => {
          throw new Error("context.dump must not be called on realm errors")
        }
      }
    }
    const result = {
      error,
      dispose: () => {
        disposed = true
      }
    } as unknown as ExecutePendingJobsResult
    expect(Effect.runSync(Effect.flip(QuickJsJobs.check(result))))
      .toMatchObject({ code: "runtime", message: "job interrupted" })
    expect(disposed).toBe(true)
  })
})

describe("QuickJsRunner defect boundary", () => {
  // The boundary absorbs every non-handler defect into a journaled
  // `runtime` failure on purpose (see RunnerConformance: a native abort
  // must not kill a resumed chain forever). What it must never do is let
  // that failure read like the script's own: a host RangeError thrown by
  // the realm machinery mid-evaluation carries the host marker, and the
  // defect itself is logged with its cause so the stack survives.
  it("marks a host defect raised by the realm machinery and logs its cause", async () => {
    const real = await newQuickJSWASMModuleFromVariant(variant)
    const module = {
      newRuntime: () => {
        const runtime = real.newRuntime()
        runtime.executePendingJobs = () => {
          throw new RangeError("Maximum call stack size exceeded")
        }
        return runtime
      }
    } as unknown as QuickJSWASMModule
    const logged: Array<{ readonly message: unknown; readonly cause: Cause.Cause<unknown> }> = []
    const logger = Logger.make<unknown, void>(({ cause, message }) => {
      logged.push({ cause, message })
    })
    const error = await Effect.runPromise(
      Effect.flip(
        Effect.flatMap(
          QuickJsRunner.make({}, () => Promise.resolve(module)),
          (runner) => runner.run(Script.make(`return done(1)`), () => Effect.succeed(null))
        )
      ).pipe(Effect.provide(Logger.layer([logger])))
    ) as ScriptRunner.ScriptFailure
    expect(error._tag).toBe("/chain/ScriptFailure")
    expect(error.code).toBe("runtime")
    expect(error.message).toBe(`${QuickJsRunner.hostDefectMarker}Maximum call stack size exceeded`)
    expect(error.message.startsWith("host: ")).toBe(true)
    const entry = logged.find((line) => Cause.hasDies(line.cause))
    expect(entry).toBeDefined()
    expect(Cause.prettyErrors(entry!.cause)[0]?.message).toBe("Maximum call stack size exceeded")
  })

  // The marker is the host boundary's alone: a script's own uncaught
  // throw is the script's failure and must not be labelled host-side.
  it("never marks a failure the script itself raised", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        Effect.flatMap(
          QuickJsRunner.make(),
          (runner) => runner.run(Script.make(`throw new RangeError("mine")`), () => Effect.succeed(null))
        )
      )
    ) as ScriptRunner.ScriptFailure
    expect(error.code).toBe("runtime")
    expect(error.message).toBe("mine")
  })
})

describe("QuickJsRunner limits", () => {
  const busyLoop = Script.make(`for (let i = 0; i < 5000000; i++) {}\nreturn done(1)`)

  // NaN never satisfies `++steps > budget`, so an unvalidated NaN budget
  // would remove the step bound instead of enforcing one; a NaN or negative
  // stack size reaches QuickJS as "no limit" the same way.
  it.each(
    [
      ["steps", Number.NaN],
      ["steps", Number.POSITIVE_INFINITY],
      ["steps", -1],
      ["steps", 1.5],
      ["memoryBytes", Number.NaN],
      ["memoryBytes", Number.POSITIVE_INFINITY],
      ["stackBytes", Number.NaN],
      ["stackBytes", -1]
    ] as const
  )("dies at construction when %s is %s", async (limit, value) => {
    await expect(Effect.runPromise(QuickJsRunner.make({ [limit]: value }))).rejects.toThrow(
      `${limit} must be a non-negative integer, got ${value}`
    )
  })

  it("enforces the limits it was constructed with, not a later edit of the caller's object", async () => {
    const limits: { steps: number | undefined } = { steps: 100 }
    const runner = await Effect.runPromise(QuickJsRunner.make(limits))
    limits.steps = 1_000_000_000
    const error = await Effect.runPromise(
      Effect.flip(runner.run(busyLoop, () => Effect.succeed(null)))
    ) as ScriptRunner.ScriptFailure
    expect(error.code).toBe("runtime")
  })
})

describe("QuickJsRunner bounded host reads (P1-4)", () => {
  it("never calls context.dump or copies oversized thrown error objects/strings into host memory", async () => {
    const runner = await Effect.runPromise(QuickJsRunner.make())
    const proxyError = await Effect.runPromise(
      Effect.flip(
        runner.run(
          Script.make(`
            const err = new Proxy({ name: "ProxyBoom" }, {
              get(_t, prop) {
                if (prop === "message") return "x".repeat(500_000);
                return err;
              },
              ownKeys() { throw new Error("ownKeys must never be inspected by host dump") }
            });
            throw err;
          `),
          () => Effect.succeed(null)
        )
      )
    ) as ScriptRunner.ScriptFailure
    expect(proxyError.code).toBe("runtime")
    expect(proxyError.message).toContain("[truncated]")
    expect(proxyError.message.length).toBeLessThan(256)

    const giantStringError = await Effect.runPromise(
      Effect.flip(runner.run(Script.make(`throw "y".repeat(500_000)`), () => Effect.succeed(null)))
    ) as ScriptRunner.ScriptFailure
    expect(giantStringError.code).toBe("runtime")
    expect(giantStringError.message).toContain("[truncated]")
    expect(giantStringError.message.length).toBeLessThan(256)
  })

  it("enforces string transfer budgets across repeated calls without exhausting host memory", async () => {
    const runner = await Effect.runPromise(QuickJsRunner.make({ memoryBytes: 512 * 1024, steps: 50_000 }))
    const failure = await Effect.runPromise(
      Effect.flip(
        runner.run(
          Script.make(`
            const chunk = "a".repeat(200_000);
            await ctx.call("echo", chunk);
            await ctx.call("echo", chunk);
            await ctx.call("echo", chunk);
            return done("ok");
          `),
          () => Effect.succeed("ok")
        )
      )
    ) as ScriptRunner.ScriptFailure
    expect(failure.code).toBe("runtime")
    expect(failure.message).toBe("out of memory")
  })

  it("refuses oversized ctx.call payloads and oversized returned outcomes before copying them", async () => {
    const runner = await Effect.runPromise(QuickJsRunner.make())
    const outcomeFailure = await Effect.runPromise(
      Effect.flip(
        runner.run(
          Script.make(`return done("z".repeat(9_000_000))`),
          () => Effect.succeed(null)
        )
      )
    ) as ScriptRunner.ScriptFailure
    expect(outcomeFailure.code).toBe("invalid_outcome")
    expect(outcomeFailure.message).toBe(JsonBoundary.unserializableOutcome)

    const callFailure = await Effect.runPromise(
      runner.run(
        Script.make(`
          try {
            await ctx.call("echo", "w".repeat(9_000_000));
            return done("unexpected");
          } catch (e) {
            return done(String(e && e.message));
          }
        `),
        () => Effect.succeed(null)
      )
    )
    expect(callFailure).toEqual({ _tag: "Done", value: JsonBoundary.unserializableInput })
  })
})
