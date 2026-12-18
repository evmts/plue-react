import { Effect } from "effect"
import { expect, it } from "vitest"
import { digest } from "../worker/cloud/Cache.ts"
import { fixture } from "./CloudGiftFixture.ts"

const day = 86400000
const month = 30 * day

it("fails closed on missing, malformed, unfunded and unapproved offers", async () => {
  const t = await fixture()
  for (const value of [null, "", "{", ...[{ repo: "Example/sdk" }, { overheadMicroUsd: 0 }, { isolatedSfsView: "yes" },
    { activateBy: t.start }, { activateBy: "tomorrow" },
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

it("consumes once into pending_activation across teammates, races and restarts without exposing the code or roster", async () => {
  const t = await fixture()
  expect(await t.status("eve")).toBeUndefined()
  for (const headers of [{ origin: "https://else.test" }, { authorization: "Bearer delegated" }, { "sec-fetch-site": "cross-site" }])
    expect((await t.redeem("alice", t.code, headers)).ok).toBe(false)
  for (const input of ["", "z".repeat(43), t.code.repeat(500)]) expect((await t.redeem("alice", input)).ok).toBe(false)
  expect((await t.redeem("eve")).status).toBe(403)
  expect((await t.fork()).status).toBe(403)
  expect((await t.confirmCheck("local_agent")).status).toBe(403)
  expect((await t.activateGift()).status).toBe(403)
  expect((await t.status())?.state).toBe("available")
  const race = await Promise.all([t.redeem(), t.redeem("bob")])
  expect(race.map(r => r.status).sort()).toEqual([201, 403])
  const status = await t.restart().status("bob")
  expect(status).toEqual({
    team: t.offer.team, repo: t.offer.repo, state: "pending_activation",
    redeemBy: t.offer.redeemBy, activateBy: null, activatedAt: null, expiresAt: null,
    checksReady: { localAgent: false, hostedGitHub: false },
    canStart: true, forks: 0, forkLimit: 1, checks: 0, checkLimit: 1, dueMicroUsd: 0,
  })
  const audit = t.db.prepare("SELECT * FROM sh_ci_gifts").all()
  expect(audit).toHaveLength(1)
  expect(JSON.stringify(audit)).not.toContain(t.code)
  expect((await t.restart().redeem()).status).toBe(403)
  for (const change of [{ fundingId: "reused" }, { team: "other" }, { repo: "example/other" }, { ciMicroUsd: 1000000 }]) {
    const modified = t.restart(JSON.stringify({ ...t.offer, ...change }))
    expect(await modified.status()).toBeUndefined()
    expect((await modified.redeem()).ok).toBe(false)
    expect((await modified.confirmCheck("local_agent")).ok).toBe(false)
  }
})

it("starts the 30-day clock only after BOTH local agent checks and hosted GitHub checks work (local then hosted)", async () => {
  const t = await fixture()
  expect((await t.redeem("alice")).status).toBe(201)
  expect((await t.confirmCheck("local_agent", "eve")).status).toBe(403)
  // Local-only confirmation does not start the 30-day clock.
  t.advance(2 * day)
  expect((await t.confirmCheck("local_agent", "alice")).status).toBe(200)
  expect((await t.confirmCheck("local_agent", "bob")).status).toBe(403)
  expect(await t.restart().status("bob")).toMatchObject({
    state: "pending_activation", activatedAt: null, expiresAt: null,
    checksReady: { localAgent: true, hostedGitHub: false },
  })
  // Even advancing past redeemBy while still missing hosted GitHub checks keeps the clock paused.
  t.advance(5 * day)
  expect(await t.status()).toMatchObject({ state: "pending_activation", expiresAt: null })
  // Confirming hosted GitHub checks starts the exact 30-day clock from THIS moment.
  const activationTime = t.start + 7 * day
  const res = await t.confirmCheck("hosted_github", "bob")
  expect(res.status).toBe(200)
  expect(await t.restart().status("alice")).toMatchObject({
    state: "active", activatedAt: activationTime, expiresAt: activationTime + month,
    checksReady: { localAgent: true, hostedGitHub: true }, dueMicroUsd: 0,
  })
  // Further check confirmations or operator activations cannot move or extend the clock.
  t.advance(day)
  expect((await t.confirmCheck("hosted_github", "alice")).status).toBe(403)
  expect((await t.activateGift("operator")).status).toBe(403)
  expect((await t.status())?.expiresAt).toBe(activationTime + month)
  expect(t.wallet).toEqual([])
})

it("does not start the clock on hosted-only or failing agent checks, and auto-activates when a passing agent check follows hosted readiness", async () => {
  const seed = await fixture()
  const doubled = { ...seed.offer, forkMicroUsd: 94200 * 2, ciMicroUsd: 94200 * 2 }
  const t = { ...seed, ...seed.restart(JSON.stringify(doubled)) }
  expect((await t.redeem("alice")).status).toBe(201)
  // Hosted-only confirmation does not start the clock.
  t.advance(3 * day)
  expect((await t.confirmCheck("hosted_github", "bob")).status).toBe(200)
  expect(await t.status()).toMatchObject({
    state: "pending_activation", activatedAt: null, expiresAt: null,
    checksReady: { localAgent: false, hostedGitHub: true },
  })
  // Start a sponsored fork during pending_activation and run a FAILING agent check: must NOT start the clock.
  const fork1 = await t.fork("alice")
  expect(fork1.status).toBe(201)
  const { id: box1 } = await fork1.json() as { id: string }
  expect((await t.run(box1, crypto.randomUUID(), doubled.repo, "gh:alice", 1)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect(await t.status()).toMatchObject({
    state: "pending_activation", activatedAt: null, expiresAt: null,
    checksReady: { localAgent: false, hostedGitHub: true }, forks: 1, checks: 1,
  })
  // Now run a PASSING agent check on the fork: automatically records local_agent and starts the 30-day clock!
  t.advance(60_000)
  const activationTime = t.start + 3 * day + 60_000
  const passKey = crypto.randomUUID()
  expect((await t.run(box1, passKey, doubled.repo, "gh:alice", 0)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect((await t.run(box1, passKey)).exitCode).toBe(0)
  expect(await t.restart(JSON.stringify(doubled)).status("bob")).toMatchObject({
    state: "active", activatedAt: activationTime, expiresAt: activationTime + month,
    checksReady: { localAgent: true, hostedGitHub: true }, forks: 1, checks: 2, dueMicroUsd: 0,
  })
  // Check budget reserved during pending_activation is preserved and pinned to the new 30-day expiry.
  expect(t.db.prepare("SELECT funding,expires,reserved FROM sh_ci_budget").all()).toEqual([
    { funding: "gift/pilot", expires: activationTime + month, reserved: 75360 * 2 },
  ])
  // Third check fails closed because checkLimit=2 was exhausted across pending_activation + active.
  await expect(t.run(box1, crypto.randomUUID())).rejects.toThrow()
  expect(t.wallet).toEqual([])
})

it("preserves pre-activation CI reservations and admits post-activation checks against the same pinned budget", async () => {
  const seed = await fixture()
  const doubled = { ...seed.offer, forkMicroUsd: 94200 * 2, ciMicroUsd: 94200 * 2 }
  const t = { ...seed, ...seed.restart(JSON.stringify(doubled)) }
  expect((await t.redeem("alice")).status).toBe(201)
  // Run check #1 during pending_activation (marks localAgent ready, reserves 1/2 in sh_ci_budget with expires=0).
  const fork1 = await t.fork("alice")
  const { id: box1 } = await fork1.json() as { id: string }
  const key1 = crypto.randomUUID()
  expect((await t.run(box1, key1)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect(await t.status()).toMatchObject({
    state: "pending_activation", expiresAt: null,
    checksReady: { localAgent: true, hostedGitHub: false }, forks: 1, checks: 1,
  })
  expect(t.db.prepare("SELECT funding,expires,reserved FROM sh_ci_budget").all()).toEqual([
    { funding: "gift/pilot", expires: 0, reserved: 75360 },
  ])
  // Confirm hosted GitHub checks 4 days later -> activates clock and pins sh_ci_budget.expires without resetting reserved.
  t.advance(4 * day)
  const activationTime = t.start + 4 * day
  expect((await t.confirmCheck("hosted_github", "bob")).status).toBe(200)
  expect(t.db.prepare("SELECT funding,expires,reserved FROM sh_ci_budget").all()).toEqual([
    { funding: "gift/pilot", expires: activationTime + month, reserved: 75360 },
  ])
  // Post-activation fork #2 and check #2 succeed against the same pinned budget row.
  const fork2 = await t.fork("alice")
  expect(fork2.status).toBe(201)
  const { id: box2 } = await fork2.json() as { id: string }
  const key2 = crypto.randomUUID()
  expect((await t.run(box2, key2)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect((await t.run(box2, key2)).exitCode).toBe(0)
  expect(await t.status("bob")).toMatchObject({ state: "active", forks: 2, forkLimit: 2, checks: 2, checkLimit: 2 })
  await expect(t.run(box2, crypto.randomUUID())).rejects.toThrow()
  expect(t.wallet).toEqual([])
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
  expect(await t.status("bob")).toMatchObject({
    state: "pending_activation", checksReady: { localAgent: true, hostedGitHub: false },
    forks: 1, checks: 1, dueMicroUsd: 0,
  })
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

it("expires exactly at 30 days after activation, blocks overruns and requires a fresh gift", async () => {
  const t = await fixture()
  await t.redeem()
  t.advance(5 * day)
  expect((await t.confirmCheck("local_agent")).status).toBe(200)
  expect((await t.confirmCheck("hosted_github")).status).toBe(200)
  const activatedAt = t.start + 5 * day
  expect((await t.status())?.expiresAt).toBe(activatedAt + month)
  t.advance(month - 1)
  expect(await t.status()).toMatchObject({ state: "active", canStart: false })
  expect((await t.fork()).status).toBe(403)
  t.advance(1)
  expect((await t.restart().status())?.state).toBe("expired")
  expect((await t.fork()).status).toBe(403)
  expect((await t.redeem()).status).toBe(403)
  const fresh = await fixture()
  const renewal = t.restart(JSON.stringify({ ...t.offer, codeHash: fresh.offer.codeHash,
    fundingId: "next", redeemBy: activatedAt + month + day }))
  expect((await renewal.redeem("alice", fresh.code)).status).toBe(201)
  expect(await renewal.status()).toMatchObject({ state: "pending_activation", expiresAt: null, activatedAt: null })
  expect((await renewal.confirmCheck("local_agent")).status).toBe(200)
  expect((await renewal.confirmCheck("hosted_github")).status).toBe(200)
  expect((await renewal.status())?.expiresAt).toBe(activatedAt + 2 * month)
  expect(t.wallet).toEqual([])
})

it("supports operator activation hook and optional activateBy safety cap", async () => {
  const seed = await fixture()
  const capped = { ...seed.offer, activateBy: seed.start + 10 * day }
  const t = { ...seed, ...seed.restart(JSON.stringify(capped)) }
  expect((await t.redeem("alice")).status).toBe(201)
  // Regular members and non-members cannot invoke the operator-only activate action.
  expect((await t.activateGift("alice")).status).toBe(403)
  expect((await t.activateGift("eve")).status).toBe(403)
  // Tampering with activateBy invalidates the pinned offer.
  const tampered = t.restart(JSON.stringify({ ...capped, activateBy: capped.activateBy + day }))
  expect(await tampered.status()).toBeUndefined()
  // Operator can explicitly activate before activateBy.
  t.advance(2 * day)
  const res = await t.activateGift("operator")
  expect(res.status).toBe(200)
  expect(await t.status("alice")).toMatchObject({
    state: "active", activatedAt: t.start + 2 * day, expiresAt: t.start + 2 * day + month,
    activateBy: capped.activateBy,
  })

  // A separate unactivated gift with activateBy expires at activateBy and blocks fork overruns.
  const seed2 = await fixture()
  const capped2 = { ...seed2.offer, activateBy: seed2.start + 3 * day }
  const t2 = { ...seed2, ...seed2.restart(JSON.stringify(capped2)) }
  expect((await t2.redeem("alice")).status).toBe(201)
  t2.advance(3 * day - 10 * 60 * 1000)
  expect(await t2.status()).toMatchObject({ state: "pending_activation", canStart: false })
  expect((await t2.fork()).status).toBe(403)
  t2.advance(10 * 60 * 1000)
  expect(await t2.status()).toMatchObject({ state: "expired", expiresAt: capped2.activateBy, canStart: false })
  expect((await t2.confirmCheck("local_agent")).status).toBe(403)
  expect((await t2.activateGift("operator")).status).toBe(403)
  expect(t2.wallet).toEqual([])
})

it("migrates legacy sh_ci_gifts rows with NOT NULL expires without resetting active clocks", async () => {
  const t = await fixture()
  // Replace table with the exact legacy v1 schema (expires INTEGER NOT NULL, no activation columns).
  t.db.exec("DROP TABLE sh_ci_gifts")
  t.db.exec(`CREATE TABLE sh_ci_gifts (
    funding TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL,
    team TEXT NOT NULL, repo TEXT NOT NULL, redeemed_by TEXT NOT NULL,
    redeemed INTEGER NOT NULL, expires INTEGER NOT NULL, forks INTEGER NOT NULL DEFAULT 0,
    unit INTEGER NOT NULL, fork_budget INTEGER NOT NULL, ci_budget INTEGER NOT NULL)`)
  const unit = 75360
  const pin = digest(JSON.stringify([t.offer.team, t.offer.repo, t.offer.codeHash, t.offer.redeemBy,
    t.offer.forkMicroUsd, t.offer.ciMicroUsd, t.offer.overheadMicroUsd, unit, false]))
  const legacyExpires = t.start + month
  t.db.prepare(`INSERT INTO sh_ci_gifts
    (funding,code_hash,pin,team,repo,redeemed_by,redeemed,expires,forks,unit,fork_budget,ci_budget)
    VALUES(?,?,?,?,?,?,?,?,0,?,?,?)`)
    .run("gift/pilot", t.offer.codeHash, pin, t.offer.team, t.offer.repo, "alice",
      t.start, legacyExpires, unit, t.offer.forkMicroUsd, t.offer.ciMicroUsd)

  // Restart with the new cloudGifts code: migrates table in place and preserves active legacy row.
  const migrated = t.restart()
  expect(await migrated.status("bob")).toMatchObject({
    state: "active", activatedAt: t.start, expiresAt: legacyExpires,
    canStart: true, forks: 0, forkLimit: 1, checks: 0, checkLimit: 1, dueMicroUsd: 0,
  })
  // Legacy row cannot be re-redeemed, re-activated, or extended.
  expect((await migrated.redeem("bob")).status).toBe(403)
  expect((await migrated.confirmCheck("local_agent")).status).toBe(403)
  expect((await migrated.activateGift("operator")).status).toBe(403)
  // Legacy row can still start a fork and run CI, and expires on its original deadline.
  const fork = await migrated.fork("alice")
  expect(fork.status).toBe(201)
  const { id } = await fork.json() as { id: string }
  const key = crypto.randomUUID()
  expect((await migrated.run(id, key)).exitCode).toBe(-1)
  await Promise.all(t.work)
  expect((await migrated.run(id, key)).exitCode).toBe(0)
  t.advance(month)
  expect((await migrated.status("alice"))?.state).toBe("expired")

  // A fresh offer redeemed in the same migrated DB enters pending_activation (nullable expires works!).
  const fresh = await fixture()
  const next = t.restart(JSON.stringify({ ...t.offer, codeHash: fresh.offer.codeHash,
    fundingId: "after-migration", redeemBy: t.start + month + day }))
  expect((await next.redeem("alice", fresh.code)).status).toBe(201)
  expect(await next.status("alice")).toMatchObject({
    state: "pending_activation", activatedAt: null, expiresAt: null,
  })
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
  expect(await t.status("alice")).toMatchObject({
    state: "pending_activation", checksReady: { localAgent: true, hostedGitHub: false },
    checks: 1, forks: 1, canStart: false,
  })
  t.withdraw()
  expect(await t.status("bob")).toBeUndefined()
  expect(t.cloud.active(id)).toBeUndefined()
  expect((await t.confirmCheck("hosted_github", "bob")).status).toBe(403)
  expect((await t.activateGift("operator")).status).toBe(403)
  await expect(t.run(id, key, t.offer.repo, "gh:bob")).rejects.toThrow()
  expect(t.wallet).toEqual([])
})
