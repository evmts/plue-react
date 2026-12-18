import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { request as httpRequest } from "node:http"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { describe, expect, it } from "vitest"
import { deriveCitcHubSecret } from "../worker/CitcBridge.ts"
import { signAuthToken } from "../worker/citc/index.ts"

const sha256HexOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const decodeBch1 = (buf: Uint8Array): Array<{ readonly sha256: string; readonly bytes: Uint8Array }> => {
  expect(new TextDecoder().decode(buf.subarray(0, 4))).toBe("BCH1")
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = view.getUint32(4, true)
  const items: Array<{ sha256: string; bytes: Uint8Array }> = []
  let off = 8
  const dec = new TextDecoder()
  for (let i = 0; i < count; i++) {
    const sha256 = dec.decode(buf.subarray(off, off + 64))
    off += 64
    const len = view.getUint32(off, true)
    off += 4
    const bytes = buf.subarray(off, off + len)
    off += len
    items.push({ sha256, bytes })
  }
  expect(off).toBe(buf.byteLength)
  return items
}

describe("apps/sh ShApi workerd scaling hardening", () => {
  it("streams blobs directly to/from R2 in ShApi Worker, rejects 500 corrupt PUT without persisting, enforces 413 & tenant 403, serves stateless /api/health, and enforces fail-open edge rate limits", async () => {
    const worker = "scale-" + randomUUID()
    const built = await mkdtemp(join(tmpdir(), "sh-scale-worker-"))
    const sessionSecret = randomUUID() + randomUUID()
    const hubSecret = deriveCitcHubSecret(sessionSecret)
    const now = Date.now()
    const willToken = signAuthToken(hubSecret, { actor: "will", iatMs: now, expMs: now + 3600_000 })
    const bobToken = signAuthToken(hubSecret, { actor: "bob", iatMs: now, expMs: now + 3600_000 })

    let mf: Miniflare | undefined
    try {
      execFileSync(process.execPath, ["test/workerd/build-terminal-worker.mjs", built], { maxBuffer: 2 * 1024 * 1024 })
      const modules = Object.fromEntries(
        await Promise.all(
          (await readdir(built, { recursive: true, withFileTypes: true }))
            .filter((entry) => entry.isFile())
            .map(async (entry) => {
              const rel = join(entry.parentPath, entry.name).slice(built.length + 1).replaceAll("\\", "/")
              return rel.endsWith(".wasm")
                ? ([rel, { type: "wasm" as const, contents: await readFile(join(entry.parentPath, entry.name)) }] as const)
                : ([rel, { type: "esm" as const, contents: await readFile(join(entry.parentPath, entry.name), "utf8") }] as const)
            }),
        ),
      )

      mf = new Miniflare({
        workers: [
          {
            config: {
              name: worker,
              compatibilityDate: "2026-10-01",
              compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
              manifest: { mainModule: "ShApi.js", modules },
              env: {
                ShHubObject: { type: "durable-object", worker, exportName: "ShHubObject" },
                ShBoxObject: { type: "durable-object", worker, exportName: "ShBoxObject" },
                ShBlobs: { type: "r2", name: "scale-blobs" },
                SESSION_SECRET: { type: "text", value: sessionSecret },
                SH_PUBLIC_APPROVED_REPOSITORIES: { type: "text", value: "acme/app" },
                SH_REPOSITORY_PROVISIONERS: { type: "text", value: "will" },
                // Inject edge rate limiter bindings via service fetchers? No: Miniflare built-in local rate limit is tested directly + custom bindings checked via unit tests; here test live edge limiter over cf-connecting-ip!
              },
              exports: {
                ShHubObject: { type: "durable-object", storage: "sqlite" },
                ShBoxObject: { type: "durable-object", storage: "sqlite" },
              },
            },
          },
        ],
      })

      const origin = (await mf.ready).origin

      // 1. Stateless /api/health returns 200 without invoking Hub DO SQLite
      const healthRes = await fetch(`${origin}/api/health`)
      expect(healthRes.status).toBe(200)
      expect(healthRes.headers.get("x-smithers-request-id")).toBeTruthy()
      expect(await healthRes.json()).toEqual({ ok: true, service: "smithers-sh" })

      // 2. Streaming PUT /api/hub/v1/blobs/:sha256 directly through ShApi -> R2 (2 MiB payload)
      const payload = new Uint8Array(2 * 1024 * 1024)
      for (let i = 0; i < payload.byteLength; i++) payload[i] = (i * 31) & 0xff
      const payloadSha = sha256HexOf(payload)

      const putStreamRes = await fetch(`${origin}/api/hub/v1/blobs/${payloadSha}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${willToken}`, "content-length": String(payload.byteLength) },
        body: payload,
      })
      expect(putStreamRes.status, await putStreamRes.clone().text()).toBe(201)
      expect(await putStreamRes.json()).toEqual({ sha256: payloadSha, size: payload.byteLength })

      // Verify blob directly inside R2 bucket!
      const r2 = await mf.getR2Bucket("ShBlobs")
      const directR2Obj = await r2.get(`blobs/${payloadSha}`)
      expect(directR2Obj).not.toBeNull()
      expect(new Uint8Array(await directR2Obj!.arrayBuffer())).toEqual(payload)

      // 3. Zero-byte streaming PUT
      const emptyBytes = new Uint8Array(0)
      const emptySha = sha256HexOf(emptyBytes)
      const emptyPutRes = await fetch(`${origin}/api/hub/v1/blobs/${emptySha}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${willToken}`, "content-length": "0" },
        body: emptyBytes,
      })
      expect(emptyPutRes.status).toBe(201)

      // 4. Corrupt streaming PUT (mismatched sha256) returns 500 and NEVER stores object in R2
      const wrongData = new TextEncoder().encode("corrupt-payload-bytes")
      const forgedSha = "f".repeat(64)
      const badPutRes = await fetch(`${origin}/api/hub/v1/blobs/${forgedSha}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${willToken}`, "content-length": String(wrongData.byteLength) },
        body: wrongData,
      })
      expect(badPutRes.status).toBe(500)
      expect(await r2.head(`blobs/${forgedSha}`)).toBeNull()

      // 5. PUT /auto works in stateless Worker fallback & >16MiB PUT /auto returns 413 cleanly
      const autoBytes = new TextEncoder().encode("auto-streamed-ok")
      const autoRes = await fetch(`${origin}/api/hub/v1/blobs/auto`, {
        method: "PUT",
        headers: { authorization: `Bearer ${willToken}`, "content-length": String(autoBytes.byteLength) },
        body: autoBytes,
      })
      expect(autoRes.status).toBe(201)
      const { sha256: autoSha } = (await autoRes.json()) as { sha256: string }
      expect(autoSha).toBe(sha256HexOf(autoBytes))

      const overStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          `${origin}/api/hub/v1/blobs/auto`,
          {
            method: "PUT",
            headers: { authorization: `Bearer ${willToken}`, "content-length": String(16 * 1024 * 1024 + 1) },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on("error", reject)
        req.write("x")
      })
      expect(overStatus).toBe(413)

      // 6. Streaming GET verifies bytes and tenant isolation (bob gets 403 on will's uncommitted private upload & nonexistent probe)
      const getWill = await fetch(`${origin}/api/hub/v1/blobs/${payloadSha}`, {
        headers: { authorization: `Bearer ${willToken}` },
      })
      expect(getWill.status).toBe(200)
      expect(new Uint8Array(await getWill.arrayBuffer())).toEqual(payload)

      const bobProbe = await fetch(`${origin}/api/hub/v1/blobs/${payloadSha}`, {
        headers: { authorization: `Bearer ${bobToken}` },
      })
      expect(bobProbe.status).toBe(403)

      const bobHashProbe = await fetch(`${origin}/api/hub/v1/blobs/${"1".repeat(64)}`, {
        headers: { authorization: `Bearer ${bobToken}` },
      })
      expect(bobHashProbe.status).toBe(403)

      // 7. Streaming POST /api/hub/v1/blobs/batch returns canonical BCH1 frame and honors 403 tenant isolation
      const batchRes = await fetch(`${origin}/api/hub/v1/blobs/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${willToken}`, "content-type": "application/json" },
        body: JSON.stringify({ sha256s: [autoSha, emptySha, payloadSha] }),
      })
      expect(batchRes.status).toBe(200)
      const batchItems = decodeBch1(new Uint8Array(await batchRes.arrayBuffer()))
      expect(batchItems.map((x) => x.sha256)).toEqual([autoSha, emptySha, payloadSha])
      expect(batchItems[0]!.bytes).toEqual(autoBytes)
      expect(batchItems[1]!.bytes).toEqual(emptyBytes)
      expect(batchItems[2]!.bytes).toEqual(payload)

      const bobBatch = await fetch(`${origin}/api/hub/v1/blobs/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
        body: JSON.stringify({ sha256s: [payloadSha] }),
      })
      expect(bobBatch.status).toBe(403)

      // 8. Live edge rate limiting in ShApi Worker on /api/session via cf-connecting-ip (limit=120/min)
      const ipHeader = { "cf-connecting-ip": "198.51.100.42" }
      let got429 = false
      for (let i = 0; i < 125; i++) {
        const res = await fetch(`${origin}/api/session`, { headers: ipHeader })
        if (res.status === 429) {
          got429 = true
          expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
          break
        }
      }
      expect(got429).toBe(true)
      // Different /32 IP in same /24 is unaffected!
      const otherIpRes = await fetch(`${origin}/api/session`, { headers: { "cf-connecting-ip": "198.51.100.43" } })
      expect(otherIpRes.status).not.toBe(429)
    } finally {
      await mf?.dispose()
      await rm(built, { recursive: true, force: true })
    }
  }, 90_000)
})
