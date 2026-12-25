import * as tls from "node:tls"
import type { TlsProbeResult } from "./types.ts"

/** Verifies TLS handshake and peer certificate expiry in days via `node:tls`. */
export const checkTlsCertificate = (
  host: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TlsProbeResult> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, daysRemaining: null, error: "TLS check cancelled" })
      return
    }
    let settled = false
    const abort = () => done({ ok: false, daysRemaining: null, error: "TLS check cancelled" })
    const done = (result: TlsProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      socket.destroy()
      resolve(result)
    }
    const socket = tls.connect({
      host,
      port: 443,
      servername: host,
      rejectUnauthorized: true,
    })
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => {
      done({ ok: false, daysRemaining: null, error: `TLS handshake timed out after ${timeoutMs}ms for ${host}` })
    }, timeoutMs)
    socket.on("error", (err) => {
      done({ ok: false, daysRemaining: null, error: `TLS error for ${host}: ${err.message}` })
    })
    socket.on("secureConnect", () => {
      if (!socket.authorized) {
        done({
          ok: false,
          daysRemaining: null,
          error: `TLS peer unauthorized for ${host}: ${String(socket.authorizationError)}`,
        })
        return
      }
      const cert = socket.getPeerCertificate()
      if (!cert || typeof cert.valid_to !== "string") {
        done({ ok: false, daysRemaining: null, error: `Missing peer certificate valid_to for ${host}` })
        return
      }
      const expiresAt = Date.parse(cert.valid_to)
      if (!Number.isFinite(expiresAt)) {
        done({ ok: false, daysRemaining: null, error: `Unparseable certificate valid_to (${cert.valid_to}) for ${host}` })
        return
      }
      const daysRemaining = Math.floor((expiresAt - Date.now()) / 86_400_000)
      const subjectCn = typeof cert.subject?.CN === "string" ? cert.subject.CN : undefined
      done({
        ok: daysRemaining >= 0,
        daysRemaining,
        validTo: cert.valid_to,
        protocol: socket.getProtocol(),
        ...(subjectCn !== undefined ? { subject: subjectCn } : {}),
        ...(daysRemaining < 0 ? { error: `TLS certificate expired ${Math.abs(daysRemaining)} day(s) ago` } : {}),
      })
    })
  })
