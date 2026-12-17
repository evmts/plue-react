#!/usr/bin/env node
// Only the isolated workspace can use this loopback adapter. The host binds
// authority from the Cloudflare intercept, ignoring all guest credentials.
import { createServer, request } from "node:http"
createServer((input, output) => {
  if (input.url === "/ready") return output.writeHead(204).end()
  if (!/^\/(ac|cas)\//.test(input.url ?? "")) return output.writeHead(404).end()
  const headers = {}
  for (const name of ["content-type", "content-length", "content-range"]) {
    if (input.headers[name]) headers[name] = input.headers[name]
  }
  const upstream = request({
    hostname: "169.254.1.1", port: 80, path: "/cache" + input.url, method: input.method, headers,
    timeout: 60000,
  }, res => {
    output.writeHead(res.statusCode, res.headers)
    res.on("error", () => output.destroy())
    res.pipe(output)
  })
  upstream.on("timeout", () => upstream.destroy())
  upstream.on("error", () => {
    if (!output.headersSent) output.writeHead(503)
    output.end()
  })
  output.on("close", () => upstream.destroy())
  input.pipe(upstream)
}).listen(7782, "127.0.0.1")
