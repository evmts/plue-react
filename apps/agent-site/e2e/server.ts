import { readFile, stat } from "node:fs/promises"
import * as http from "node:http"
import { extname, join, normalize } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { headersFor, parseHeaders } from "./headers.ts"

const DIST = fileURLToPath(new URL("../dist/", import.meta.url))

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
}

/** A slow line: how long each response waits before its first byte, and how fast its bytes then arrive. */
export interface SlowLine {
  readonly latencyMs: number
  readonly bytesPerSecond: number
}

/** The built site on 127.0.0.1, with what a test needs to observe and to break. */
export interface SiteServer {
  readonly origin: string
  /** `<method> <path>` of every request that reached this server, in order. */
  readonly requests: ReadonlyArray<string>
  /** Slows every later response; `undefined` ends it. */
  readonly slow: (line: SlowLine | undefined) => void
  /** Stops listening and cuts every open connection. */
  readonly stop: () => Promise<void>
}

/** Serves `dist/` as Cloudflare's static assets do: its `_headers` applied, and revalidation unless they say otherwise. */
export const serveSite = async (port: number): Promise<SiteServer> => {
  const rules = parseHeaders(await readFile(join(DIST, "_headers"), "utf8"))
  const requests: Array<string> = []
  let line: SlowLine | undefined

  const respond = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://site").pathname)
    requests.push(`${request.method} ${path}`)
    const slow = line
    if (slow !== undefined) await sleep(slow.latencyMs)
    const file = join(DIST, normalize(path.endsWith("/") ? `${path}index.html` : path))
    const found = file.startsWith(DIST) && path !== "/_headers" ? await stat(file).catch(() => undefined) : undefined
    response.setHeader("cache-control", "public, max-age=0, must-revalidate")
    for (const [name, value] of headersFor(rules, path)) response.setHeader(name, value)
    if (found?.isFile() !== true) {
      response.writeHead(404, { "cache-control": "no-store" }).end()
      return
    }
    const etag = `"${found.size.toString(36)}-${Math.trunc(found.mtimeMs).toString(36)}"`
    response.setHeader("etag", etag)
    if (request.headers["if-none-match"] === etag) {
      response.writeHead(304).end()
      return
    }
    const body = await readFile(file)
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": body.length })
    if (request.method === "HEAD") {
      response.end()
      return
    }
    if (slow === undefined) {
      response.end(body)
      return
    }
    const chunk = Math.max(1, Math.round(slow.bytesPerSecond / 20))
    for (let at = 0; at < body.length && !response.destroyed; at += chunk) {
      response.write(body.subarray(at, at + chunk))
      await sleep(50)
    }
    response.end()
  }

  const server = http.createServer((request, response) => {
    respond(request, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    slow: (next) => {
      line = next
    },
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
