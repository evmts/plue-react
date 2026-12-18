import Http, { type RequestOptions } from "node:http"
import type * as Net from "node:net"
import { afterEach, expect, it, vi } from "vitest"
import { makeVault, startProxy, type Proxy, type StartProxyOptions } from "../src/SecretProxy.ts"

// Exercise the real loopback listener. Neither DNS nor the upstream request
// leaves this fixture, even if the proxy unexpectedly accepts a destination.
const { connect, lookup, upstream } = vi.hoisted(() => ({
  connect: vi.fn(),
  lookup: vi.fn(),
  upstream: vi.fn((_options: RequestOptions) => {
    throw new Error("fixture stopped upstream request")
  })
}))
vi.mock("node:net", async (original) => ({ ...await original<typeof Net>(), connect }))
vi.mock("node:dns/promises", () => ({ lookup }))
vi.mock("node:http", async (original) => ({ ...await original<typeof Http>(), request: upstream }))

let proxy: Proxy
const start = async (options: StartProxyOptions = {}) => {
  proxy = await startProxy(makeVault(), { allowHttpForward: true, allowExternalTunnels: true, ...options })
}
afterEach(async () => {
  await proxy.close()
  connect.mockClear()
  lookup.mockReset()
  upstream.mockClear()
})

const request = (path: string, method = "GET", headers = {}) =>
  new Promise<number>((resolve, reject) => {
    const client = Http.request(proxy.endpoint, { method, path, headers }, (response) => {
      response.resume()
      resolve(response.statusCode!)
    })
    client.on("connect", (response, socket) => {
      socket.destroy()
      resolve(response.statusCode!)
    })
    client.on("error", reject)
    client.end()
  })

it("rejects URL credentials and unlisted tunnel ports before DNS", async () => {
  await start({ destinations: ["service.invalid"] })
  expect(await request("http://fixture@service.invalid/")).toBe(400)
  expect(await request("service.invalid:8443", "CONNECT")).toBe(403)
  expect(lookup).not.toHaveBeenCalled()
  expect(upstream).not.toHaveBeenCalled()
})

it("rejects an incorrect bare authorization value before DNS", async () => {
  await start({ proxyToken: "fixture" })
  expect(await request("http://service.invalid/", "GET", {
    "proxy-authorization": "Basic " + Buffer.from("other").toString("base64")
  })).toBe(407)
  expect(lookup).not.toHaveBeenCalled()
})

it("refuses malformed and reserved IPv6 answers", async () => {
  await start()
  for (const address of ["invalid", "2001:db8::1"]) {
    lookup.mockResolvedValueOnce([{ address, family: 6 }])
    expect(await request("http://service.invalid/")).toBe(403)
  }
  expect(upstream).not.toHaveBeenCalled()
})

it("returns a gateway failure when lookup fails for a request or tunnel", async () => {
  await start()
  lookup.mockRejectedValue(new Error("fixture DNS error"))
  expect(await request("http://service.invalid/")).toBe(502)
  expect(await request("service.invalid:443", "CONNECT")).toBe(502)
  expect(upstream).not.toHaveBeenCalled()
})

it.each([
  ["http://service.invalid/", "127.0.0.1", 4],
  ["http://service.invalid/", "::1", 6],
  ["http://[::1]/", "::1", 6]
] as const)("pins %s to %s for both Node lookup forms", async (url, address, family) => {
  await start({ allowPrivateAddresses: true })
  lookup.mockResolvedValue([{ address, family }])
  expect(await request(url)).toBe(502)
  expect(upstream).toHaveBeenCalledOnce()
  const pinned = upstream.mock.calls[0]![0].lookup!
  const callback = vi.fn()
  pinned("service.invalid", { all: true }, callback)
  expect(callback).toHaveBeenCalledWith(null, [{ address, family }])
  pinned("service.invalid", { all: false }, callback)
  expect(callback).toHaveBeenLastCalledWith(null, address, family)
})

it.each(["GET", "CONNECT"])("discards a late DNS result after %s shutdown", async (method) => {
  await start({ allowPrivateAddresses: true })
  const pending = Promise.withResolvers<Array<{ address: string; family: number }>>()
  const started = Promise.withResolvers<void>()
  lookup.mockImplementation(() => {
    started.resolve()
    return pending.promise
  })
  const result = request(method === "GET" ? "http://service.invalid/" : "service.invalid:443", method)
  const rejected = expect(result).rejects.toThrow()
  await started.promise
  await proxy.close()
  await rejected
  pending.resolve([{ address: "127.0.0.1", family: 4 }])
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(connect).not.toHaveBeenCalled()
  expect(upstream).not.toHaveBeenCalled()
})
