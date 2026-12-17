// Serve only the built viewer assets and a read-only, in-memory projection.
import { readFileSync, readdirSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export function serve(getRun) {
  const dist = fileURLToPath(new URL("../dist/", import.meta.url))
  const assets = new Map([["/ci", "ci.html"], ["/", "ci.html"], ["/icon.svg", "icon.svg"]])
  for (const name of readdirSync(join(dist, "assets"))) {
    if (/^OFL-[a-zA-Z0-9_-]+\.txt$/.test(name) || /^[\w.-]+\.(js|css|svg|woff2)$/.test(name)) assets.set("/assets/" + name, "assets/" + name)
  }
  const mime = { txt: "text/plain", js: "text/javascript", css: "text/css", svg: "image/svg+xml", woff2: "font/woff2", html: "text/html" }
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'")
    if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      (req.headers["sec-fetch-site"] && !["none", "same-origin"].includes(req.headers["sec-fetch-site"]))) {
      return res.writeHead(403).end()
    }
    const path = req.url.split("?")[0]
    if (path === "/api/ci/run") {
      const run = getRun()
      if (!run) return res.writeHead(404).end()
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(run))
    }
    const asset = assets.get(path)
    if (!asset) return res.writeHead(404).end()
    try {
      const body = readFileSync(join(dist, asset))
      res.writeHead(200, { "Content-Type": mime[asset.split(".").at(-1)] }).end(body)
    } catch { res.writeHead(404).end() }
  })
  server.listen(0, "127.0.0.1", () => console.error("Watch the run at http://127.0.0.1:" + server.address().port + "/ci"))
  return server
}
