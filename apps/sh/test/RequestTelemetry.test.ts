import { HttpServerResponse } from "effect/http"
import { afterEach, expect, it, vi } from "vitest"
import { handleSiteRequest } from "../worker/index.ts"
import { logRequestFailure, logRequestOutcome, requestRoute, observedSiteBody, responseStatus } from "../worker/RequestTelemetry.ts"
const marker = "PRIVATE-CUSTOMER-MARKER"
const id = "fa90899f-18bc-4bc5-8a37-a7f861393277"
afterEach(() => vi.restoreAllMocks())
it("never serializes exception text, names, nested causes or concrete route components", () => {
  const lines: string[] = []
  vi.spyOn(console, "error").mockImplementation(line => { lines.push(String(line)) })
  const error = new Error(marker, { cause: new Error(marker) })
  error.name = marker
  for (const cause of [error, { nested: error, toString() { throw error } }, marker]) {
    logRequestFailure("sh_api", id, marker, `/api/repos/${marker}/${marker}`, cause)
  }
  expect(lines).toHaveLength(3)
  expect(lines.join()).not.toContain(marker)
  expect(JSON.parse(lines[0]!)).toEqual({ event: "sh_api.unhandled_error", stage: "sh_api", requestId: id,
    method: "OTHER", route: "/api/*", category: "infrastructure", status: 500 })
})
it("records handled errors and early returns with bounded denominators and method", () => {
  const lines: string[] = []
  vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)) })
  vi.spyOn(console, "error").mockImplementation(line => { lines.push(String(line)) })
  const request = new Request(`https://${marker}.test/api/cloud?token=${marker}#${marker}`, {
    headers: { authorization: marker, cookie: marker, "x-smithers-request-id": id },
  })
  for (const status of [200, 401, 403, 429, 503]) logRequestOutcome("sh_api", request, status, Date.now())
  expect(lines.map(line => JSON.parse(line).category)).toEqual(["success", "policy", "policy", "quota", "infrastructure"])
  expect(lines.join()).not.toContain(marker)
  expect(lines.every(line => JSON.parse(line).route === "/api/cloud")).toBe(true)
  expect(requestRoute(`/private/${marker}`)).toBe("unknown")
  expect(requestRoute(`/api/health/${marker}`)).toBe("/api/*")
})
it("site proxy strips private URLs, headers and upstream errors from persisted diagnostics", async () => {
  const lines: string[] = []
  vi.spyOn(console, "error").mockImplementation(line => { lines.push(String(line)) })
  const request = new Request(`https://${marker}.test/api/repos/${marker}?token=${marker}`, {
    headers: { authorization: marker, cookie: marker, "x-smithers-request-id": id },
  })
  const assets = { async fetch() { throw new Error("assets must not be used") } }
  for (const failed of [false, true]) {
    const response = await handleSiteRequest(request, { ASSETS: assets, SH_API: { async fetch() {
      if (failed) throw new Error(marker, { cause: { secret: marker } })
      return new Response(marker, { status: 503 })
    } } })
    expect(response.status).toBe(failed ? 502 : 503)
    expect(response.headers.get("x-smithers-request-id")).toBe(id)
  }
  expect(lines).toHaveLength(2)
  expect(lines.join()).not.toContain(marker)
  expect(lines.map(line => JSON.parse(line).category)).toEqual(["infrastructure", "transport_failure"])
  expect(lines.map(line => JSON.parse(line).event)).toEqual(["site.api_5xx", "site.api_exception"])
  expect(lines.map(line => JSON.parse(line).path)).toEqual(["/api/*", "/api/*"])
})


it("distinguishes streamed EOF, upstream read failure and downstream cancellation", async () => {
  const lines: string[] = []
  vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)) })
  const request = new Request(`https://example.test/api/private/${marker}`, { headers: { "x-smithers-request-id": id } })
  const complete = new Response(observedSiteBody(new Response("bytes"), request, id, Date.now()))
  expect(await complete.text()).toBe("bytes")
  const failed = new Response(observedSiteBody(new Response(new ReadableStream({ pull(controller) {
    controller.error(new Error(marker))
  } })), request, id, Date.now()))
  await expect(failed.text()).rejects.toThrow(marker)
  const cancelled = observedSiteBody(new Response(new ReadableStream()), request, id, Date.now())!
  await cancelled.cancel(marker)
  expect(lines.map(line => JSON.parse(line).category)).toEqual(["success", "infrastructure", "interrupted"])
  expect(lines.join()).not.toContain(marker)
})

it("counts the actual raw HTTP outcome without reading the response body", async () => {
  const upstream = new Response("busy", { status: 503 })
  const wrapped = HttpServerResponse.raw(upstream)
  expect(wrapped.status).toBe(200)
  expect(responseStatus(wrapped)).toBe(503)
  expect(responseStatus(HttpServerResponse.empty({ status: 429 }))).toBe(429)
  expect(await upstream.text()).toBe("busy")
})
