import { PgClient } from "@effect/sql-pg"
import { isChangeMessage, ShapeStream } from "@electric-sql/client"
import { TestSchemas } from "@smthrs/database"
import { ConfigProvider, Effect, Fiber, Layer, Logger, Metric, Redacted, References, Tracer } from "effect"
import { FetchHttpClient, HttpEffect, HttpServerRequest } from "effect/http"
import { SqlClient } from "effect/sql"
import { inspect } from "node:util"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { ShapeProxy } from "../src/index.ts"
import { rowsIn } from "../src/internal/Batch.ts"

// The proxy as a host mounts it, behind `HttpEffect.toWebHandler`, calling the compose Electric (`ELECTRIC_URL`,
// default http://localhost:30001) through a fetch that records each upstream URL and can inject a fault. A full shape
// over a real table needs the Postgres Electric replicates (`DATABASE_URL`). Each is skipped, saying so, only when it
// can't be reached.

const ELECTRIC_URL = process.env.ELECTRIC_URL ?? "http://localhost:30001"
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://smithers:smithers@localhost:54321/smithers"

const unreachable = (error: unknown) =>
  error instanceof Error &&
  (error.name === "TimeoutError" ||
    ["ECONNREFUSED", "ENOTFOUND"].includes((error.cause as { code?: string })?.code ?? ""))

const electricUp = await fetch(`${ELECTRIC_URL}/v1/health`, { signal: AbortSignal.timeout(2_000) }).then(
  (response) => {
    if (!response.ok) throw new Error(`Electric at ${ELECTRIC_URL} answered ${response.status} to /v1/health`)
    return true
  },
  (error: unknown) => {
    if (process.env.SMITHERS_ELECTRIC_TEST_REQUIRED === "1" || !unreachable(error)) throw error
    console.warn(`Electric-backed proxy tests skipped: nothing answers at ELECTRIC_URL=${ELECTRIC_URL}.`)
    return false
  }
)

const postgres = PgClient.layer({ url: Redacted.make(DATABASE_URL) })
const postgresUp = electricUp &&
  await Effect.runPromise(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`select 1`).pipe(
      Effect.provide(postgres),
      Effect.timeout("3 seconds"),
      Effect.as(true),
      Effect.catchCause((cause) => {
        const error = (cause.reasons[0] as { error?: { cause?: unknown } } | undefined)?.error
        if (process.env.SMITHERS_ELECTRIC_TEST_REQUIRED === "1" || !unreachable(error?.cause ?? error)) {
          return Effect.failCause(cause)
        }
        console.warn(`The real-table tests are skipped: no Postgres at DATABASE_URL=${DATABASE_URL}.`)
        return Effect.succeed(false)
      })
    )
  )

type Fault =
  | { readonly _tag: "down" }
  | { readonly _tag: "empty"; readonly status: number }
  | {
    readonly _tag: "answer"
    readonly headers: Record<string, string>
    readonly body?: string
    readonly status?: number
  }
  | { readonly _tag: "hold" }
  | { readonly _tag: "breakBody" }
  | { readonly _tag: "endlessBody" }
  | { readonly _tag: "redirect"; readonly status: number; readonly location: string }
  | { readonly _tag: "refuseEndless"; readonly status: number }
  | { readonly _tag: "opaqueRedirect" }
  | { readonly _tag: "chunks"; readonly headers: Record<string, string>; readonly chunks: ReadonlyArray<Uint8Array> }

/** The proxy with `options`, recording every log line, span, count and upstream URL. */
const harness = (
  options: Partial<ShapeProxy.Options<HttpServerRequest.HttpServerRequest>> = {},
  hostInit?: RequestInit
) => {
  const upstream: Array<URL> = []
  const upstreamHeaders: Array<Headers> = []
  const upstreamInits: Array<RequestInit | undefined> = []
  const logs: Array<{ message: unknown; level: string; annotations: Record<string, unknown> }> = []
  const spans: Array<Tracer.NativeSpan> = []
  const registry = new Map()
  let fault: Fault | undefined
  let held = 0
  let cancelled = 0

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    upstream.push(url)
    upstreamHeaders.push(new Headers(input instanceof Request ? input.headers : init?.headers))
    upstreamInits.push(init)
    switch (fault?._tag) {
      case "empty":
        return new Response(null, { status: fault.status, headers: { "retry-after": "5" } })
      case "down":
        throw new TypeError("fetch failed")
      case "hold":
        held++
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
        })
      case "breakBody":
        let pulls = 0
        return new Response(
          new ReadableStream({
            pull: (controller) => {
              if (pulls++ === 0) controller.enqueue(new TextEncoder().encode("[{\"partial\""))
              else controller.error(new Error("connection reset"))
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      case "answer":
        return new Response([204, 205, 304].includes(fault.status ?? 200) ? null : fault.body ?? "[]", {
          status: fault.status ?? 200,
          headers: fault.headers
        })
      case "endlessBody":
        return new Response(
          new ReadableStream({
            start: (controller) => {
              held++
              controller.enqueue(new TextEncoder().encode("["))
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      case "redirect":
        // An upstream client that doesn't follow redirects hands the proxy the 3xx itself.
        return new Response(null, { status: fault.status, headers: { location: fault.location } })
      case "refuseEndless":
        return new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new TextEncoder().encode("refused")),
            cancel: () => void cancelled++
          }),
          { status: fault.status }
        )
      case "opaqueRedirect":
        // What a browser's fetch hands back for a redirect it was told not to follow: status 0, no headers, no body.
        return Object.defineProperties(new Response(null), {
          status: { value: 0 },
          type: { value: "opaqueredirect" }
        })
      case "chunks": {
        // A chunked answer with no content-length. Nothing is queued ahead of a read (`highWaterMark: 0`), so the
        // body ends only when the reader asks past its last chunk: a reader that stops at the last chunk cancels it.
        const chunks = fault.chunks
        let sent = 0
        return new Response(
          new ReadableStream({
            pull: (controller) => {
              if (sent < chunks.length) controller.enqueue(chunks[sent++]!)
              else controller.close()
            },
            cancel: () => void cancelled++
          }, { highWaterMark: 0 }),
          { status: 200, headers: fault.headers }
        )
      }
      case undefined:
        return globalThis.fetch(input, init)
    }
  }
  const tracer = Tracer.make({
    span(spanOptions) {
      const span = new Tracer.NativeSpan(spanOptions)
      spans.push(span)
      return span
    }
  })
  const recorder = Logger.make(({ message, logLevel, fiber }) => {
    logs.push({ message, level: logLevel, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } })
  })
  const program = ShapeProxy.make({ url: ELECTRIC_URL, shape: { table: "items" }, ...options }).pipe(
    // The host's own fetch options, set below the proxy as a host's layer would: the proxy keeps them.
    hostInit === undefined ? (self) => self : Effect.provideService(FetchHttpClient.RequestInit, hostInit),
    Effect.provide(Layer.mergeAll(FetchHttpClient.layer, Logger.layer([recorder]))),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.provideService(Metric.MetricRegistry, registry)
  )
  const serve = HttpEffect.toWebHandler(program)
  const handler = async (request: Request) => {
    const response = await serve(request)
    if (options.rowAccess && response.status === 200) {
      expect(rowsIn(await response.clone().arrayBuffer())).toBeDefined()
    }
    return response
  }
  return {
    upstream,
    upstreamHeaders,
    upstreamInits,
    logs,
    spans,
    held: () => held,
    /** How many upstream bodies the proxy cancelled. */
    cancelled: () => cancelled,
    fault: (next: Fault | undefined) => {
      fault = next
    },
    request: (search: string, init?: RequestInit) => handler(new Request(`http://app.test/api/shape${search}`, init)),
    /** The handler given a request target as a server hands it over, which need not parse as a URL. */
    target: (url: string) =>
      Effect.runPromise(
        Effect.provideService(
          program,
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("http://app.test/api/shape")).modify({ url })
        )
      ),
    /** The route as a browser's `fetch` reaches it, for an Electric client. */
    fetch: (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)),
    /** The handler as a host runs it, in a fiber the host interrupts when the browser goes away. */
    fork: (search: string) =>
      Effect.runFork(
        Effect.provideService(
          program,
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request(`http://app.test/api/shape${search}`))
        )
      ),
    count: (metric: Metric.Counter<number>, attributes: Record<string, string>) =>
      Effect.runSync(
        Metric.value(Metric.withAttributes(metric, attributes)).pipe(
          Effect.provideService(Metric.MetricRegistry, registry)
        )
      ).count,
    line: () => logs.at(-1),
    /** The proxy's own span: the server span, not the HTTP client's. */
    span: () => spans.find(({ kind }) => kind === "server")!
  }
}

