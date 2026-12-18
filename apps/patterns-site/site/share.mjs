// Zero-backend shareable URLs (#flow=...) and catalog pattern permalinks (?pattern=...).
import { readDraft, skillName } from "./flow.mjs"
import { patternFlow } from "./patterns.mjs"

const MAX_BYTES = 65536

function toBase64Url(bytes) {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromBase64Url(str) {
  const padded = str.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (str.length % 4)) % 4)
  const binary = atob(padded)
  if (binary.length > MAX_BYTES) throw new Error("Shared flow is too large.")
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function transformBytes(bytes, stream) {
  // Propagate decompression failures to the reader, including truncated URLs.
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_BYTES) {
      await reader.cancel()
      throw new Error("Shared flow is too large.")
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export async function encodeFlow(flow) {
  const raw = JSON.stringify(readDraft(JSON.stringify(flow)))
  const bytes = new TextEncoder().encode(raw)
  if (bytes.length > MAX_BYTES) throw new Error("Flow is too large for a share link. Save a JSON draft instead.")
  if (typeof CompressionStream === "function") {
    const compressed = await transformBytes(bytes, new CompressionStream("deflate-raw"))
    return "z." + toBase64Url(compressed)
  }
  return "j." + toBase64Url(bytes)
}

export async function decodeFlow(encoded) {
  if (typeof encoded !== "string" || encoded.length < 3 || encoded.length > MAX_BYTES * 2) {
    throw new Error("Invalid shared flow link.")
  }
  const prefix = encoded.slice(0, 2)
  const payload = encoded.slice(2)
  const bytes = fromBase64Url(payload)
  let rawBytes
  if (prefix === "z.") {
    if (typeof DecompressionStream !== "function") throw new Error("This browser cannot open compressed share links.")
    rawBytes = await transformBytes(bytes, new DecompressionStream("deflate-raw"))
  } else if (prefix === "j.") {
    rawBytes = bytes
  } else {
    throw new Error("Invalid shared flow link.")
  }
  const text = new TextDecoder().decode(rawBytes)
  return readDraft(text)
}

export const patternSlug = name => skillName(name)

export function patternUrl(name, baseUrl) {
  const url = new URL(baseUrl)
  url.hash = ""
  url.search = ""
  url.searchParams.set("pattern", patternSlug(name))
  return url.toString()
}

export async function shareUrl(flow, baseUrl) {
  const url = new URL(baseUrl)
  url.search = ""
  url.hash = "flow=" + await encodeFlow(flow)
  return url.toString()
}

export async function readUrlFlow(locationLike, cards = []) {
  const hash = String(locationLike.hash ?? "").replace(/^#/, "")
  if (hash.startsWith("flow=")) {
    const flow = await decodeFlow(hash.slice(5))
    return { source: "shared", flow }
  }
  const params = new URLSearchParams(locationLike.search ?? "")
  const slug = (params.get("pattern") ?? (hash.startsWith("pattern=") ? hash.slice(8) : "")).trim().toLowerCase()
  if (slug) {
    const card = cards.find(c => patternSlug(c.name) === slug)
    if (card) return { source: "pattern", card, flow: patternFlow(card) }
  }
  return null
}
