import { once } from "node:events"
import { createServer } from "node:http"
import { describe, expect, it } from "vitest"
import {
  createEndpointTransport,
  createSharedOperationGroup,
  discardResponseBody,
  inspectCasOutput,
  makeFastAdaptiveLimiter,
  mayReferenceCas,
  readBoundedStreamBytes
} from "../src/internal/RemoteCacheTransport.ts"

describe("shared restore lifetime", () => {
  it("observes cancellation inside the join notification without cancelling the first reader", async () => {
    const group = createSharedOperationGroup<string>()
    const controller = new AbortController()
    const first = group.runOrJoin("blob", async () => "first")
    const second = group.runOrJoin("blob", async () => "unexpected", {
      signal: controller.signal,
      onJoin: () => controller.abort("closed")
    })
    expect(await first).toEqual({ _tag: "resolved", value: "first", coalesced: false })
    expect(await second).toEqual({ _tag: "cancelled", reason: "closed" })
  })

  it("does not retain a phantom subscriber when a join notification fails", async () => {
    const group = createSharedOperationGroup<string>()
    const controller = new AbortController()
    const started = Promise.withResolvers<AbortSignal>()
    const finish = Promise.withResolvers<string>()
    const first = group.runOrJoin("blob", async (signal) => {
      started.resolve(signal)
      return finish.promise
    }, { signal: controller.signal })
    const signal = await started.promise
    try {
      await expect(group.runOrJoin("blob", async () => "unexpected", {
        onJoin: () => {
          throw new Error("observer failed")
        }
      })).rejects.toThrow("observer failed")
      controller.abort("closed")
      expect((await first)._tag).toBe("cancelled")
      expect(signal.aborted).toBe(true)
    } finally {
      finish.reject(new Error("late failure"))
      await group.drain()
    }
  })
})

it("drops a cancelled join only once even if the observer also throws", async () => {
  const group = createSharedOperationGroup<string>()
  const controller = new AbortController()
  const first = group.runOrJoin("file", async () => "first")
  const joined = group.runOrJoin("file", async () => "unexpected", {
    signal: controller.signal,
    onJoin: () => {
      controller.abort("closed")
      throw new Error("late notification")
    }
  })
  expect(await joined).toEqual({ _tag: "cancelled", reason: "closed" })
  expect((await first)._tag).toBe("resolved")
})

it("does not start abandoned work and lets another caller immediately reuse the key", async () => {
  const group = createSharedOperationGroup<string>()
  const controller = new AbortController()
  let runs = 0
  const first = group.runOrJoin("file", async () => {
    runs++
    return "abandoned"
  }, { signal: controller.signal })
  controller.abort("stop")
  const second = group.runOrJoin("file", async () => "new")
  expect(await first).toEqual({ _tag: "cancelled", reason: "stop" })
  expect(await second).toEqual({ _tag: "resolved", coalesced: false, value: "new" })
  await group.drain()
  expect(runs).toBe(0)
})

describe("transfer queue", () => {
  it("requires valid starting and maximum windows", () => {
    for (const [max, initial] of [[0, 1], [1.5, 1], [2, 0], [2, 1.5], [2, 3]] as const) {
      expect(() => makeFastAdaptiveLimiter(max, initial)).toThrow("limiter permits")
    }
    const limit = makeFastAdaptiveLimiter(2, 1)
    limit.busy()
    for (let i = 0; i < 8; i++) limit.admitted()
    expect(limit.peak()).toBe(2)
  })

  it("returns permits on abort before entry, in the queue and during handoff", async () => {
    const limit = makeFastAdaptiveLimiter(1)
    const unexpected = async () => {
      throw new Error("admitted after abort")
    }
    await expect(limit(unexpected, 1, AbortSignal.abort("stop"))).rejects.toBe("stop")
    await expect(limit(unexpected, 1, AbortSignal.abort(null))).rejects.toMatchObject({ reason: "aborted" })
    const held = Promise.withResolvers<() => void>()
    const end = Promise.withResolvers<void>()
    const first = limit(async (release) => {
      held.resolve(release)
      await end.promise
    })
    const release = await held.promise
    try {
      const queued = new AbortController()
      const second = limit(unexpected, 2, queued.signal)
      queued.abort(null)
      await expect(second).rejects.toMatchObject({ reason: "aborted" })
      const next = new AbortController()
      const third = limit(unexpected, 3, next.signal)
      release()
      next.abort(null)
      await expect(third).rejects.toMatchObject({ reason: "aborted" })
      expect(await limit(async () => "ready")).toBe("ready")
    } finally {
      end.resolve()
      await first
    }
  })
})

