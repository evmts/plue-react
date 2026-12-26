/** A Fetch handler on `node:http`, the same adapter for every design. */
import * as http from "node:http"
import type { AddressInfo } from "node:net"

export type Handler = (request: Request) => Promise<Response>

export const listen = (handler: Handler, port = 0): Promise<{ readonly port: number; readonly close: () => void }> => {
  const server = http.createServer((incoming, outgoing) => {
    outgoing.on("error", () => {})
    void (async () => {
      const chunks: Array<Buffer> = []
      for await (const chunk of incoming) chunks.push(chunk as Buffer)
      const abort = new AbortController()
      const hasBody = incoming.method === "POST"
      const response = await handler(
        new Request(`http://${incoming.headers.host}${incoming.url}`, {
          method: incoming.method!,
          headers: Object.entries(incoming.headers).flatMap(([name, value]) =>
            typeof value === "string" && name !== "connection" ? [[name, value] as [string, string]] : []
          ),
          ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
          signal: abort.signal
        })
      )
      outgoing.socket?.setNoDelay(true)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.flushHeaders()
      if (response.body === null) return void outgoing.end()
      const reader = response.body.getReader()
      const closed = new Promise<void>((resolve) =>
        outgoing.on("close", () => {
          abort.abort()
          reader.cancel().catch(() => {})
          resolve()
        })
      )
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (!outgoing.write(next.value)) {
          await Promise.race([closed, new Promise<void>((resolve) => outgoing.once("drain", resolve))])
        }
        if (outgoing.destroyed) return
      }
      outgoing.end()
    })().catch(() => outgoing.destroy())
  })
  server.keepAliveTimeout = 1_000
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => {
          server.closeAllConnections()
          server.close()
        }
      }))
  )
}
