import { randomBytes } from "node:crypto"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect } from "effect"
import { giftActivatePath, giftForkPath, redeemGiftPath, type CloudGift, type CloudGiftCheck } from "../src/protocol/CloudGift.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { agentCi } from "../worker/cloud/AgentCi.ts"
import { digest } from "../worker/cloud/Cache.ts"
import { cloudSessions } from "../worker/cloud/Cloud.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"

export async function fixture() {
  const db = new DatabaseSync(":memory:")
  const sql = { exec(query: string, ...args: unknown[]) {
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }
  const transaction = <A>(body: () => A) => {
    db.exec("BEGIN")
    try { const out = body(); db.exec("COMMIT"); return out }
    catch (e) { db.exec("ROLLBACK"); throw e }
  }
  const code = randomBytes(32).toString("base64url")
  const start = Date.UTC(2026, 11, 17, 20)
  let time = start
  const now = () => time
  let approved = true
  const admission = { isApproved: () => approved, canProvision: () => true }
  const hub = new HubCore({ store: makeMemoryHubStore(), admission, now })
  const alice = { id: "gh:alice", personId: "alice", role: "user" as const, login: "alice", avatarUrl: "" }
  const source = await Effect.runPromise(hub.openSandbox(alice, { kind: "repo", org: "example", repo: "sdk" }))
  const other = await Effect.runPromise(hub.openSandbox(alice, { kind: "repo", org: "example", repo: "other" }))
  const offer = { team: "Example", repo: "example/sdk", members: ["alice", "bob"], fundingId: "pilot",
    codeHash: digest(code), redeemBy: start + 86400000, forkMicroUsd: 94200, ciMicroUsd: 94200, overheadMicroUsd: 3000 }
  const wallet: string[] = []
  const work: Promise<void>[] = []
  const commands: string[] = []
  const secret = crypto.randomUUID()
  const restart = (raw: unknown = JSON.stringify(offer), boot = true) => {
    const gifts = cloudGifts(sql, raw, admission, transaction)
    const cloud = cloudSessions({
      hub, sql, secret, now, gifts, schedule: async () => {},
      auth: { allowDevLogin: false, sessionSecret: secret, maintainerLogins: new Set(["operator"]),
        chatApi: { async fetch(input) {
          const req = input as Request
          const personId = req.headers.get("cookie")?.split("=")[1]
          if (req.url.endsWith("/api/auth/session")) return Response.json({ signedIn: !!personId, login: personId, personId })
          wallet.push(req.url)
          return new Response(null, { status: 402 })
        } },
      },
      prepare: () => boot ? Effect.void : Effect.fail(new Error("startup failed")),
      stop: (sandboxId, operationId) => Effect.succeed({ sandboxId, operationId, computeStopped: true as const,
        checkpointKind: "pristine" as const, checkpointId: operationId }),
    })
    const paid = { ...offer, expiresAt: time + 86400000, netMicroUsd: 9999999, fundingId: "paid" }
    const check = agentCi({ sql, transaction, now, plans: JSON.stringify([paid]), active: cloud.active,
      ...(gifts ? { giftFunding: gifts.funding, onGiftCheckPassed: gifts.recordLocalAgentCheck } : {}),
      background: task => work.push(task) })
    const route = (req: Request) => Effect.runPromise(cloud.route(req))
    const request = (path: string, who: string, headers: Record<string, string> = {}, body?: string) =>
      route(new Request("https://smithers.test" + path, {
        headers: { origin: "https://smithers.test", cookie: "person=" + who, ...headers },
        ...(body === undefined ? {} : { method: "POST", body }),
      }))
    return { cloud, gifts, route,
      status: async (who = "alice") => (await (await request("/api/cloud", who)).json() as { gift?: CloudGift }).gift,
      redeem: (who = "alice", input = code, headers = {}) => request(redeemGiftPath, who, { "content-type": "text/plain", ...headers }, input),
      confirmCheck: (kind: CloudGiftCheck, who = "alice", headers = {}) =>
        request(giftActivatePath, who, { "content-type": "application/json", ...headers }, JSON.stringify({ check: kind })),
      activateGift: (who = "operator", headers = {}) =>
        request(giftActivatePath, who, { "content-type": "application/json", ...headers }, JSON.stringify({ action: "activate" })),
      fork: (who = "alice", id = source.id, key: string = crypto.randomUUID(), seconds = 900) =>
        request(giftForkPath, who, { "idempotency-key": key, "x-smithers-source": id, "x-smithers-seconds": String(seconds) }, ""),
      run: (box: string, key: string, repo = offer.repo, actor = alice.id, exitCode: 0 | 1 = 0) =>
        Effect.runPromise(check(box, key, actor, repo, () => Effect.succeed(1), command => Effect.sync(() => {
          commands.push(command)
          return { durationMs: 50, exitCode, output: JSON.stringify(exitCode === 0
            ? { ok: true, counts: { ran: 1, failed: 0, hit: 0, skipped: 0 }, results: [{ label: "//:test", status: "ran", durationMs: 50 }] }
            : { ok: false, counts: { ran: 0, failed: 1, hit: 0, skipped: 0 }, results: [{ label: "//:test", status: "failed", durationMs: 50 }] }) }
        }))),
    }
  }
  return { db, sql, transaction, code, start, wallet, work, commands, offer, source, other, restart,
    advance: (ms: number) => { time += ms }, withdraw: () => { approved = false }, ...restart() }
}