const until = (assertion: () => void) => vi.waitFor(assertion, { timeout: 5_000, interval: 10 })

describe("refusals: no Electric needed", () => {
  test.each(
    [
      [
        "sse_refused",
        {
          rowAccess: {
            keyColumns: ["id"],
            allows: (): boolean => true
          }
        },
        "?live_sse=true",
        undefined,
        "5"
      ],
      [
        "shape_refused",
        { shape: Effect.fail(new ShapeProxy.Refused({ status: 503, retryAfter: 17 })) },
        "",
        undefined,
        "17"
      ],
      ["electric_unavailable", {}, "", 401, "5"],
      ["electric_503", {}, "", 503, "5"],
      [
        "validate_failed",
        {
          rowAccess: {
            keyColumns: ["id"],
            allows: (): boolean => true,
            validate: Effect.fail(new ShapeProxy.Refused({ status: 503 }))
          }
        },
        "",
        200,
        "1"
      ],
      [
        "validate_superseded",
        { rowAccess: { keyColumns: ["id"], allows: (): boolean => true, validate: Effect.succeed(false) } },
        "",
        200,
        "1"
      ]
    ] as const
  )("503 records %s in its log and both counters", async (reason, options, search, status, retryAfter) => {
    const h = harness(options)
    if (status !== undefined) h.fault(status === 200 ? { _tag: "answer", headers: {} } : { _tag: "empty", status })
    const response = await h.request(search)
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe(retryAfter)
    await response.text()
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()?.annotations).toMatchObject({ reason, correlationId: response.headers.get("x-request-id") })
    expect(h.count(ShapeProxy.defaultMetric, { status: "503", live: "false", reason })).toBe(1)
    expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "5xx", reason })).toBe(1)
    expect(JSON.stringify(h.logs)).not.toContain(ELECTRIC_URL)
  })

  test.each(
    [
      ["invalid JSON", "not JSON", ["id"]],
      ["an object instead of a batch", "{}", ["id"]],
      ["no declared keys", "[]", []],
      ["a null message", "[null]", ["id"]],
      ["a nested batch", "[[{\"value\":{\"id\":\"a\",\"text\":\"SENTINEL\"}}]]", ["id"]],
      ["a primitive message", "[1]", ["id"]],
      ["a null value", "[{\"value\":null}]", ["id"]],
      ["a primitive value", "[{\"value\":1}]", ["id"]],
      ["a missing key", "[{\"value\":{\"text\":\"SENTINEL\"}}]", ["id"]],
      ["no change key", JSON.stringify([{ headers: { operation: "delete" }, value: { id: "a" } }]), ["id"]],
      [
        "a delete with only old_value",
        JSON.stringify([{
          key: "k5",
          headers: { operation: "delete" },
          old_value: { id: "a" }
        }]),
        ["id"]
      ],
      [
        "an update missing id",
        JSON.stringify([{
          key: "k5",
          headers: { operation: "update" },
          value: { text: "partial" }
        }]),
        ["id"]
      ]
    ] as const
  )("a faulty upstream with %s never publishes protected rows or a cursor", async (_, body, keyColumns) => {
    let authorized = 0
    const h = harness({
      rowAccess: {
        keyColumns,
        allows: () => {
          authorized++
          return true
        }
      }
    })
    h.fault({ _tag: "answer", headers: { "electric-offset": "123_0" }, body })
    const response = await h.request("")
    expect(response.status).toBe(502)
    expect(authorized).toBe(0)
    expect(response.headers.get("electric-offset")).toBeNull()
    expect(await response.text()).toBe("")
    expect(h.line()?.annotations).toMatchObject({ status: 502, outcome: "failed", bytes: 0 })
    expect(JSON.stringify(h.logs)).not.toContain("SENTINEL")
  })

  test("a guarded delete retains its wire key and only the declared primary key columns", async () => {
    const h = harness({ rowAccess: { keyColumns: ["id"], allows: () => false } })
    h.fault({
      _tag: "answer",
      headers: {},
      body: JSON.stringify([
        { key: "k", headers: { operation: "delete" }, value: { id: "☕", text: "SENTINEL" } },
        { key: "b", headers: { operation: "insert" }, value: { id: "b", text: "SENTINEL" } },
        { headers: { event: "move-out", patterns: [{ pos: 0, value: "a" }] } },
        { headers: { control: "up-to-date" } }
      ])
    })
    const response = await h.request("")
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    const body = await response.text()
    expect(JSON.parse(body)).toEqual([
      { key: "k", headers: { operation: "delete" }, value: { id: "☕" } },
      { headers: { event: "move-out", patterns: [{ pos: 0, value: "a" }] } },
      { headers: { control: "up-to-date" } }
    ])
    expect(rowsIn(body)).toBe(1)
    expect(h.line()?.annotations).toMatchObject({ status: 200, bytes: new TextEncoder().encode(body).byteLength })
    expect(JSON.stringify(h.logs)).not.toContain("SENTINEL")
  })

  test("a bodyless upstream answer preserves its status and completes once with zero bytes", async () => {
    for (const status of [200, 204, 205, 304, 503]) {
      const h = harness()
      h.fault({ _tag: "empty", status })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("5")
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      expect((await response.arrayBuffer()).byteLength).toBe(0)
      await until(() => expect(h.logs).toHaveLength(1))
      expect(h.line()?.annotations).toMatchObject({ status, bytes: 0, outcome: "complete" })
      expect(h.line()?.annotations["reason"]).toBe(status === 503 ? "electric_503" : undefined)
      expect(
        h.count(ShapeProxy.defaultMetric, {
          status: String(status),
          live: "false",
          ...(status === 503 ? { reason: "electric_503" } : {})
        })
      ).toBe(1)
    }
  })

  test.each([204, 205, 304])(
    "an unexpected bodyless %i upstream response still reconciles and fences authority",
    async (status) => {
      for (const outcome of ["pass", "superseded", "failed"] as const) {
        let snapshots = 0
        const h = harness({
          rowAccess: {
            keyColumns: ["id"],
            allows: () => {
              throw new Error("No payload expected")
            },
            validate: Effect.suspend(() => {
              snapshots++
              return outcome === "failed"
                ? Effect.fail(new ShapeProxy.Refused({ status: 503 }))
                : Effect.succeed(outcome === "pass")
            })
          }
        })
        // Fault injection at the HTTP service boundary: actual Electric may use JSON heartbeats when idle.
        h.fault({ _tag: "empty", status })
        const response = await h.request("?handle=idle&offset=0_0&live=true")
        expect(snapshots).toBe(1)
        expect(response.status).toBe(outcome === "pass" ? status : 503)
        expect(await response.text()).toBe("")
        if (outcome !== "pass") {
          expect(response.headers.get("electric-offset")).toBeNull()
          expect(response.headers.get("retry-after")).toBe("1")
          expect(h.line()?.annotations.reason).toBe(outcome === "failed" ? "validate_failed" : "validate_superseded")
        }
        expect(h.logs).toHaveLength(1)
      }
    }
  )

  // Astra on the 403 wipe: a client now wipes a repository on a shape's 403. Electric refusing the proxy's own credentials
  // is a bad deploy, not a person's refusal, and must never read as one.
  test.each([401, 403])("Electric's own %i reaches the browser as a retryable 503", async (status) => {
    const h = harness()
    h.fault({ _tag: "empty", status })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("5")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect((await response.arrayBuffer()).byteLength).toBe(0)
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()?.annotations).toMatchObject({ status: 503, bytes: 0, outcome: "complete" })
  })

  // Astra on 0d916150: an upstream redirect passed to the browser, whose fetch follows it by default, so a 403 at its
  // target reached the shape client without this guard.
  test.each([301, 302, 303, 307, 308])(
    "an upstream %i is a retryable 503, with nothing for the browser's fetch to follow",
    async (status) => {
      const h = harness()
      h.fault({ _tag: "redirect", status, location: "http://elsewhere.test/v1/shape" })
      // As a browser's fetch would see it, which follows a redirect unless told otherwise.
      const response = await h.fetch("http://app.test/api/shape?offset=-1", { redirect: "manual" })
      expect(response.status).toBe(503)
      expect(response.headers.get("location")).toBeNull()
      expect(response.headers.get("retry-after")).toBe("5")
    }
  )

  // Astra on 0d916150: the 503 for a public shape carried no cache-control.
  test.each([401, 403])("Electric's own %i is a no-store 503 on a public shape, SSE included", async (status) => {
    for (const search of ["?offset=-1", "?offset=-1&live_sse=true", "?offset=-1&experimental_live_sse=true"]) {
      const h = harness({ cache: "public" })
      h.fault({ _tag: "empty", status })
      const response = await h.request(search)
      expect([search, response.status, response.headers.get("cache-control")]).toEqual([
        search,
        503,
        "private, no-store"
      ])
    }
  })

  // Astra on 0d916150: a refused upstream body was left open, and a bad deploy's retries piled them up.
  test.each([401, 403])("the body of Electric's own %i is cancelled, never left open", async (status) => {
    const h = harness()
    h.fault({ _tag: "refuseEndless", status })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(503)
    await until(() => expect(h.cancelled()).toBe(1))
  })

  test("upstream failures carry the proxy's own correlation, never a browser-supplied request id", async () => {
    const h = harness()
    h.fault({ _tag: "down" })
    const ids: Array<string | null> = []
    for (let index = 0; index < 2; index++) {
      const response = await h.request("?offset=-1", { headers: { "x-request-id": "browser-private-value" } })
      expect(response.status).toBe(502)
      const id = response.headers.get("x-request-id")
      expect(id).toMatch(/^[a-f0-9]{16}$/)
      expect(h.upstreamHeaders[index]!.get("x-request-id")).toBe(id)
      expect(h.line()?.annotations.correlationId).toBe(id)
      ids.push(id)
    }
    expect(new Set(ids).size).toBe(2)
    expect(JSON.stringify(h.logs)).not.toContain("browser-private-value")
  })

  test("catch-up records its phase separately from first and live without logging protocol values", async () => {
    const h = harness()
    const response = await h.request("?offset=42_0&handle=private-handle", { method: "POST" })
    expect(response.status).toBe(405)
    expect(h.line()?.annotations).toMatchObject({ phase: "catch-up", live: false, bytes: 0, outcome: "complete" })
    expect(JSON.stringify(h.logs)).not.toContain("private-handle")
    expect(JSON.stringify(h.logs)).not.toContain("42_0")
  })

  test("another method is 405, and Electric is never called", async () => {
    const h = harness()
    const response = await h.request("?offset=-1", { method: "POST" })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
    expect(h.upstream).toEqual([])
    expect(h.line()).toMatchObject({
      message: ["electric.shape"],
      level: "Warn",
      annotations: { status: 405, live: false, phase: "first", bytes: 0, outcome: "complete" }
    })
    expect(h.line()?.annotations).not.toHaveProperty("subset")
  })

  test("a shape the host decides per request: its refusal is answered, recorded, and never reaches Electric", async () => {
    const decide = Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      const who = new URL(request.url, "http://localhost").searchParams.get("who")
      if (who === "stranger") return yield* new ShapeProxy.Refused({ status: 403 })
      if (who === null) return yield* new ShapeProxy.Refused({ status: 401 })
      if (who === "blip") return yield* new ShapeProxy.Refused({ status: 503, retryAfter: 5, upstream: "database" })
      return { table: "items", where: "owner = $1", params: { "1": who } }
    })
    const h = harness({ shape: decide })
    const answers = []
    for (const who of ["", "&who=stranger", "&who=blip"]) {
      const response = await h.request(`?offset=-1&handle=h-1${who}`)
      answers.push({
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        retryAfter: response.headers.get("retry-after"),
        body: await response.text(),
        level: h.line()?.level,
        logged: h.line()?.annotations.status
      })
    }
    expect(answers).toEqual([
      { status: 401, cacheControl: "private, no-store", retryAfter: null, body: "", level: "Warn", logged: 401 },
      { status: 403, cacheControl: "private, no-store", retryAfter: null, body: "", level: "Warn", logged: 403 },
      { status: 503, cacheControl: "private, no-store", retryAfter: "5", body: "", level: "Error", logged: 503 }
    ])
    expect(h.upstream).toEqual([])
    expect(h.logs.map((line) => line.annotations.upstream)).toEqual(["access", "access", "database"])
    expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "4xx" })).toBe(2)
    expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "5xx", reason: "shape_refused" })).toBe(
      1
    )
    expect(new Set(h.logs.map((line) => line.annotations.correlationId)).size).toBe(3)
    expect(h.count(ShapeProxy.defaultMetric, { status: "503", live: "false", reason: "shape_refused" })).toBe(1)
    const servers = h.spans.filter(({ kind }) => kind === "server")
    expect(servers.map(({ attributes }) => attributes.get("http.response.status_code"))).toEqual([401, 403, 503])

    h.fault({ _tag: "down" })
    await h.request("?offset=-1&who=person-1&params%5B1%5D=person-2")
    expect([...h.upstream[0]!.searchParams]).toEqual([
      ["offset", "-1"],
      ["params[1]", "person-1"],
      ["table", "items"],
      ["where", "owner = $1"]
    ])
  })

  test.each(["live_sse", "experimental_live_sse"])(
    "row access refuses every %s opt-in on a public shape using its first value",
    async (key) => {
      for (const value of ["true", "1", "", "TRUE", "true&" + key + "=false", "1&" + key + "=false"]) {
        const h = harness({
          cache: "public",
          rowAccess: { keyColumns: ["id"], allows: () => true }
        })
        h.fault({ _tag: "answer", headers: {} })
        const response = await h.request(`?live=true&${key}=${value}`)
        expect(response.status, value).toBe(503)
        expect(response.headers.get("retry-after")).toBe("5")
        expect(await response.text()).toBe("")
        expect(h.upstream).toEqual([])
        expect(h.logs).toHaveLength(1)
        expect(h.line()?.annotations).toMatchObject({
          status: 503,
          upstream: "access",
          reason: "sse_refused",
          correlationId: response.headers.get("x-request-id")
        })
        expect(h.count(ShapeProxy.defaultMetric, { status: "503", live: "true", reason: "sse_refused" })).toBe(1)
        expect(h.count(ShapeProxy.responses, {
          name: "electric.shape",
          statusClass: "5xx",
          reason: "sse_refused"
        })).toBe(1)
      }
      for (const suffix of ["", `&${key}=false`, `&${key}=true`, `&${key}=1`]) {
        const h = harness({
          cache: "public",
          rowAccess: { keyColumns: ["id"], allows: () => true }
        })
        h.fault({ _tag: "answer", headers: {} })
        const response = await h.request(`?live=true&${key}=false${suffix}`)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual([])
        expect(h.upstream[0]?.searchParams.get(key)).toBe("false")
        expect(h.logs).toHaveLength(1)
      }
    }
  )

  test.each(["allows", "retryIfDenied"])("a defect in %s is one correlated access failure", async (callback) => {
    const defect = (): boolean => {
      throw new Error("CALLBACK_SENTINEL")
    }
    const h = harness({
      rowAccess: {
        keyColumns: ["id"],
        allows: callback === "allows" ? defect : () => false,
        retryIfDenied: defect
      }
    })
    h.fault({
      _tag: "answer",
      headers: { "electric-offset": "10_0" },
      body: JSON.stringify([{ key: "k", headers: { operation: "update" }, value: { id: "a" } }])
    })
    const response = await h.request("")
    expect(response.status).toBe(500)
    expect(response.headers.get("electric-offset")).toBeNull()
    expect(await response.text()).toBe("")
    expect(response.headers.get("x-request-id")).toBe(h.span().spanId)
    expect(h.logs).toHaveLength(1)
    expect(h.line()?.annotations).toMatchObject({ status: 500, upstream: "access", correlationId: h.span().spanId })
    expect(h.count(ShapeProxy.defaultMetric, { status: "500", live: "false" })).toBe(1)
    expect(JSON.stringify(h.logs)).not.toContain("CALLBACK_SENTINEL")
  })

  test.each([200, 204, 205, 304])(
    "a defect validating row access on %i answers a correlated, content-free 500",
    async (status) => {
      for (const cache of ["no-store", "public"] as const) {
        let allowed = 0
        const h = harness({
          cache,
          rowAccess: {
            keyColumns: ["id"],
            allows: () => {
              allowed++
              return true
            },
            validate: Effect.die(new Error("PRIVATE-VALIDATION-CONTENT"))
          }
        })
        h.fault(
          status === 200
            ? {
              _tag: "answer",
              headers: { "electric-offset": "private-cursor", etag: "private-etag" },
              body: JSON.stringify([{ key: "k", headers: { operation: "insert" }, value: { id: "private-row" } }])
            }
            : { _tag: "empty", status }
        )
        const response = await h.request("?offset=-1")
        expect(response.status).toBe(500)
        expect(await response.text()).toBe("")
        expect(response.headers.get("x-request-id")).toMatch(/^[a-f0-9]{16}$/)
        expect(response.headers.get("electric-offset")).toBeNull()
        expect(response.headers.get("etag")).toBeNull()
        expect(allowed).toBe(0)
        expect(h.logs).toHaveLength(1)
        expect(h.line()?.annotations).toMatchObject({
          status: 500,
          upstream: "access",
          statusClass: "5xx",
          correlationId: response.headers.get("x-request-id")
        })
        expect(h.span().attributes.get("http.response.status_code")).toBe(500)
        expect(h.count(ShapeProxy.defaultMetric, { status: "500", live: "false" })).toBe(1)
        expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "5xx" })).toBe(1)
        expect(JSON.stringify(h.logs)).not.toMatch(/PRIVATE-VALIDATION-CONTENT|private-cursor|private-row|private-etag/)
      }
    }
  )

  test.each(["buffer", "cleanup-defect", 200, 204, 205, 304] as const)(
    "abandoning row access during %s records exactly one access abort",
    async (stage) => {
      let validating = false
      let allowed = 0
      const h = harness({
        rowAccess: {
          keyColumns: ["id"],
          allows: () => {
            allowed++
            return true
          },
          validate: Effect.suspend(() => {
            validating = true
            return Effect.never
          }).pipe(Effect.ensuring(
            stage === "cleanup-defect" ? Effect.die(new Error("PRIVATE-CLEANUP-CONTENT")) : Effect.void
          ))
        }
      })
      h.fault(
        stage === "buffer" ?
          { _tag: "endlessBody" }
          : stage === 200 || stage === "cleanup-defect" ?
          { _tag: "answer", headers: {}, body: "[{\"value\":{\"id\":\"private-row\"}}]" }
          : { _tag: "empty", status: stage }
      )
      const fiber = h.fork("?offset=-1&live=true")
      try {
        await until(() => expect(stage === "buffer" ? h.held() > 0 : validating).toBe(true))
      } finally {
        await Effect.runPromise(Fiber.interrupt(fiber))
      }
      expect(allowed).toBe(0)
      expect(validating).toBe(stage !== "buffer")
      expect(h.logs).toHaveLength(1)
      expect(h.line()?.annotations).toMatchObject({
        status: 499,
        upstream: "access",
        outcome: "aborted",
        statusClass: "4xx"
      })
      expect(h.line()?.annotations.correlationId).toBe(h.span().spanId)
      expect(h.span().attributes.get("http.response.status_code")).toBe(499)
      expect(h.count(ShapeProxy.defaultMetric, { status: "499", live: "true" })).toBe(1)
      expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "4xx" })).toBe(1)
      expect(JSON.stringify(h.logs)).not.toMatch(/private-row|PRIVATE-CLEANUP-CONTENT/)
    }
  )

  test("a defect deciding a shape answers 500 with one content-free record", async () => {
    const h = harness({ shape: Effect.die(new Error("PRIVATE-DECISION-CONTENT")) })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(500)
    expect(h.upstream).toEqual([])
    expect(h.logs).toHaveLength(1)
    expect(h.line()?.annotations).toMatchObject({ status: 500, upstream: "access", statusClass: "5xx" })
    expect(JSON.stringify(h.logs)).not.toContain("PRIVATE-DECISION-CONTENT")
    expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "5xx" })).toBe(1)
  })

  test("abandoning a shape decision records exactly one abort without contacting Electric", async () => {
    const h = harness({ shape: Effect.never })
    const fiber = h.fork("?offset=-1")
    await vi.waitFor(() => expect(h.spans.some((span) => span.kind === "server")).toBe(true))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(h.logs).toHaveLength(1)
    expect(h.line()?.annotations).toMatchObject({ status: 499, upstream: "access", outcome: "aborted" })
    expect(h.upstream).toEqual([])
  })

  test("a refusal is never kept, even on a public shape", async () => {
    const h = harness({ cache: "public", shape: Effect.fail(new ShapeProxy.Refused({ status: 401 })) })
    expect((await h.request("?offset=-1")).headers.get("cache-control")).toBe("private, no-store")
  })
})

