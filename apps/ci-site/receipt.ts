// An event may arrive before the sender stores the acceptance. Match the two
// independently using the provider ID and the exact intended recipient.
export const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function receiptKey(provider: string, to: string, kind: "alert" | "inquiry" = "alert") {
  // Keep existing alert digests stable. An inquiry cannot confirm an incident.
  const fields = [provider.toLowerCase(), to.trim().toLowerCase()]
  if (kind === "inquiry") fields.push(kind)
  const material = JSON.stringify(fields)
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material))
  return "resend:" + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("")
}
