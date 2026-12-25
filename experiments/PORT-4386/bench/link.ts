/** A TCP link that resets every connection at set times, stays down for a while, or goes silent without closing. */
import * as net from "node:net"
import type { AddressInfo } from "node:net"

export interface Link {
  readonly port: number
  readonly bytes: { down: number; up: number }
  readonly start: () => void
  readonly close: () => void
}

export const makeLink = (
  target: number,
  options: { readonly cutsAt?: ReadonlyArray<number>; readonly downMs?: number; readonly silentAt?: number }
): Promise<Link> => {
  const pairs = new Set<readonly [net.Socket, net.Socket]>()
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const bytes = { down: 0, up: 0 }
  let down = false
  const server = net.createServer((near) => {
    near.on("error", () => {})
    if (down) return void near.resetAndDestroy()
    const far = net.connect(target, "127.0.0.1")
    const pair = [near, far] as const
    pairs.add(pair)
    const drop = () => {
      pairs.delete(pair)
      near.destroy()
      far.destroy()
    }
    for (const socket of pair) {
      socket.setNoDelay(true)
      socket.on("error", drop)
      socket.on("close", drop)
    }
    near.on("data", (data) => void (bytes.up += data.length))
    far.on("data", (data) => void (bytes.down += data.length))
    near.pipe(far)
    far.pipe(near)
  })
  const start = () => {
    for (const at of options.cutsAt ?? []) {
      timers.push(
        setTimeout(() => {
          down = true
          for (const pair of pairs) for (const socket of pair) socket.resetAndDestroy()
        }, at),
        setTimeout(() => void (down = false), at + (options.downMs ?? 0))
      )
    }
    if (options.silentAt !== undefined) {
      timers.push(setTimeout(() => {
        for (const [near, far] of pairs) {
          far.unpipe(near)
          near.unpipe(far)
        }
      }, options.silentAt))
    }
  }
  const close = () => {
    for (const timer of timers) clearTimeout(timer)
    for (const pair of pairs) for (const socket of pair) socket.destroy()
    server.close()
  }
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as AddressInfo).port, bytes, start, close }))
  )
}
