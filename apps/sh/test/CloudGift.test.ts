import { Effect } from "effect"
import { expect, it } from "vitest"
import { fixture } from "./CloudGiftFixture.ts"

const month = 30 * 86400000

it("fails closed on missing, malformed, unfunded and unapproved offers", async () => {
  const t = await fixture()
  for (const value of [null, "", "{", ...[{ repo: "Example/sdk" }, { overheadMicroUsd: 0 }, { isolatedSfsView: "yes" },
    { forkMicroUsd: 94199 }, { ciMicroUsd: 1 }, { netMicroUsd: 500000 }, { members: [] }, { redeemBy: t.start }]
    .map(change => JSON.stringify({ ...t.offer, ...change }))]) {
    const hub = t.restart(value)
    expect(await hub.status()).toBeUndefined()
    expect((await hub.redeem()).ok).toBe(false)
    expect((await hub.fork()).ok).toBe(false)
  }
  t.withdraw()
  expect((await t.redeem()).status).toBe(403)
  expect(t.wallet).toEqual([])
})

it("consumes once across teammates, races and restarts without exposing the code or roster", async () => {
  const t = await fixture()
  expect(await t.status("eve")).toBeUndefined()
  for (const headers of [{ origin: "https://else.test" }, { authorization: "Bearer delegated" }, { "sec-fetch-site": "cross-site" }])
    expect((await t.redeem("alice", t.code, headers)).ok).toBe(false)
  for (const input of ["", "z".repeat(43), t.code.repeat(500)]) expect((await t.redeem("alice", input)).ok).toBe(false)
  expect((await t.redeem("eve")).status).toBe(403)
  expect((await t.fork()).status).toBe(403)
  expect((await t.status())?.state).toBe("available")
  const race = await Promise.all([t.redeem(), t.redeem("bob")])
  expect(race.map(r => r.status).sort()).toEqual([201, 403])
  const status = await t.restart().status("bob")
  expect(status).toEqual({ team: t.offer.team, repo: t.offer.repo, state: "active", expiresAt: t.start + month,
    redeemBy: t.offer.redeemBy, canStart: true, forks: 0, forkLimit: 1, checks: 0, checkLimit: 1, dueMicroUsd: 0 })
  const audit = t.db.prepare("SELECT * FROM sh_ci_gifts").all()
  expect(audit).toHaveLength(1)
  expect(JSON.stringify(audit)).not.toContain(t.code)
  expect((await t.restart().redeem()).status).toBe(403)
  for (const change of [{ fundingId: "reused" }, { team: "other" }, { repo: "example/other" }, { ciMicroUsd: 1000000 }]) {
    const modified = t.restart(JSON.stringify({ ...t.offer, ...change }))
    expect(await modified.status()).toBeUndefined()
    expect((await modified.redeem()).ok).toBe(false)
  }
})

it("reserves the last fork once, runs CI only on its owner's mount, and never borrows paid funding", async () => {
  const t = await fixture()
  await t.redeem()
  expect((await t.fork("eve")).status).toBe(403)
  expect((await t.fork("alice", t.other.id)).status).toBe(403)
  expect((await t.fork("alice", t.source.id, "x".repeat(36), 3600)).status).toBe(400)
  const key = crypto.randomUUID()
  const fork = await t.fork("alice", t.source.id, key)
  expect(fork.status).toBe(201)
  const { id } = await fork.json() as { id: string }
  expect((await t.restart().fork("alice", t.source.id, key)).status).toBe(200)
  expect((await t.fork("bob")).status).toBe(403)
  await expect(t.run(id, key, "example/other")).rejects.toThrow()
  await expect(t.run(id, key, t.offer.repo, "gh:bob")).rejects.toThrow()
  expect((await t.run(id, key)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect((await t.restart().run(id, key)).exitCode).toBe(0)
  await expect(t.run(id, crypto.randomUUID())).rejects.toThrow()
  expect(t.commands).toHaveLength(1)
  expect(await t.status("bob")).toMatchObject({ forks: 1, checks: 1, dueMicroUsd: 0 })
  expect(t.db.prepare("SELECT funding,reserved FROM sh_ci_budget").all()).toEqual([{ funding: "gift/pilot", reserved: 75360 }])
  const revoked = t.restart(JSON.stringify({ ...t.offer, members: ["bob"] }))
  expect(revoked.cloud.active(id)).toBeUndefined()
  await expect(revoked.run(id, key)).rejects.toThrow()
  t.advance(900000)
  const removed = t.restart(null)
  await Effect.runPromise(removed.cloud.sweep())
  expect(removed.cloud.get(id)?.phase).toBe("closed")
  expect(t.wallet).toEqual([])
})

it("rejects a concurrent second fork and retains failed reservations without customer settlement", async () => {
  const t = await fixture()
  await t.redeem()
  const failed = t.restart(JSON.stringify(t.offer), false)
  const race = await Promise.all([failed.fork("alice"), failed.fork("bob")])
  expect(race.map(r => r.status).sort()).toEqual([403, 503])
  expect((await t.status())?.forks).toBe(1)
  expect(t.wallet).toEqual([])
})

it("expires exactly at 30 days, blocks overruns and requires a fresh gift", async () => {
  const t = await fixture()
  await t.redeem()
  t.advance(month - 1)
  expect(await t.status()).toMatchObject({ state: "active", canStart: false })
  expect((await t.fork()).status).toBe(403)
  t.advance(1)
  expect((await t.restart().status())?.state).toBe("expired")
  expect((await t.fork()).status).toBe(403)
  expect((await t.redeem()).status).toBe(403)
  const fresh = await fixture()
  const renewal = t.restart(JSON.stringify({ ...t.offer, codeHash: fresh.offer.codeHash,
    fundingId: "next", redeemBy: t.offer.redeemBy + month }))
  expect((await renewal.redeem("alice", fresh.code)).status).toBe(201)
  expect((await renewal.status())?.expiresAt).toBe(t.start + 2 * month)
  expect(t.wallet).toEqual([])
})

it("lets an invited teammate use the same gift and denies further access after repo withdrawal", async () => {
  const seed = await fixture()
  const t = { ...seed, ...seed.restart(JSON.stringify({ ...seed.offer, isolatedSfsView: true })) }
  expect((await t.redeem("alice")).status).toBe(201)
  const fork = await t.fork("bob")
  expect(fork.status).toBe(201)
  const { id } = await fork.json() as { id: string }
  const key = crypto.randomUUID()
  await expect(t.run(id, key)).rejects.toThrow()
  expect((await t.run(id, key, t.offer.repo, "gh:bob")).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect(t.commands[0]).toContain("/s/.views/ci-")
  expect(await t.status("alice")).toMatchObject({ checks: 1, forks: 1, canStart: false })
  t.withdraw()
  expect(await t.status("bob")).toBeUndefined()
  expect(t.cloud.active(id)).toBeUndefined()
  await expect(t.run(id, key, t.offer.repo, "gh:bob")).rejects.toThrow()
  expect(t.wallet).toEqual([])
})