describe("faults: no Electric needed", () => {
  test("502 when Electric can't be reached, recorded at Error", async () => {
    const h = harness()
    h.fault({ _tag: "down" })
    const response = await h.request("?offset=-1&live=true")
    expect(response.status).toBe(502)
    expect(h.line()).toMatchObject({
      level: "Error",
      annotations: { status: 502, live: true, phase: "live", bytes: 0, outcome: "complete" }
    })
    expect(h.span().attributes.get("http.response.status_code")).toBe(502)
    expect(h.count(ShapeProxy.defaultMetric, { status: "502", live: "true" })).toBe(1)
  })

  test("a subset request's parameters are dropped like any other, never forwarded, and recorded nowhere", async () => {
    const h = harness()
    h.fault({ _tag: "down" })
    const subset = {
      subset__where: "lower(\"position\") = $1",
      subset__params: "{\"1\":\"x\"}",
      subset__order_by: "\"text\" DESC",
      subset__limit: "1000",
      subset__offset: "10",
      subset__where_expr: "{}",
      subset__order_by_expr: "[]"
    }
    const response = await h.request(`?${new URLSearchParams({ offset: "-1", ...subset, handle: "h-1" })}`)
    expect(response.status).toBe(502)
    expect([...h.upstream[0]!.searchParams]).toEqual([["handle", "h-1"], ["offset", "-1"], ["table", "items"]])
    expect(h.line()?.annotations).toEqual({
      status: 502,
      route: "electric.shape",
      upstream: "electric",
      correlationId: response.headers.get("x-request-id"),
      statusClass: "5xx",
      live: false,
      phase: "first",
      durationMs: expect.any(Number),
      bytes: 0,
      outcome: "complete"
    })
    expect(Object.fromEntries(h.span().attributes)).toEqual({
      "http.response.status_code": 502,
      "electric.shape.live": false,
      "electric.shape.phase": "first",
      route: "electric.shape",
      upstream: "electric",
      correlationId: response.headers.get("x-request-id")
    })
    expect(JSON.stringify(h.logs)).not.toContain("lower")
  })

  test("a browser that leaves before Electric answers is recorded once as 499, aborted, at Info", async () => {
    const h = harness()
    h.fault({ _tag: "hold" })
    const fiber = h.fork("?offset=-1&live=true")
    await until(() => expect(h.held()).toBe(1))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(h.logs).toHaveLength(1)
    expect(h.line()).toMatchObject({ level: "Info", annotations: { status: 499, live: true, outcome: "aborted" } })
  })

  test("a secret sent as a bearer token is in no URL, log line or span: only in the authorization header", async () => {
    const sentinel = "electric-secret-sentinel-7f3a"
    const h = harness({ secret: Redacted.make(sentinel), secretAs: "bearer", sourceId: "source-1" })
    h.fault({ _tag: "down" })
    await h.request(`?offset=-1&secret=${sentinel}x`)
    expect([...h.upstream[0]!.searchParams]).toEqual([["offset", "-1"], ["source_id", "source-1"], ["table", "items"]])
    expect(h.upstreamHeaders[0]!.get("authorization")).toBe(`Bearer ${sentinel}`)
    expect(JSON.stringify(h.logs)).not.toContain(sentinel)
    expect(h.spans.length).toBeGreaterThan(1)
    for (const span of h.spans) expect(JSON.stringify([...span.attributes])).not.toContain(sentinel)
  })

  test("a secret sent as a parameter, the default, sends no authorization header", async () => {
    const h = harness({ secret: Redacted.make("s") })
    h.fault({ _tag: "down" })
    await h.request("?offset=-1")
    expect(h.upstream[0]!.searchParams.get("secret")).toBe("s")
    expect(h.upstreamHeaders[0]!.get("authorization")).toBeNull()
  })

  test("a body that breaks off is recorded at Error as failed, with the bytes sent", async () => {
    const h = harness()
    h.fault({ _tag: "breakBody" })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(200)
    await response.text().catch(() => null)
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()).toMatchObject({
      level: "Error",
      annotations: { status: 200, outcome: "failed", bytes: "[{\"partial\"".length }
    })
  })

  // Neon on 5a9bc05b: the proxy refused a 3xx it was handed, but never told fetch not to follow one, so with the
  // default transport the secret went on to the redirect's target and that target's answer came back as Electric's.
  test("Electric is called with redirect: manual, so a 302 is a 503 and its Location is never requested", async () => {
    const sentinel = "electric-secret-sentinel-2c1d"
    const h = harness({ secret: Redacted.make(sentinel), secretAs: "bearer" })
    h.fault({ _tag: "redirect", status: 302, location: "http://elsewhere.test/v1/shape" })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(503)
    expect(response.headers.get("location")).toBeNull()
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(h.upstreamInits).toHaveLength(1)
    expect(h.upstreamInits[0]?.redirect).toBe("manual")
    expect(h.upstream.map(({ host }) => host)).toEqual([new URL(ELECTRIC_URL).host])
    expect(h.line()?.annotations).toMatchObject({ status: 503, upstream: "electric", reason: "electric_unavailable" })
  })

  test("the host's own fetch options are kept, except that a redirect is never followed", async () => {
    const h = harness({}, { redirect: "follow", credentials: "omit", keepalive: true })
    h.fault({ _tag: "down" })
    await h.request("?offset=-1")
    expect(h.upstreamInits[0]).toMatchObject({ redirect: "manual", credentials: "omit", keepalive: true })
  })

  test("an opaque redirect, the status 0 a browser's fetch gives one it did not follow, is a no-store 503", async () => {
    const h = harness({ rowAccess: { keyColumns: ["id"], allows: () => true } })
    h.fault({ _tag: "opaqueRedirect" })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("5")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(await response.text()).toBe("")
    expect(h.line()?.annotations).toMatchObject({ status: 503, upstream: "electric", reason: "electric_unavailable" })
  })

  test("a browser that stops reading mid-body is recorded at Info as aborted", async () => {
    const h = harness()
    h.fault({ _tag: "endlessBody" })
    const response = await h.request("?offset=-1")
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()).toMatchObject({ level: "Info", annotations: { status: 200, outcome: "aborted", bytes: 1 } })
  })
})

