import { digestSync } from "@smthrs/crypto"
import { Effect, Layer } from "effect"
import { HttpEffect } from "effect/http"
import { SqlClient } from "effect/sql"
import { Miniflare } from "miniflare"
import { expect, test } from "vitest"
import type { Bucket } from "../branch/Artifacts.vibe"
import { makeMcpAuthService } from "../mcp/Auth.vibe"
import { McpAuthService } from "../mcp/Contract.vibe"
import { checkPeers } from "../test/peerCli.ts"
import { testFile } from "../test/harness.ts"
import { parsePath, transfer } from "./PeerBytes.ts"
import { handles, serve } from "./PeerCache.vibe"

const runtime = testFile("peer_cache")
const base = "/api/repos/team/example/peer-cache/"
const action = `peer-${"c".repeat(48)}/${"a".repeat(64)}`
const ac = "ac/" + encodeURIComponent(action)
const bytes = "verified peer product"
const digest = digestSync(bytes)
const cas = "cas/" + digest

test("the hosted route only admits a private peer key, verified digest or missing probe", () => {
  expect(handles(base + ac)).toBe(true)
  expect(parsePath(base + ac)?.key).toBe(action)
  expect(parsePath(base + "cas/findMissing")?.key).toBe("findMissing")
  expect(parsePath(base + cas)?.key).toBe(digest)
  for (const bad of ["../", "ac/" + action, "ac/" + digest, "cas/" + action, "ac/findMissing", "ac/%2F", "ac/../" + ac]) {
    expect(parsePath(base + bad)).toBeUndefined()
  }
  for (let i = 0; i < ac.length - 3; i++) {
    const key = ac.slice(0, 3 + i) + "!" + ac.slice(4 + i)
    expect(parsePath(base + key)).toBeUndefined()
  }
})

