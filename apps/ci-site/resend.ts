import { Webhook } from "standardwebhooks"
import { readBodyBounded } from "../bug-worker/src/readBodyBounded.ts"
import { receiptId, receiptKey } from "./receipt.ts"

type Store = { put(key: string, value: string, options: { expirationTtl: number }): Promise<void> }
const failed = new Set(["email.bounced", "email.complained", "email.failed", "email.suppressed"])
const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } })

// No send capability, private observer access, message logging or raw event storage.
export async function receiveResend(request: Request, secret?: string, store?: Store) {
  if (!secret) return reply(404)
  if (request.method !== "POST") return reply(405)
  if (!store) return reply(503)
  const raw = await readBodyBounded(request, 64 * 1024).catch(() => null)
  if (raw === null) return reply(413)
  let event
  try {
    // Verify the original payload and signed timestamp before inspecting any fields.
    event = new Webhook(secret).verify(raw, {
      "webhook-id": request.headers.get("svix-id") ?? "",
      "webhook-timestamp": request.headers.get("svix-timestamp") ?? "",
      "webhook-signature": request.headers.get("svix-signature") ?? ""
    }) as { type?: string; data?: { email_id?: string; to?: unknown; subject?: string } }
  } catch {
    return reply(401)
  }
  const state = event?.type === "email.delivered" ? "delivered" : failed.has(event?.type ?? "") ? "failed" : null
  if (!state) return reply(204)
  const data = event.data
  if (typeof data?.subject !== "string") return reply(204)
  // Keep the original incident and recovery format for historical callbacks.
  const inquiry = /^Smithers CI · inquiry(?: × (?:[2-9]|10))?$/.test(data.subject)
  if (!inquiry && !/^Smithers CI · (incident|recovery)(?: × [0-9]+)?$/.test(data.subject)) return reply(204)
  if (!Array.isArray(data.to) || data.to.length !== 1 || typeof data.to[0] !== "string" ||
      !data.to[0].trim() || typeof data.email_id !== "string" || !receiptId.test(data.email_id)) return reply(400)
  const key = await receiptKey(data.email_id, data.to[0], inquiry ? "inquiry" : "alert")
  // Separate facts keep retries idempotent. A later delivery never overwrites a bounce.
  try {
    await store.put(key + ":" + state, "1", { expirationTtl: 2 * 86400 })
    return reply(204)
  } catch {
    return reply(503)
  }
}