describe("caching: no Electric needed", () => {
  // The cache headers Electric 1.8.1 sends with a shape's first response, plus the CDN ones a host's Electric may add.
  const electric = {
    "content-type": "application/json",
    "cache-control": "public, max-age=604800, s-maxage=3600, stale-while-revalidate=2629746",
    etag: "\"h-1:-1:0_0\"",
    "surrogate-control": "max-age=3600",
    "cdn-cache-control": "max-age=3600",
    "electric-handle": "h-1",
    "electric-offset": "0_0"
  }
  const cacheHeaders = (response: Response) =>
    Object.fromEntries(
      ["cache-control", "etag", "surrogate-control", "cdn-cache-control"].map((name) => [
        name,
        response.headers.get(name)
      ])
    )

  test("by default no browser or CDN keeps a response: Electric's cache headers become private, no-store", async () => {
    const h = harness()
    h.fault({ _tag: "answer", headers: electric })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(200)
    expect(cacheHeaders(response)).toEqual({
      "cache-control": "private, no-store",
      etag: null,
      "surrogate-control": null,
      "cdn-cache-control": null
    })
    expect(response.headers.get("electric-handle")).toBe("h-1")
    expect(response.headers.get("electric-offset")).toBe("0_0")
    expect(await response.text()).toBe("[]")
  })

  test("the proxy's own 405 and 502 aren't kept either", async () => {
    const h = harness({ cache: "no-store" })
    expect((await h.request("?offset=-1", { method: "POST" })).headers.get("cache-control")).toBe("private, no-store")
    h.fault({ _tag: "down" })
    expect((await h.request("?offset=-1")).headers.get("cache-control")).toBe("private, no-store")
  })

  test("a public shape, opted in, passes Electric's cache headers through", async () => {
    const h = harness({ cache: "public" })
    h.fault({ _tag: "answer", headers: electric })
    const response = await h.request("?offset=-1")
    expect(cacheHeaders(response)).toEqual({
      "cache-control": electric["cache-control"],
      etag: electric.etag,
      "surrogate-control": electric["surrogate-control"],
      "cdn-cache-control": electric["cdn-cache-control"]
    })
    expect((await h.request("?offset=-1", { method: "POST" })).headers.get("cache-control")).toBeNull()
  })
})