describe("endpoint selection", () => {
  const proxy = "http://proxy.test"
  it.each(
    [
      ["http://cache.test", { http_proxy: proxy }, "custom-fetch"],
      ["http://cache.test", { HTTP_PROXY: proxy, no_proxy: " , .test:80" }, "undici-pool"],
      ["https://cache.test", { https_proxy: proxy, NO_PROXY: "*" }, "undici-pool"],
      ["https://cache.test", { ALL_PROXY: proxy, NO_PROXY: "cache.test:80" }, "custom-fetch"],
      ["http://[::1]:8123", { all_proxy: proxy, no_proxy: "[::1]:8123" }, "undici-pool"],
      ["https://[::1]", { HTTPS_PROXY: proxy, NO_PROXY: "[::1]" }, "undici-pool"],
      ["http://[::1]", { HTTP_PROXY: proxy, NO_PROXY: "[::1" }, "custom-fetch"],
      ["https://cache.test", { HTTPS_PROXY: proxy, NO_PROXY: "other.test" }, "custom-fetch"]
    ] as const
  )("resolves %s against the configured environment", async (endpoint, env, kind) => {
    const transport = await createEndpointTransport({ endpoint, env, connections: 2, customFetch: undefined })
    expect(transport.kind).toBe(kind)
    await transport.close()
  })

  it("sends each header representation and closes even with an unread response", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/stall") {
        response.write("pending")
        return
      }
      response.end(request.method + " " + (request.headers["x-probe"] ?? "absent"))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("missing port")
    const endpoint = "http://127.0.0.1:" + address.port
    const transport = await createEndpointTransport({ endpoint, env: {}, connections: 1, customFetch: undefined })
    try {
      const read = async (init: RequestInit) => {
        const res = await transport.fetch(endpoint, init)
        return (await readBoundedStreamBytes(res, 64, 4))?.toString()
      }
      expect(await read({})).toBe("GET absent")
      expect(await read({ headers: new Headers({ "X-Probe": "a" }) })).toBe("GET a")
      expect(await read({ headers: { "X-Probe": "b" }, method: "POST", body: "test" })).toBe("POST b")
      expect(await read({ headers: [["X-Probe", "c"]], signal: new AbortController().signal, redirect: "manual" }))
        .toBe("GET c")
      const response = await transport.fetch(endpoint + "/stall", {})
      // A detached body can be cancelled by Undici's Response finalizer
      // before the pool closes. Check ownership without relying on GC timing.
      expect(response).toBeInstanceOf((await import("undici")).Response)
      await transport.close()
      await expect(readBoundedStreamBytes(response, 64, 4)).rejects.toThrow()
    } finally {
      server.closeAllConnections()
      server.close()
      await transport.close()
    }
  })
})

