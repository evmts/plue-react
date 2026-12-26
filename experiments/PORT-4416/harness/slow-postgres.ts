/**
 * A local TCP proxy that puts a fixed round trip in front of a Postgres and
 * counts the round trips made.
 *
 * Hyperdrive answers a connection's startup next to the Worker, so the startup
 * is not delayed here either: the delay begins at the server's first
 * `ReadyForQuery`. That is the reading kindest to the Postgres host.
 */
import { createServer, connect, type AddressInfo, type Socket } from "node:net"

export interface SlowPostgres {
  readonly url: string
  /** Round trips since the last call: a burst sent after the server last spoke counts once. */
  readonly takeRoundTrips: () => number
  readonly setRoundTripMs: (ms: number) => void
  /** Ends every connection and refuses new ones for `ms`. */
  readonly cut: (ms: number) => void
  readonly close: () => Promise<void>
}

const readyForQuery = Buffer.from([0x5a, 0, 0, 0, 5])

export const slowPostgres = async (target: string, roundTripMs = 0): Promise<SlowPostgres> => {
  const upstreamUrl = new URL(target)
  let delayMs = roundTripMs / 2
  let trips = 0
  let refusedUntil = 0
  const open = new Set<Socket>()
  const server = createServer((client) => {
    if (Date.now() < refusedUntil) return client.destroy()
    const upstream = connect(Number(upstreamUrl.port), upstreamUrl.hostname)
    let ready = false
    let serverSpokeLast = true
    for (const socket of [client, upstream]) {
      socket.setNoDelay(true)
      open.add(socket)
      socket.on("error", () => {})
      socket.on("close", () => {
        open.delete(socket)
        client.destroy()
        upstream.destroy()
      })
    }
    const after = (deliver: () => void) => {
      // Equal delays fire in the order they were set, so chunks keep their order.
      if (ready && delayMs > 0) setTimeout(deliver, delayMs)
      else deliver()
    }
    client.on("data", (chunk) => {
      if (ready && serverSpokeLast) trips++
      serverSpokeLast = false
      after(() => upstream.write(chunk))
    })
    upstream.on("data", (chunk) => {
      serverSpokeLast = true
      after(() => client.write(chunk))
      if (!ready && chunk.includes(readyForQuery)) ready = true
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = new URL(target)
  url.hostname = "127.0.0.1"
  url.port = String((server.address() as AddressInfo).port)
  return {
    url: url.toString(),
    takeRoundTrips: () => {
      const taken = trips
      trips = 0
      return taken
    },
    setRoundTripMs: (ms) => {
      delayMs = ms / 2
    },
    cut: (ms) => {
      refusedUntil = Date.now() + ms
      for (const socket of open) socket.destroy()
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of open) socket.destroy()
        server.close(() => resolve())
      })
  }
}