describe.skipIf(!electricUp)("through Electric", () => {
  test.each(["live_sse", "experimental_live_sse"])(
    "a protected shape rejects %s, including duplicate and malformed opt-ins, before Electric",
    async (flag) => {
      for (const options of [{}, { cache: "no-store" as const }, { shape: Effect.succeed({ table: "items" }) }]) {
        for (const query of [`${flag}=true`, `${flag}=true&${flag}=false`, `${flag}=`, `${flag}=1`]) {
          const h = harness(options)
          const response = await h.request(`?offset=-1&live=true&${query}`)
          expect(response.status).toBe(400)
          expect(await response.text()).toBe("")
          expect(response.headers.get("cache-control")).toBe("private, no-store")
          expect(h.upstream).toEqual([])
          expect(h.line()).toMatchObject({ level: "Warn", annotations: { status: 400, upstream: "proxy", bytes: 0 } })
          expect(h.count(ShapeProxy.defaultMetric, { status: "400", live: "true" })).toBe(1)
          expect(h.span().attributes.get("http.response.status_code")).toBe(400)
        }
      }
    }
  )

  test("forwards only the protocol parameters, the first of each, with the host's shape, its columns, and credentials, sorted by name", async () => {
    const secret = "electric-secret-4b2d"
    const h = harness({
      secret: Redacted.make(secret),
      sourceId: "source-1",
      shape: { table: "items", where: "\"position\" > $1", params: { "1": "0" }, columns: ["id", "position"] }
    })
    const response = await h.request(
      "?table=users&offset=-1&where=true&handle=h-1&offset=0_0&live=false&cursor=7&live_sse=false" +
        "&experimental_live_sse=false&expired_handle=h-0&log=full&cache-buster=b&columns=text&replica=full" +
        "&params%5B1%5D=x&secret=stolen&source_id=mine&subset__where_expr=%7B%7D&subset__order_by_expr=%5B%5D"
    )
    expect([...h.upstream[0]!.searchParams]).toEqual([
      ["cache-buster", "b"],
      ["columns", "id,position"],
      ["cursor", "7"],
      ["experimental_live_sse", "false"],
      ["expired_handle", "h-0"],
      ["handle", "h-1"],
      ["live", "false"],
      ["live_sse", "false"],
      ["log", "full"],
      ["offset", "-1"],
      ["params[1]", "0"],
      ["secret", secret],
      ["source_id", "source-1"],
      ["table", "items"],
      ["where", "\"position\" > $1"]
    ])
    expect(`${h.upstream[0]!.origin}${h.upstream[0]!.pathname}`).toBe(`${ELECTRIC_URL}/v1/shape`)
    const received = await response.arrayBuffer()
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()?.annotations.bytes).toBe(received.byteLength)
    expect(JSON.stringify(h.logs)).not.toContain(secret)
    for (const span of h.spans) expect(JSON.stringify([...span.attributes])).not.toContain(secret)
    expect(h.spans.find(({ kind }) => kind === "client")?.attributes.get("url.full")).toContain("secret=REDACTED")
  })

  test("streams Electric's 4xx back, recorded at Warn, under the host's own name and counter", async () => {
    const metric = Metric.counter("app_shape_requests", { incremental: true })
    const h = harness({ shape: { table: "no_such_schema.items" }, name: "app.shape", metric })
    const response = await h.request("?offset=-1")
    expect(response.status).toBe(400)
    const body = await response.text()
    await until(() => expect(h.logs).toHaveLength(1))
    expect(h.line()).toMatchObject({
      message: ["app.shape"],
      level: "Warn",
      annotations: { status: 400, live: false, outcome: "complete", bytes: new TextEncoder().encode(body).byteLength }
    })
    expect(h.span()).toMatchObject({ name: "app.shape", kind: "server" })
    expect(h.count(metric, { status: "400", live: "false" })).toBe(1)
  })

  describe.skipIf(!postgresUp)("over a real table", () => {
    const schema = TestSchemas.schemaName("test_proxy")
    const table = `${schema}.items`
    const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.runPromise(effect.pipe(Effect.provide(postgres)))

    beforeAll(() =>
      run(Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`create schema ${schema}`)
        yield* sql.unsafe(`create table ${table} (id text primary key, position bigint not null)`)
        yield* sql.unsafe(`insert into ${table} values ('a', 1), ('b', 2), ('c', 3), ('d', 4)`)
      }))
    )
    afterAll(() => run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`drop schema ${schema} cascade`))))

    test("a full shape request passes Electric's response through, without encoding, length or CORS headers", async () => {
      const h = harness({ shape: { table } })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(200)
      expect(response.headers.get("electric-handle")).toEqual(expect.any(String))
      for (const name of ["content-encoding", "content-length", "access-control-allow-origin"]) {
        expect(response.headers.get(name)).toBeNull()
      }
      const body = await response.text()
      expect(JSON.parse(body).filter((message: { key?: string }) => message.key !== undefined)).toHaveLength(4)
      await until(() => expect(h.logs).toHaveLength(1))
      expect(h.line()).toMatchObject({
        message: ["electric.shape"],
        level: "Info",
        annotations: {
          status: 200,
          live: false,
          outcome: "complete",
          bytes: new TextEncoder().encode(body).byteLength,
          durationMs: expect.any(Number)
        }
      })
      expect(h.count(ShapeProxy.defaultMetric, { status: "200", live: "false" })).toBe(1)
    })

    test.each([false, true])("denied values preserve their original cursor when replay=%s", async (replay) => {
      let decisions = 0
      const h = harness({
        shape: { table },
        rowAccess: {
          keyColumns: ["id"],
          allows: () => false,
          retryIfDenied: () => {
            decisions++
            return replay
          }
        }
      })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(replay ? 503 : 200)
      expect(decisions).toBe(4)
      if (replay) {
        expect(response.headers.get("electric-offset")).toBeNull()
        expect(response.headers.get("electric-handle")).toBeNull()
        expect(await response.text()).toBe("")
        expect(h.line()?.annotations).toMatchObject({
          upstream: "access",
          outcome: "superseded",
          reason: "replay_required",
          correlationId: response.headers.get("x-request-id")
        })
        expect(h.count(ShapeProxy.defaultMetric, { status: "503", live: "false", reason: "replay_required" })).toBe(1)
        expect(h.count(ShapeProxy.responses, { name: "electric.shape", statusClass: "5xx", reason: "replay_required" }))
          .toBe(1)
      } else {
        expect(response.headers.get("electric-offset")).not.toBeNull()
        expect((await response.json() as Array<{ value?: unknown }>).filter((row) => row.value)).toEqual([])
      }
    })

    test.each(["pass", "superseded", "failed"] as const)(
      "a real idle live poll validates once before answering %s",
      async (outcome) => {
        const initial = harness({ shape: { table } })
        let cursor = new URLSearchParams({ offset: "-1" })
        for (;;) {
          const response = await initial.request(`?${cursor}`)
          expect(response.status).toBe(200)
          cursor = new URLSearchParams({
            handle: response.headers.get("electric-handle")!,
            offset: response.headers.get("electric-offset")!
          })
          const rows = await response.json() as Array<{ headers?: { control?: string } }>
          if (rows.some((row) => row.headers?.control === "up-to-date")) break
        }
        let snapshots = 0
        const h = harness({
          shape: { table },
          rowAccess: {
            keyColumns: ["id"],
            allows: () => {
              throw new Error("An idle response has no payload to authorize")
            },
            validate: Effect.suspend(() => {
              snapshots++
              return outcome === "failed"
                ? Effect.fail(new ShapeProxy.Refused({ status: 503 }))
                : Effect.succeed(outcome === "pass")
            })
          }
        })
        const response = await h.request(`?${cursor}&live=true`)
        expect(snapshots).toBe(1)
        if (outcome === "pass") {
          expect([200, 204]).toContain(response.status)
          if (response.status === 200) {
            expect((await response.json() as Array<{ value?: unknown }>).filter((row) => row.value)).toEqual([])
          } else expect(await response.text()).toBe("")
        } else {
          expect(response.status).toBe(503)
          expect(await response.text()).toBe("")
          expect(response.headers.get("electric-offset")).toBeNull()
          expect(response.headers.get("retry-after")).toBe("1")
          expect(h.line()?.annotations).toMatchObject({
            reason: outcome === "failed" ? "validate_failed" : "validate_superseded",
            correlationId: response.headers.get("x-request-id")
          })
        }
        expect(h.logs).toHaveLength(1)
      }
    )

    test("row access takes one buffered snapshot before evaluating emitted values", async () => {
      let snapshots = 0
      let ready = false
      const h = harness({
        shape: { table },
        rowAccess: {
          keyColumns: ["id"],
          validate: Effect.sync(() => {
            snapshots++
            ready = true
            return true
          }),
          allows: () => ready
        }
      })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(200)
      expect((await response.json() as Array<{ value?: unknown }>).filter((message) => message.value)).toHaveLength(4)
      expect(snapshots).toBe(1)
    })

    test.each(["changed", "unavailable", "stable"] as const)(
      "row access %s is checked before publishing an Electric cursor",
      async (outcome) => {
        let stable = outcome === "stable"
        const h = harness({
          shape: { table },
          cache: "public",
          rowAccess: {
            keyColumns: ["id"],
            allows: () => true,
            validate: Effect.suspend(() =>
              stable ? Effect.succeed(true) : outcome === "unavailable"
                ? Effect.fail(new ShapeProxy.Refused({ status: 503 })) :
                Effect.succeed(false)
            )
          }
        })
        const response = await h.request("?offset=-1")
        expect(response.status).toBe(stable ? 200 : 503)
        if (!stable) {
          for (const header of ["electric-handle", "electric-offset", "electric-cursor", "etag"]) {
            expect(response.headers.get(header)).toBeNull()
          }
          expect(response.headers.get("retry-after")).toBe("1")
          expect(response.headers.get("cache-control")).toBe("private, no-store")
          expect(await response.text()).toBe("")
          expect(h.line()?.annotations).toMatchObject({
            status: 503,
            upstream: "access",
            bytes: 0,
            outcome: outcome === "changed" ? "superseded" : "failed"
          })
          stable = true
          const replay = await h.request("?offset=-1")
          expect(replay.status).toBe(200)
          expect((await replay.json() as Array<{ value?: unknown }>).filter((message) => message.value)).toHaveLength(4)
        } else {
          expect(response.headers.get("electric-offset")).not.toBeNull()
          expect(response.headers.get("electric-handle")).not.toBeNull()
          // Electric marks this answer `public` with an `etag`; a row-filtered body is never kept, opted in or not.
          expect(response.headers.get("cache-control")).toBe("private, no-store")
          expect(response.headers.get("etag")).toBeNull()
          expect((await response.json() as Array<{ value?: unknown }>).filter((message) => message.value)).toHaveLength(
            4
          )
        }
      }
    )

    test("a public shape, opted in, keeps Electric's own caching", async () => {
      const h = harness({ shape: { table }, cache: "public" })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toMatch(/^public, max-age=\d+/)
      expect(response.headers.get("etag")).toEqual(expect.any(String))
      await response.text()
    })

    test("an explicitly public shape can still open SSE", async () => {
      const h = harness({ shape: { table }, cache: "public" })
      const snapshot = await h.request("?offset=-1")
      expect(snapshot.status).toBe(200)
      await snapshot.text()
      const response = await h.request(
        `?live=true&live_sse=true&handle=${snapshot.headers.get("electric-handle")}` +
          `&offset=${snapshot.headers.get("electric-offset")}`
      )
      try {
        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).toContain("text/event-stream")
        expect(h.upstream.at(-1)?.searchParams.get("live_sse")).toBe("true")
      } finally {
        await response.body?.cancel()
      }
    })

    test("an Electric client follows a no-store shape through the proxy: its rows, then a live insert", async () => {
      const h = harness({ shape: { table } })
      const cacheControl: Array<string | null> = []
      const aborted = new AbortController()
      const stream = new ShapeStream({
        url: "http://app.test/api/shape",
        signal: aborted.signal,
        fetchClient: async (input, init) => {
          const response = await h.fetch(input, init)
          cacheControl.push(response.headers.get("cache-control"))
          return response
        }
      })
      const ids = new Set<unknown>()
      let upToDate = false
      const unsubscribe = stream.subscribe((messages) => {
        for (const message of messages) {
          if (isChangeMessage(message)) ids.add(message.value.id)
          else if (message.headers.control === "up-to-date") upToDate = true
        }
      })
      try {
        await until(() => expect(upToDate).toBe(true))
        expect([...ids].sort()).toEqual(["a", "b", "c", "d"])
        await run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`insert into ${table} values ('e', 5)`)))
        await until(() => expect(ids).toContain("e"))
        expect(h.upstream.some((url) => url.searchParams.get("live") === "true")).toBe(true)
        expect(h.upstream.at(-1)?.searchParams.get("handle")).toEqual(expect.any(String))
        expect(cacheControl.length).toBeGreaterThan(1)
        expect(new Set(cacheControl)).toEqual(new Set(["private, no-store"]))
      } finally {
        unsubscribe()
        aborted.abort()
      }
    })
  })
})

