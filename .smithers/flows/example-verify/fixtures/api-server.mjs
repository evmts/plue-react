/**
 * Disposable synthetic HTTP server for the API capture example.
 * Exports start() -> { url, stop() }.
 *
 * @since 1.0.0
 */
import { createServer } from "node:http"

export const start = () =>
  new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === "/health" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json", "x-request-id": "test-abc-123" })
        res.end(JSON.stringify({ status: "ok", uptime: 42 }))
      } else {
        res.writeHead(404)
        res.end("not found")
      }
    })
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        stop: () => new Promise((r) => server.close(r))
      })
    })
  })