test("OAuth peers share private R2 artifacts, rechecking live role, revocation and scope for every request", async () => {
  const one = "11111111-1111-4111-8111-111111111111"
  const two = "22222222-2222-4222-8222-222222222222"
  const token = (c: string) => "sma_" + c.repeat(64)
  const cli = "smc_" + "e".repeat(32)
  const delegated = "smithers-one-time-auth"
  let role: "member" | "guest" = "member"
  const auth = await runtime.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO people (id, github_id, github_login) VALUES (${one}, 2001, 'alice'), (${two}, 2002, 'bob')`
    for (const client of [cli, delegated]) {
      yield* sql`INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris)
        VALUES (${client}, 'test', ARRAY['https://smithers.sh/mcp/callback'])`
    }
    for (const c of ["a", "b", "c", "d", "e"]) {
      yield* sql`INSERT INTO mcp_tokens (person_id, client_id, client_name, token_sha256, repo_scope, scopes, expires_at)
        VALUES (${c === "c" ? two : one}, ${c === "e" ? delegated : cli}, 'test', ${digestSync(token(c))},
          ${c === "d" ? "github/team/other" : "github/team/example"},
          CASE WHEN ${c === "b"} THEN ARRAY['mcp:read'] ELSE ARRAY['mcp:read','mcp:write'] END, now() + interval '1 hour')`
    }
    return yield* makeMcpAuthService({
      database: Layer.succeed(SqlClient.SqlClient, sql),
      resolveRole: () => Effect.succeed(role),
      isRepoPublic: () => Effect.succeed(true),
    })
  }))
  const worker = new Miniflare({ workers: [{ config: {
    name: "peer-cache",
    compatibilityDate: "2026-10-01",
    manifest: { mainModule: "worker.js", modules: {
      "worker.js": { type: "esm", contents: "export default { fetch() { return new Response() } }" },
    } },
    env: { ARTIFACTS: { type: "r2" } },
  } }] })
  try {
    const bucket = await worker.getR2Bucket("ARTIFACTS") as unknown as Bucket
    let limited: string | undefined
    const app = (binding?: Bucket) => HttpEffect.toWebHandler(serve(binding, {
      limit: ({ key }) => Effect.succeed({ success: key !== limited }),
    }).pipe(Effect.provideService(McpAuthService, auth)))
    const handle = app(bucket)
    if (process.platform !== "win32") await checkPeers(handle, base, token("a"), token("b"))
    const call = (c: string, path: string, method = "GET", body?: string) =>
      handle(new Request("https://smithers.sh" + base + path, {
        method, headers: c ? { authorization: "Bearer " + token(c) } : {}, ...(body === undefined ? {} : { body }),
      }))
    const entry = JSON.stringify({ keyDigest: action, result: { key: action, exitOk: true } })
    const probe = () => call("a", "cas/findMissing", "POST", JSON.stringify({ digests: [digest, digest] }))
    expect((await app()(new Request("https://smithers.sh" + base + ac))).status).toBe(503)
    expect((await call("", ac)).status).toBe(401)
    expect((await call("d", ac)).status).toBe(403)
    expect((await call("e", ac)).status).toBe(403)
    expect((await call("b", cas, "PUT", bytes)).status).toBe(403)
    expect((await call("a", cas, "PUT", bytes + "!")).status).toBe(400)
    expect(await (await probe()).json()).toEqual({ missing: [digest] })
    expect((await call("a", cas, "PUT", bytes)).status).toBe(201)
    expect(await (await probe()).json()).toEqual({ missing: [] })
    expect((await call("a", ac, "PUT", entry.replace("true", "false"))).status).toBe(400)
    expect((await call("a", ac, "PUT", entry)).status).toBe(201)
    expect((await call("a", ac, "PUT", entry)).status).toBe(200)
    expect((await call("a", ac, "PUT", entry + " ")).status).toBe(409)
    expect((await call("a", ac, "PUT", entry.replace("exitOk", "exitOK"))).status).toBe(400)
    const reordered = JSON.stringify({ result: { key: action, exitOk: true }, keyDigest: action })
    expect((await call("a", ac, "PUT", reordered)).status).toBe(409)
    expect(await (await call("b", ac)).text()).toBe(entry)
    expect(await (await call("b", cas)).text()).toBe(bytes)
    expect((await call("c", cas)).status).toBe(404)
    expect((await call("c", ac)).status).toBe(404)
    limited = one
    expect((await call("a", ac)).status).toBe(429)
    expect((await call("b", cas)).status).toBe(429)
    expect((await call("c", ac)).status).toBe(404)
    limited = undefined
    role = "guest"
    expect((await call("a", ac)).status).toBe(403)
    expect((await call("a", cas, "PUT", bytes)).status).toBe(403)
    role = "member"
    await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`UPDATE mcp_tokens SET revoked_at = now() WHERE token_sha256 = ${digestSync(token("a"))}`))
    expect((await call("a", ac)).status).toBe(401)
  } finally {
    await worker.dispose()
  }
}, 150_000)

test("a stalled blob probe leaves five slots available and duplicates cost one lookup", async () => {
  const digests = Array.from({ length: 127 }, (_, i) => digestSync(String(i)))
  let active = 0
  let peak = 0
  let calls = 0
  let release!: () => void
  const first = new Promise<void>(resolve => { release = resolve })
  const request = new Request("https://smithers.sh" + base + "cas/findMissing", {
    method: "POST", body: JSON.stringify({ digests: [...digests, digests[0]] }),
  })
  const response = await transfer({
    put: async () => null,
    get: async () => null,
    head: async () => {
      const index = calls++
      peak = Math.max(peak, ++active)
      // The last request can only start while the first is pending if
      // each free slot is reused independently of the other five.
      if (index === digests.length - 1) release()
      await (index === 0 ? first : Promise.resolve())
      active--
      return index % 2 === 0 ? null : {}
    },
  }, request, "example", parsePath(base + "cas/findMissing")!)
  expect(await response.json()).toEqual({ missing: digests.filter((_, i) => i % 2 === 0) })
  expect(calls).toBe(127)
  expect(peak).toBe(6)
}, 5000)