describe("row access fails closed: no Electric needed", () => {
  // What Electric, or a cache between it and the proxy, sends to let a browser or CDN keep or revalidate an answer.
  const kept = {
    "cache-control": "public, max-age=604800, s-maxage=3600, stale-while-revalidate=2629746",
    etag: "\"h-1:0_0:0_1\"",
    "last-modified": "Mon, 23 Nov 2026 00:00:00 GMT",
    age: "12",
    expires: "Mon, 30 Nov 2026 00:00:00 GMT",
    "surrogate-control": "max-age=3600",
    "cdn-cache-control": "max-age=3600"
  }
  const cursor = { "electric-handle": "h-1", "electric-offset": "0_1", "electric-cursor": "77" }

  test.each([200, 204, 205, 304])(
    "a guarded shape opted in as public is never kept: a %i is private, no-store with no validator",
    async (status) => {
      const h = harness({ cache: "public", rowAccess: { keyColumns: ["id"], allows: () => true } })
      const body = JSON.stringify([{ key: "a", value: { id: "a" }, headers: { operation: "insert" } }])
      h.fault({
        _tag: "answer",
        status,
        headers: { "content-type": "application/json", ...kept, ...cursor },
        body
      })
      const response = await h.request("?handle=h-1&offset=0_0&live=true")
      expect(response.status).toBe(status)
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      for (const name of Object.keys(kept).slice(1)) expect([name, response.headers.get(name)]).toEqual([name, null])
      for (const [name, value] of Object.entries(cursor)) expect(response.headers.get(name)).toBe(value)
      expect(await response.text()).toBe(status === 200 ? body : "")
    }
  )

  test("a guarded shape opted in as public keeps none of the proxy's own answers either", async () => {
    const h = harness({ cache: "public", rowAccess: { keyColumns: ["id"], allows: () => true } })
    expect((await h.request("", { method: "POST" })).headers.get("cache-control")).toBe("private, no-store")
    h.fault({ _tag: "down" })
    expect((await h.request("")).headers.get("cache-control")).toBe("private, no-store")
    // Electric's own error body carries no rows and streams back, without its caching headers.
    h.fault({ _tag: "answer", status: 409, headers: { ...kept, ...cursor }, body: "[{\"headers\":{}}]" })
    const refetch = await h.request("")
    expect(refetch.status).toBe(409)
    expect(refetch.headers.get("cache-control")).toBe("private, no-store")
    expect(refetch.headers.get("etag")).toBeNull()
    expect(await refetch.text()).toBe("[{\"headers\":{}}]")
  })

  test.each([201, 202, 203, 206, 226])(
    "a guarded request answered %i is a bodyless 502: no row, cursor or validator leaves unchecked",
    async (status) => {
      let authorized = 0
      let validated = 0
      const h = harness({
        cache: "public",
        rowAccess: {
          keyColumns: ["id"],
          allows: () => {
            authorized++
            return true
          },
          validate: Effect.sync(() => {
            validated++
            return true
          })
        }
      })
      h.fault({
        _tag: "answer",
        status,
        headers: {
          "content-type": "application/json",
          "content-range": "bytes 0-40/400",
          ...kept,
          ...cursor
        },
        body: JSON.stringify([{ value: { id: "private-row", text: "SENTINEL" } }])
      })
      const response = await h.request("?handle=h-1&offset=0_0")
      expect(response.status).toBe(502)
      expect(await response.text()).toBe("")
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      for (const name of [...Object.keys(kept).slice(1), ...Object.keys(cursor), "content-range"]) {
        expect([name, response.headers.get(name)]).toEqual([name, null])
      }
      // The guard is neither asked nor credited: nothing it could approve is sent.
      expect([authorized, validated]).toEqual([0, 0])
      expect(h.logs).toHaveLength(1)
      expect(h.line()?.annotations).toMatchObject({ status: 502, upstream: "electric", outcome: "failed", bytes: 0 })
      expect(JSON.stringify(h.logs)).not.toContain("SENTINEL")
    }
  )

  describe("a guarded body is bounded before it is decoded", () => {
    test.each(["key", "value", "flush"])("invalid UTF-8 in %s withholds every cursor", async (position) => {
      const h = harness({ rowAccess: { keyColumns: ["id"], allows: () => true } })
      const body = JSON.stringify([{ key: "K", headers: { operation: "insert" }, value: { id: "V" } }])
      const bytes = new TextEncoder().encode(body)
      if (position !== "flush") bytes[body.indexOf(position === "key" ? "K" : "V")] = 0xff
      h.fault({
        _tag: "chunks",
        headers: cursor,
        chunks: position === "flush" ? [bytes, Uint8Array.of(0xc3)] : [bytes]
      })
      const response = await h.request("")
      expect(response.status).toBe(502)
      for (const key of Object.keys(cursor)) expect(response.headers.get(key)).toBeNull()
      expect(await response.text()).toBe("")
      expect(h.line()?.annotations).toMatchObject({ status: 502, upstream: "electric" })
    })

    // Astra on 5a9bc05b: the guard read Electric's whole 200 through `json`, so one oversized catch-up was held, and
    // parsed, before the guard could drop a row of it.
    const encoder = new TextEncoder()
    const rows = JSON.stringify([
      { key: "k1", headers: { operation: "insert" }, value: { id: "a", owner: "me", text: "né�" } },
      { key: "k2", headers: { operation: "insert" }, value: { id: "b", owner: "them", text: "SENTINEL" } },
      { headers: { control: "up-to-date" } }
    ])
    const bytes = encoder.encode(rows)
    // Three chunks, the first split inside the two-byte "é", as a network splits a body wherever it likes.
    const split = bytes.indexOf(0xc3) + 1
    const chunks = [bytes.subarray(0, split), bytes.subarray(split, bytes.length - 5), bytes.subarray(bytes.length - 5)]
    const guarded = (maxGuardedBodyBytes: number | undefined) => {
      const allowed: Array<unknown> = []
      let validated = 0
      const h = harness({
        cache: "public",
        ...(maxGuardedBodyBytes === undefined ? {} : { maxGuardedBodyBytes }),
        rowAccess: {
          keyColumns: ["id"],
          allows: (value) => {
            allowed.push(value["id"])
            return value["owner"] === "me"
          },
          validate: Effect.sync(() => {
            validated++
            return true
          })
        }
      })
      h.fault({ _tag: "chunks", headers: { "content-type": "application/json", ...kept, ...cursor }, chunks })
      return { h, allowed, validated: () => validated }
    }

    test("a chunked body exactly at the limit is filtered as usual", async () => {
      const { h, allowed, validated } = guarded(bytes.byteLength)
      const response = await h.request("?handle=h-1&offset=0_0")
      expect(response.status).toBe(200)
      expect(response.headers.get("content-length")).not.toBe(String(bytes.byteLength))
      for (const [name, value] of Object.entries(cursor)) expect(response.headers.get(name)).toBe(value)
      expect(await response.json()).toEqual([
        { key: "k1", headers: { operation: "insert" }, value: { id: "a", owner: "me", text: "né�" } },
        { headers: { control: "up-to-date" } }
      ])
      expect([allowed, validated(), h.cancelled()]).toEqual([["a", "b"], 1, 0])
    })

    test("a body one byte over the limit is cancelled: a bodyless no-store 502, no cursor, and the guard never asked", async () => {
      const { h, allowed, validated } = guarded(bytes.byteLength - 1)
      const response = await h.request("?handle=h-1&offset=0_0")
      expect(response.status).toBe(502)
      expect(await response.text()).toBe("")
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      for (const name of [...Object.keys(kept).slice(1), ...Object.keys(cursor)]) {
        expect([name, response.headers.get(name)]).toEqual([name, null])
      }
      expect([allowed, validated()]).toEqual([[], 0])
      await until(() => expect(h.cancelled()).toBe(1))
      expect(h.logs).toHaveLength(1)
      expect(h.line()).toMatchObject({
        level: "Error",
        annotations: {
          status: 502,
          upstream: "electric",
          outcome: "failed",
          bytes: 0,
          reason: "guarded_body_too_large"
        }
      })
      expect(JSON.stringify(h.logs)).not.toContain("SENTINEL")
    })

    test("the default limit is 16 MiB, and a limit that is no number admits nothing", async () => {
      expect(ShapeProxy.defaultMaxGuardedBodyBytes).toBe(16 * 1024 * 1024)
      const byDefault = guarded(undefined)
      expect((await byDefault.h.request("")).status).toBe(200)
      const nan = guarded(Number.NaN)
      expect((await nan.h.request("")).status).toBe(502)
      expect(nan.allowed).toEqual([])
    })

    test("a guarded body that breaks off mid-read is a bodyless 502, not a too-large one", async () => {
      const h = harness({ rowAccess: { keyColumns: ["id"], allows: () => true } })
      h.fault({ _tag: "breakBody" })
      const response = await h.request("")
      expect(response.status).toBe(502)
      expect(h.line()?.annotations).not.toHaveProperty("reason")
    })
  })

  test("an unguarded shape still streams a partial answer: the 502 belongs to the guard", async () => {
    const h = harness()
    h.fault({ _tag: "answer", status: 206, headers: cursor, body: "[{\"value\":{\"id\":\"a\"}}]" })
    const response = await h.request("")
    expect(response.status).toBe(206)
    expect(await response.text()).toBe("[{\"value\":{\"id\":\"a\"}}]")
  })

  test("guarded changes and controls pass wire validation without old_value", async () => {
    const seen: Array<Readonly<Record<string, unknown>>> = []
    const h = harness({
      rowAccess: {
        keyColumns: ["id"],
        allows: (value) => {
          seen.push(value)
          return value["owner"] === "me"
        }
      }
    })
    const old_value = { id: "x", owner: "them", text: "OLD_SENTINEL" }
    h.fault({
      _tag: "answer",
      headers: cursor,
      body: JSON.stringify([
        {
          key: "k1",
          headers: { operation: "delete" },
          value: { id: "a", owner: "them", text: "OLD_SENTINEL" },
          old_value
        },
        // The row moved from another owner to this one: its earlier values were never this person's to read.
        { key: "k2", headers: { operation: "update" }, value: { id: "b", owner: "me", text: "new" }, old_value },
        { key: "k3", headers: { operation: "insert" }, value: { id: "c", owner: "me" }, old_value },
        { key: "k4", headers: { operation: "update" }, value: { id: "d", owner: "them" }, old_value },
        { key: "k5", headers: { operation: "update" }, value: { id: "e", owner: "me" } },
        { headers: { control: "up-to-date" }, old_value }
      ])
    })
    const response = await h.request("")
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(JSON.parse(body)).toEqual([
      { key: "k1", headers: { operation: "delete" }, value: { id: "a" } },
      { key: "k2", headers: { operation: "update" }, value: { id: "b", owner: "me", text: "new" } },
      { key: "k3", headers: { operation: "insert" }, value: { id: "c", owner: "me" } },
      { key: "k5", headers: { operation: "update" }, value: { id: "e", owner: "me" } },
      { headers: { control: "up-to-date" } }
    ])
    expect(body).not.toContain("old_value")
    expect(body).not.toContain("OLD_SENTINEL")
    // The guard judges current values only.
    expect(rowsIn(body)).toBe(4)
    expect(seen.map((value) => value["id"])).toEqual(["b", "c", "d", "e"])
    expect(response.headers.get("electric-offset")).toBe("0_1")
  })

  test.each(["http://[", "//[::1", "http://app.test:port/api/shape?offset=-1"])(
    "a request target that is no URL (%s) is a recorded 400, not a defect, and never reaches Electric",
    async (target) => {
      for (const options of [{}, { cache: "public" as const }]) {
        const h = harness(options)
        const response = await h.target(target)
        expect(response.status).toBe(400)
        expect(response.headers["cache-control"]).toBe("private, no-store")
        expect(response.headers["x-request-id"]).toBe(h.span().spanId)
        expect(response.body._tag).toBe("Empty")
        expect(h.upstream).toHaveLength(0)
        expect(h.logs).toHaveLength(1)
        expect(h.line()).toMatchObject({ level: "Warn", annotations: { status: 400, upstream: "proxy", bytes: 0 } })
        expect(h.count(ShapeProxy.defaultMetric, { status: "400", live: "false" })).toBe(1)
      }
    }
  )

  test.each(["answered", "down"] as const)(
    "the predicate and its values reach Electric and no span, error or log: Electric %s",
    async (outcome) => {
      const where = "\"owner\" = $1 and \"note\" <> 'WHERE_SENTINEL'"
      const h = harness({ shape: { table: "items", where, params: { "1": "PARAM_SENTINEL" } } })
      h.fault(outcome === "down" ? { _tag: "down" } : { _tag: "answer", headers: {} })
      const response = await h.request("?offset=-1")
      expect(response.status).toBe(outcome === "down" ? 502 : 200)
      await response.text()
      await until(() => expect(h.logs).toHaveLength(1))
      expect(h.upstream).toHaveLength(1)
      expect(h.upstream[0]!.searchParams.get("where")).toBe(where)
      expect(h.upstream[0]!.searchParams.get("params[1]")).toBe("PARAM_SENTINEL")
      const client = h.spans.find(({ kind }) => kind === "client")!
      expect(client.attributes.get("url.full")).toContain("where=REDACTED")
      expect(client.attributes.get("url.query")).toContain("params%5B1%5D=REDACTED")
      // Everything a tracer or logger could export: attributes, events, and a failed call's error with its request.
      const telemetry = inspect([h.spans, h.logs], { depth: 12, breakLength: Infinity }) +
        JSON.stringify(
          h.spans.map((span) => [[...span.attributes], span.events, span.status]),
          (_, value: unknown) => typeof value === "bigint" ? String(value) : value
        ) +
        JSON.stringify(h.logs)
      expect(client.status._tag).toBe("Ended")
      expect(telemetry).toContain("REDACTED")
      expect(telemetry).not.toContain("WHERE_SENTINEL")
      expect(telemetry).not.toContain("PARAM_SENTINEL")
    }
  )
})

