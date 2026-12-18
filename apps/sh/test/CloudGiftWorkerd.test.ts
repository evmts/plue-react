import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare, Response as WorkerResponse } from "miniflare"
import { expect, it } from "vitest"
import { digest } from "../worker/cloud/Cache.ts"

it("routes team redemption through the bundled ShApi and the single SQLite Hub", async () => {
  const worker = "gift-" + randomUUID()
  const built = await mkdtemp(join(tmpdir(), "sh-gift-worker-"))
  const code = randomBytes(32).toString("base64url")
  const personId = randomUUID()
  const calls: string[] = []
  let mf: Miniflare | undefined
  try {
    execFileSync(process.execPath, ["test/workerd/build-terminal-worker.mjs", built], { maxBuffer: 1024 * 1024 })
    const modules = Object.fromEntries(
      await Promise.all(
        (await readdir(built, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map(async (entry) => {
            const rel = join(entry.parentPath, entry.name).slice(built.length + 1).replaceAll("\\", "/")
            return rel.endsWith(".wasm")
              ? ([rel, { type: "wasm" as const, contents: await readFile(join(entry.parentPath, entry.name)) }] as const)
              : ([rel, { type: "esm" as const, contents: await readFile(join(entry.parentPath, entry.name), "utf8") }] as const)
          })
      )
    )
    mf = new Miniflare({ workers: [{ config: {
      name: worker, compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
      manifest: { mainModule: "ShApi.js", modules },
      env: {
        ShHubObject: { type: "durable-object", worker, exportName: "ShHubObject" },
        ShBoxObject: { type: "durable-object", worker, exportName: "ShBoxObject" },
        ShBlobs: { type: "r2", name: "test-blobs" },
        SESSION_SECRET: { type: "text", value: randomUUID() + randomUUID() },
        CLOUD_LEASE_KEY: { type: "text", value: randomUUID() + randomUUID() },
        SH_PUBLIC_APPROVED_REPOSITORIES: { type: "text", value: "example/sdk" },
        CLOUD_CI_GIFT: { type: "text", value: JSON.stringify({ team: "Example", repo: "example/sdk",
          members: [personId], fundingId: "fixture", codeHash: digest(code), redeemBy: Date.now() + 60000,
          forkMicroUsd: 94200, ciMicroUsd: 94200, overheadMicroUsd: 3000 }) },
        CHAT_API: { type: "fetcher", handler: async request => {
          calls.push(new URL(request.url).pathname)
          return WorkerResponse.json({ signedIn: true, login: "tester", personId })
        } },
      },
      exports: {
        ShHubObject: { type: "durable-object", storage: "sqlite" },
        ShBoxObject: { type: "durable-object", storage: "sqlite" },
      },
    } }] })
    const origin = (await mf.ready).origin
    const headers = { cookie: "person=test", origin, "content-type": "text/plain" }
    const redeem = () => fetch(origin + "/api/cloud/gift", { method: "POST", headers, body: code })
    const race = await Promise.all([redeem(), redeem()])
    expect(race.map(r => r.status).sort()).toEqual([201, 403])
    const status = await fetch(origin + "/api/cloud", { headers })
    expect(status.headers.get("cache-control")).toBe("no-store")
    expect(await status.json()).toMatchObject({
      gift: {
        state: "pending_activation", activatedAt: null, expiresAt: null,
        checksReady: { localAgent: false, hostedGitHub: false },
        dueMicroUsd: 0, forkLimit: 1, checkLimit: 1,
      },
    })
    const jsonHeaders = { cookie: "person=test", origin, "content-type": "application/json" }
    const localRes = await fetch(origin + "/api/cloud/gift/activate", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ check: "local_agent" }),
    })
    expect(localRes.status).toBe(200)
    expect(await localRes.json()).toMatchObject({
      gift: { state: "pending_activation", activatedAt: null, expiresAt: null, checksReady: { localAgent: true, hostedGitHub: false } },
    })
    const hostedRes = await fetch(origin + "/api/cloud/gift/activate", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ check: "hosted_github" }),
    })
    expect(hostedRes.status).toBe(200)
    const activeBody = await hostedRes.json() as { gift: { state: string; activatedAt: number; expiresAt: number } }
    expect(activeBody.gift).toMatchObject({ state: "active", checksReady: { localAgent: true, hostedGitHub: true } })
    expect(activeBody.gift.expiresAt - activeBody.gift.activatedAt).toBe(30 * 86400000)
    expect(new Set(calls)).toEqual(new Set(["/api/auth/session"]))
  } finally {
    await mf?.dispose()
    await rm(built, { recursive: true, force: true })
  }
}, 90000)
