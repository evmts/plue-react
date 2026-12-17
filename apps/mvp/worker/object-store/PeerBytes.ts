import type { Bucket } from "../branch/Artifacts.vibe"
import { sha256BytesAsync } from "./ObjectBytes.ts"

const digest = /^[0-9a-f]{64}$/
const action = /^peer-[0-9a-f]{48}%2[Ff][0-9a-f]{64}$/
const route = /^\/api\/repos\/([^/]+)\/([^/]+)\/peer-cache\/(ac|cas)\/([^/]+)$/

/** The local peer protocol deliberately cannot address a bare or a trusted action key.
 * @throws {never}
 */
export const parsePath = (path: string) => {
  const parts = route.exec(path)
  if (parts === null) return undefined
  const [, owner, name, tier, id] = parts
  if (tier === "ac" ? !action.test(id!) : !digest.test(id!) && id !== "findMissing") return undefined
  return { owner: owner!, name: name!, tier: tier!, key: id!.replace(/%2[Ff]/, "/") }
}

const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" }
const status = (status: number) => new Response(null, { status, headers })
const json = (bytes: ArrayBuffer): unknown => {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object"

const bounded = async (request: Request, limit: number): Promise<ArrayBuffer | undefined> => {
  if (Number(request.headers.get("content-length")) > limit) return undefined
  const reader = request.body?.getReader()
  if (!reader) return new ArrayBuffer(0)
  const chunks: Array<Uint8Array> = []
  let length = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    length += chunk.value.byteLength
    if (length > limit) {
      await reader.cancel()
      return undefined
    }
    chunks.push(chunk.value)
  }
  const body = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body.buffer
}

// R2's native conditional create is atomic even across concurrent cold peers.
// Keep these additional R2 operations out of the generic artifact contract.
interface PeerBucket extends Bucket {
  readonly head?: (key: string) => Promise<unknown | null>
  readonly put: (key: string, value: ArrayBuffer | ReadableStream<Uint8Array> | null, options?: {
    onlyIf: Headers
  }) => Promise<unknown>
}

/** Private R2 partition for one verified person and repository. No public URLs or list operation. */
export const transfer = async (
  bucket: PeerBucket,
  request: Request,
  partition: string,
  path: NonNullable<ReturnType<typeof parsePath>>,
): Promise<Response> => {
  const { tier, key } = path
  const prefix = `peer-cache/v1/${partition}/${tier}/`
  const limit = tier === "ac" ? 1024 * 1024 : 8 * 1024 * 1024
  const address = prefix + key
  if (key === "findMissing") {
    if (request.method !== "POST") return status(405)
    const body = await bounded(request, 16384)
    if (body === undefined) return status(413)
    const input = json(body)
    const items = object(input) ? input["digests"] : undefined
    if (!Array.isArray(items) || items.length > 128 || !items.every((d) => typeof d === "string" && digest.test(d))) {
      return status(400)
    }
    const digests = [...new Set<string>(items)]
    if (!bucket.head) return Response.json({ missing: digests }, { headers })
    const absent: boolean[] = []
    let next = 0
    // Refill each slot on completion, retaining the original request order.
    const lookup = async () => {
      while (next < digests.length) {
        const index = next++
        absent[index] = await bucket.head!(prefix + digests[index]) === null
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, digests.length) }, lookup))
    const missing = digests.filter((_, index) => absent[index])
    return Response.json({ missing }, { headers })
  }
  if (request.method === "GET") {
    const result = await bucket.get(address)
    if (result === null) return status(404)
    if (result.size > limit) {
      await result.body.cancel()
      return status(413)
    }
    return new Response(result.body, { headers: {
      ...headers,
      "content-type": tier === "ac" ? "application/json" : "application/octet-stream",
      "content-length": String(result.size),
      "content-disposition": "attachment",
    } })
  }
  if (request.method !== "PUT") return status(405)
  const body = await bounded(request, limit)
  if (body === undefined) return status(413)
  if (tier === "cas") {
    if (await sha256BytesAsync(new Uint8Array(body)) !== key) return status(400)
  } else {
    const entry = json(body)
    const result = object(entry) ? entry["result"] : undefined
    if (!object(entry) || entry["keyDigest"] !== key || !object(result) ||
        result["key"] !== key || result["exitOk"] !== true) return status(400)
  }
  const stored = await bucket.put(address, body, { onlyIf: new Headers({ "if-none-match": "*" }) })
  if (stored !== null) return status(201)
  if (tier === "cas") return status(200)
  const existing = await bucket.get(address)
  if (existing === null) return status(409)
  if (existing.size !== body.byteLength) {
    await existing.body.cancel()
    return status(409)
  }
  const previous = new Uint8Array(await new Response(existing.body).arrayBuffer())
  const next = new Uint8Array(body)
  if (previous.length !== next.length) return status(409)
  for (let i = 0; i < next.length; i++) if (previous[i] !== next[i]) return status(409)
  return status(200)
}