describe("config", () => {
  const read = (env: Record<string, string>, options?: { readonly url?: string }) =>
    Effect.runPromise(
      Effect.provideService(ShapeProxy.config(options), ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env))
        .pipe(
          Effect.result
        )
    )

  test("reads ELECTRIC_URL, ELECTRIC_SECRET as a redacted value, and ELECTRIC_SOURCE_ID", async () => {
    const result = await read({
      ELECTRIC_URL: "https://electric.test",
      ELECTRIC_SECRET: "s",
      ELECTRIC_SOURCE_ID: "src"
    })
    expect(result._tag).toBe("Success")
    const connection = result._tag === "Success" ? result.success : undefined
    expect(connection?.url).toBe("https://electric.test")
    expect(Redacted.isRedacted(connection?.secret)).toBe(true)
    expect(Redacted.value(connection!.secret!)).toBe("s")
    expect(connection?.sourceId).toBe("src")
    expect(connection?.secretAs).toBeUndefined()
  })

  test("reads ELECTRIC_SECRET_AS, parameter or bearer, and refuses anything else", async () => {
    const as = (value: string) => read({ ELECTRIC_URL: "https://electric.test", ELECTRIC_SECRET_AS: value })
    expect(await as("bearer")).toMatchObject({ _tag: "Success", success: { secretAs: "bearer" } })
    expect(await as("parameter")).toMatchObject({ _tag: "Success", success: { secretAs: "parameter" } })
    expect((await as("header"))._tag).toBe("Failure")
  })

  test("falls back to the given url, leaves the credentials out, and needs ELECTRIC_URL without one", async () => {
    expect(await read({}, { url: "http://localhost:30001" })).toMatchObject({
      _tag: "Success",
      success: { url: "http://localhost:30001", secret: undefined, sourceId: undefined }
    })
    expect((await read({}))._tag).toBe("Failure")
  })
})
