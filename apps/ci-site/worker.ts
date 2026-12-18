import { responseStyles } from "../../packages/ci/scripts/site/theme.ts"
import { repositoryUrl } from "../../packages/ci/scripts/site/inquiry.mjs"
import { readBodyBounded } from "../bug-worker/src/readBodyBounded.ts"
import { statusResponse, type StatusBinding } from "./status.ts"
import { funnel } from "./funnel.ts"
import { receiveResend } from "./resend.ts"
export { FunnelStore } from "./funnel-store.ts"

type Bindings = Parameters<typeof funnel>[1] & {
  RESEND_WEBHOOK_SECRET?: string
  CI_STATUS?: StatusBinding & { put(key: string, value: string, options: { expirationTtl: number }): Promise<void> }
  INQUIRIES: { put(key: string, value: string, options: { expirationTtl: number; metadata?: { route: "invitation" } }): Promise<void> }
  INQUIRY_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

const maxBytes = 24 * 1024 // Includes percent encoding for a 2,000-character message.
const retention = 90 * 24 * 60 * 60

function parse(body: string, invite: boolean) {
  const fields = new URLSearchParams(body)
  const name = fields.get("name")?.trim()
  const email = fields.get("email")?.trim()
  const service = fields.get("service")
  const submissionId = fields.get("submissionId") ?? crypto.randomUUID()
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email) ||
      !/^[a-f0-9-]{36}$/.test(submissionId)) return
  if (invite) {
    const repository = fields.get("repository")?.trim()
    if (!repository || !repositoryUrl.test(repository)) return
    return { submissionId, entry: { service: "cloud-alpha", email, repository } }
  }
  const message = fields.get("message")?.trim()
  if (!name || name.length > 100 || /[\r\n]/.test(name) ||
      (service !== "consulting" && service !== "embedded") ||
      !message || message.length > 2000) return
  return { submissionId, entry: { name, email, service, message } }
}

async function receive(request: Request, env: Bindings, invite: boolean) {
  if (request.method !== "POST") return 405
  const origin = request.headers.get("Origin")
  if (origin && origin !== new URL(request.url).origin) return 403
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") return 415
  if (Number(request.headers.get("Content-Length")) > maxBytes) return 413
  const body = await readBodyBounded(request, maxBytes)
  if (body === null) return 413
  const inquiry = parse(body, invite)
  if (!inquiry) return 400

  const key = request.headers.get("CF-Connecting-IP") ?? "unknown"
  if (!(await env.INQUIRY_LIMIT.limit({ key })).success) return 429

  // Bind the retry key to the submitted fields. Changed content cannot replace a different inquiry.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(inquiry)))
  const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
  await env.INQUIRIES.put("inquiry:" + id, JSON.stringify({
    ...inquiry.entry, receivedAt: new Date().toISOString()
  }), { expirationTtl: retention, ...(invite ? { metadata: { route: "invitation" as const } } : {}) })
  return 201
}

const feedback = {
  201: "Thanks for reaching out. We’ll follow up by email.",
  400: "Check your name, email, service and project details, then try again.",
  403: "Please use the form on the Smithers CI site.",
  405: "Please use the form on the Smithers CI site.",
  413: "Please shorten your message and try again.",
  415: "Please use the form on the Smithers CI site.",
  429: "Too many requests. Please try again in a minute.",
  503: "We couldn’t confirm delivery. Please try again."
}

const inviteFeedback = {
  ...feedback,
  201: "Request received. We’ll email you if we can offer a Smithers Cloud invitation. Access is not automatic.",
  400: "Check your email and enter a public GitHub repository URL like https://github.com/owner/repo.",
  413: "Check the length of your email and GitHub repository URL."
}

type Background = { waitUntil(work: Promise<unknown>): void }
async function recordFailure(env: Bindings, route: "inquiry" | "invitation" | "measurement") {
  try {
    await env.FUNNEL_DB.getByName("ci-write-errors").failure(route)
  } catch {
    console.error("ci.failure.unrecorded", { route })
  }
}

export default {
  async fetch(request: Request, env: Bindings, context: Background) {
    const { pathname } = new URL(request.url)
    if (pathname === "/api/resend") return receiveResend(request, env.RESEND_WEBHOOK_SECRET, env.CI_STATUS)
    if (pathname === "/status" || pathname === "/api/status") return statusResponse(request, env.CI_STATUS)
    if (pathname === "/api/funnel") {
      const response = await funnel(request, env)
      if (response.status === 503) context.waitUntil(recordFailure(env, "measurement"))
      return response
    }
    const invite = pathname === "/api/invitations"
    if (!invite && pathname !== "/api/inquiries") return new Response("Not found", { status: 404 })
    const status = await receive(request, env, invite).catch(() => 503 as const)
    if (status === 503) context.waitUntil(recordFailure(env, invite ? "invitation" : "inquiry"))
    const headers = new Headers({ "Cache-Control": "no-store" })
    if (status === 405) headers.set("Allow", "POST")
    if (status === 429) headers.set("Retry-After", "60")
    console.info(invite ? "ci.invitation" : "ci.inquiry", { status })
    if (request.headers.get("Accept") === "application/json") {
      return Response.json({ received: status === 201 }, { status, headers })
    }
    headers.set("Content-Type", "text/html; charset=utf-8")
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Smithers CI · ${invite ? "Request an invite" : "Work with us"}</title>
<style>${responseStyles}</style><body class="response">
<main><h1>Smithers CI</h1><p>${(invite ? inviteFeedback : feedback)[status]}</p><a href="${invite ? "/invite" : "/contact"}">Back to the form</a></main></body></html>`,
      { status, headers })
  }
}