describe("bounded response bodies", () => {
  const stream = (chunks: ReadonlyArray<Uint8Array>, headers: Record<string, string> = {}) => ({
    status: 200,
    headers: new Headers(headers),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      }
    })
  })
  const bytes = Buffer.from("abc")

  it("checks identity lengths across chunks and counts decompressed bytes separately", async () => {
    const pieces = [bytes.subarray(0, 1), bytes.subarray(1, 2), bytes.subarray(2)]
    const read = (headers: Record<string, string>) => readBoundedStreamBytes(stream(pieces, headers), 3, 3)
    expect(await read({})).toEqual(bytes)
    expect(await read({ "content-length": "3", "content-encoding": "identity" })).toEqual(bytes)
    expect(await read({ "content-length": "1", "content-encoding": "gzip" })).toEqual(bytes)
    expect(await read({ "content-length": "2" })).toBeUndefined()
    expect(await readBoundedStreamBytes(stream([bytes], { "content-length": "4" }), 4, 1)).toBeUndefined()
    expect(await readBoundedStreamBytes(stream([Buffer.alloc(0)]), 0, 1)).toEqual(Buffer.alloc(0))
    expect(await readBoundedStreamBytes(new Response(null), 0, 1)).toEqual(Buffer.alloc(0))
    expect(await readBoundedStreamBytes(new Response(null, { headers: { "content-length": "1" } }), 1, 1))
      .toBeUndefined()
  })

  it("does not retain a large backing allocation for a single small chunk", async () => {
    const slab = new Uint8Array(1024 * 1024)
    slab.set(bytes, 100)
    const result = await readBoundedStreamBytes(stream([slab.subarray(100, 103)]), 3, 1)
    slab.fill(0)
    expect(result).toEqual(bytes)
    expect(result?.buffer).not.toBe(slab.buffer)
  })

  it("cancels stalled and oversized discards even when the source rejects cleanup", async () => {
    const trials = [[], [Buffer.alloc(8193)], Array<Buffer>(9).fill(bytes)]
    await Promise.all(trials.map(async (chunks) => {
      const cancelled = Promise.withResolvers<void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
        },
        cancel() {
          cancelled.resolve()
          throw new Error("already closed")
        }
      })
      discardResponseBody({ status: 404, headers: new Headers({ "content-length": "1" }), body })
      await cancelled.promise
    }))
  })

  it("preserves chunk and byte refusals when cleanup fails", async () => {
    for (const [limit, chunks] of [[0, 1], [3, 0]] as const) {
      let stopped = false
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
        },
        cancel() {
          stopped = true
          throw new Error("source closed")
        }
      })
      expect(await readBoundedStreamBytes({ status: 200, headers: new Headers(), body }, limit, chunks)).toBeUndefined()
      expect(stopped).toBe(true)
      expect(body.locked).toBe(false)
    }
  })

  it("preserves abort reasons before and during the read", async () => {
    await expect(readBoundedStreamBytes(stream([]), 3, 1, AbortSignal.abort("closed"))).rejects.toBe("closed")
    await expect(readBoundedStreamBytes(stream([]), 3, 1, AbortSignal.abort(null))).rejects.toMatchObject({
      reason: "aborted"
    })
    for (const started of [true, false]) {
      const controller = new AbortController()
      const body = new ReadableStream<Uint8Array>({
        start(source) {
          if (started) source.enqueue(bytes)
        },
        cancel() {
          throw new Error("source closed")
        }
      })
      const result = readBoundedStreamBytes({ status: 200, headers: new Headers(), body }, 3, 1, controller.signal)
      controller.abort(null)
      await expect(result).rejects.toMatchObject({ reason: "aborted" })
      expect(body.locked).toBe(false)
    }
  })
})

it("distinguishes empty outputs from invalid and valid file references", () => {
  const digest = "d".repeat(64)
  const file = { kind: "file", digest }
  const archive = { kind: "directory-archive", digest }
  const build = { kind: "build", manifests: [] }
  expect(inspectCasOutput(archive)).toBe("files")
  expect(inspectCasOutput({ ...build, files: [{ digest, index: digest }] })).toBe("files")
  expect(inspectCasOutput({ ...build, manifests: [{ entries: [file] }] })).toBe("files")
  expect(inspectCasOutput({ ...build, manifests: [{ entries: [{ kind: "directory" }] }] })).toBe("none")
  expect(mayReferenceCas(build)).toBe(false)
  for (
    const output of [
      { ...archive, digest: "short" },
      { ...build, files: [null] },
      { ...build, files: [1] },
      { ...build, files: [{ digest, index: 1 }] },
      { ...build, files: [{ digest, index: "short" }] },
      { ...build, files: {} },
      ...[null, 1, {}, { entries: [1] }, { entries: [null] }, { entries: [{ kind: "file" }] }].map((entry) => ({
        ...build,
        manifests: [entry]
      }))
    ]
  ) {
    expect(inspectCasOutput(output)).toBe("invalid")
    expect(mayReferenceCas(output)).toBe(true)
  }
})

it("leaves an existing reader in control and cancels bodies declared above the drain limit", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("a"))
    }
  })
  const reader = body.getReader()
  discardResponseBody({ status: 404, body, headers: new Headers({ "content-length": "1" }) })
  expect((await reader.read()).value).toEqual(Buffer.from("a"))
  reader.releaseLock()
  discardResponseBody({ status: 404, body, headers: new Headers({ "content-length": "8193" }) })
  expect((await body.getReader().read()).done).toBe(true)
})
