import { createHash } from "node:crypto"
import { Effect, Result } from "effect"
import { describe, expect, it, vi } from "vitest"
import { canonicalSlug, isRepositoryOwnerRoute } from "../src/protocol/Repository.ts"
import { repoSlug, sandboxIsRunnable, type DriverLease, type DriverPrincipal, type QuotaUsage, type Sandbox, type User } from "../src/protocol/Schemas.ts"
import { TerminalInput, TerminalKey } from "../src/protocol/TerminalInput.ts"
import { computeGitCommitOid, computeGitTreeOid, hashGitBlob, sha1Hex, sha256Hex } from "../worker/citc/GitFormat.ts"
import { canonicalizeTreeEntries, decodeSfs1Manifest, encodeSfs1Manifest, normalizeManifestPath, type TreeEntry } from "../worker/citc/Manifest.ts"
import { claimDriver, emptyLease, isDriver, joinLease, leaveLease, releaseDriver } from "../worker/DriverLease.ts"
import {
  buildQuotaUsage, canDriveSandbox, checkForkQuota, checkGlobalSandboxCapacity, checkSandboxCreateQuota,
  DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES, isMaintainer, requireDriveSandbox, requireMaintainer, requireRunningSandbox, requireUser,
} from "../worker/Policy.ts"
import {
  classifyRouterRateRoute, clientRateIdentity, createEdgeRateLimiter, DEFAULT_RATE_LIMITS, normalizeClientIpPrefix, rateLimitedResponse,
} from "../worker/RateLimit.ts"
import { requestIdOf } from "../worker/RequestId.ts"

const editor = () => {
  const out: string[] = []
  return { out, term: new TerminalInput({ prompt: "$ ", output: data => { out.push(data) } }) }
}
const failure = <A, E>(effect: Effect.Effect<A, E>): E | undefined => {
  const result = Effect.runSync(Effect.result(effect))
  return Result.isFailure(result) ? result.failure : undefined
}
const pluck = (value: unknown, ...keys: string[]) => keys.map(key => (value as Record<string, unknown> | undefined)?.[key])

describe("terminal line editor", () => {
  it("abandons an unterminated control sequence after sixteen characters and resumes typing", () => {
    const { out, term } = editor()
    // ESC [ and fourteen parameter bytes are consumed; the remaining six digits are text.
    expect(term.write("\x1b[" + "1".repeat(20) + "\r")).toEqual(["111111"])
    expect(out).toEqual(["111111", "\r\n"])
    // Once abandoned, a letter that would have completed a key is text too.
    expect(term.write("\x1b[" + "0".repeat(14) + "D\r")).toEqual(["D"])
    // A complete but unbound sequence and a two-character escape leave no trace.
    expect(term.write("ab\x1b[1;5Ccd\x1bxe\r")).toEqual(["abcde"])
    // SS3 arrows from application cursor mode edit like their CSI forms, across reads.
    for (const chunk of ["ac", "\x1b", "O", "D", "b\r"]) out.push(...term.write(chunk).map(command => "ran:" + command))
    expect(out.at(-1)).toBe("ran:abc")
  })

  it("splits CR, LF and CRLF into commands and records only meaningful, non-repeated lines up to one hundred", () => {
    const { out, term } = editor()
    expect(term.write("one\rtwo\nthree\r\n\r\n")).toEqual(["one", "two", "three", ""])
    expect(term.write("x\r")).toEqual(["x"])
    expect(term.write("\ny\n")).toEqual(["y"])
    expect(term.write("a\n\r")).toEqual(["a", ""])
    expect(term.write("\r\r\n")).toEqual(["", ""])
    expect(out.filter(data => data === "\r\n")).toHaveLength(10)

    const recorded = editor().term
    recorded.write("ls\r   \r\rls\rpwd\rls\r")
    expect(recorded.write(TerminalKey.up + TerminalKey.up + "\r")).toEqual(["pwd"])
    expect(recorded.write(TerminalKey.up.repeat(9) + "\r")).toEqual(["ls"])

    const capped = editor().term
    for (let i = 0; i < 105; i++) capped.write("c" + i + "\r")
    expect(capped.write(TerminalKey.up.repeat(200) + "\r")).toEqual(["c5"])
  })

  it("echoes appended text once per read and repaints the line with the cursor restored for every edit", () => {
    const { out, term } = editor()
    term.write("hello")
    term.write("\x01\x07a\tb")
    expect(out.splice(0)).toEqual(["hello", "a\tb"])
    term.write(TerminalKey.left + "X" + TerminalKey.backspace)
    expect(out.splice(0)).toEqual([
      "\r\x1b[2K$ helloa\tb\x1b[1D",
      "\r\x1b[2K$ helloa\tXb\x1b[1D",
      "\r\x1b[2K$ helloa\tb\x1b[1D",
    ])
    // Backspace at the first column is silent. Delete at the end repaints an unchanged line.
    term.write(TerminalKey.home + TerminalKey.backspace + TerminalKey.delete + TerminalKey.end + TerminalKey.delete)
    expect(out.splice(0)).toEqual([
      "\r\x1b[2K$ helloa\tb\x1b[8D",
      "\r\x1b[2K$ elloa\tb\x1b[7D",
      "\r\x1b[2K$ elloa\tb",
      "\r\x1b[2K$ elloa\tb",
    ])
    expect(term.write(TerminalKey.interrupt + "ab\rcd")).toEqual(["ab"])
    expect(out.splice(0)).toEqual(["^C\r\n$ ", "ab", "\r\n", "cd"])
    // One backspace removes a whole astral character.
    expect(term.write(TerminalKey.interrupt + "a😀" + TerminalKey.backspace + "\r")).toEqual(["a"])
    expect(out).toEqual(["^C\r\n$ ", "a😀", "\r\x1b[2K$ a", "\r\n"])
  })
})

describe("edge rate limiting", () => {
  it("classifies every throttled route by method and exact path shape", () => {
    const table: ReadonlyArray<readonly [string, string, ReturnType<typeof classifyRouterRateRoute>]> = [
      ["post", "/api/sandboxes/open", "sandbox_create"],
      ["GET", "/api/sandboxes/open", undefined],
      ["POST", "/api/sandboxes/sb-1/fork", "sandbox_create"],
      ["POST", "/api/sandboxes/sb-1/extra/fork", undefined],
      ["POST", "/api/sandboxes/sb-1/stop", "sandbox_write"],
      ["POST", "/api/sandboxes/sb-1/commit", "sandbox_write"],
      ["POST", "/api/sandboxes/sb-1/exec", "sandbox_write"],
      ["GET", "/api/sandboxes/sb-1/exec", undefined],
      ["POST", "/api/sandboxes/sb-1/exec/again", undefined],
      ["GET", "/api/sandboxes/sb-1/ws", "sandbox_write"],
      ["POST", "/api/sandboxes/sb-1/ws", undefined],
      ["GET", "/api/sandboxes/sb-1", undefined],
      ["GET", "/api/sandboxes", undefined],
      ["POST", "/api/changesets", "sandbox_write"],
      ["GET", "/api/changesets", undefined],
      ["POST", "/api/changesets/cs-1/merge", "sandbox_write"],
      ["POST", "/api/changesets/cs-1/merge/now", undefined],
      ["POST", "/api/me/agent", "sandbox_write"],
      ["POST", "/api/me/agent/connect", "sandbox_write"],
      ["POST", "/api/mcp", "sandbox_write"],
      ["POST", "/api/hub/token", "sandbox_write"],
      ["POST", "/api/tokens", "sandbox_write"],
      ["GET", "/api/tokens", undefined],
      ["POST", "/api/repos/acme/app/add", "sandbox_write"],
      ["POST", "/api/repos/acme/app/add/launch", "sandbox_write"],
      ["POST", "/api/repos/acme/app/source", undefined],
      ["GET", "/api/repos/acme/app/add", undefined],
      ["DELETE", "/v1/blobs/abc", "blob_io"],
      ["PUT", "/api/hub/v1/blobs/abc", "blob_io"],
      ["GET", "/api/hub/v1/blobs", undefined],
      ["GET", "/api/hub/v1/repos", undefined],
      ["POST", "/auth/logout", "auth"],
      ["GET", "/api/auth/sign-in", "auth"],
      ["GET", "/api/session", "auth"],
      ["GET", "/api/session/extra", undefined],
      ["GET", "/authorize", undefined],
    ]
    for (const [method, path, route] of table) expect([method, path, classifyRouterRateRoute(method, path)]).toEqual([method, path, route])
  })

  it("keys callers by signed-in user, exact IPv4 address or IPv6 /64 and leaves unparseable addresses verbatim", () => {
    const cases: ReadonlyArray<readonly [string | null, string | undefined]> = [
      [null, undefined], ["", undefined], ["  \t ", undefined],
      [" 203.0.113.9 ", "203.0.113.9/32"], ["0.0.0.0", "0.0.0.0/32"], ["255.255.255.255", "255.255.255.255/32"],
      ["256.1.1.1", undefined], ["1.2.3", "1.2.3"],
      ["::1", "0000:0000:0000:0000/64"], ["::", "0000:0000:0000:0000/64"],
      ["FE80::1%eth0", "fe80:0000:0000:0000/64"],
      ["2001:DB8:AB:1:2:3:4:5", "2001:0db8:00ab:0001/64"],
      ["2001:db8::", "2001:0db8:0000:0000/64"],
      ["1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8:9"], ["1::2::3", "1::2::3"], [":::", ":::"],
      ["gggg::1", "gggg::1"], ["12345::1", "12345::1"], ["::ffff:1.2.3.4", "::ffff:1.2.3.4"],
    ]
    for (const [raw, key] of cases) expect([raw, normalizeClientIpPrefix(raw)]).toEqual([raw, key])
    const from = (ip?: string) => new Request("https://smithers.test/", ip === undefined ? {} : { headers: { "cf-connecting-ip": ip } })
    expect(clientRateIdentity(from("203.0.113.9"), "gh:7")).toBe("u:gh:7")
    expect(clientRateIdentity(from("203.0.113.9"), "")).toBe("ip:203.0.113.9/32")
    expect(clientRateIdentity(from("2001:db8::9"))).toBe("ip:2001:0db8:0000:0000/64")
    expect(clientRateIdentity(from())).toBeUndefined()
    expect(clientRateIdentity(from("999.1.1.1"))).toBeUndefined()
  })

  it("counts a fixed window from its first request and reports the whole seconds left in it", async () => {
    let now = 5_000
    const limiter = createEdgeRateLimiter({ rules: { auth: { limit: 3, windowSeconds: 10 } }, now: () => now })
    const hit = () => limiter.check("auth", "k")
    for (let i = 0; i < 3; i++) expect(await hit()).toEqual({ allowed: true })
    for (const [at, retryAfterSeconds] of [[5_000, 10], [5_001, 10], [6_000, 9], [14_001, 1], [14_999, 1]] as const) {
      now = at
      expect(await hit()).toEqual({ allowed: false, retryAfterSeconds })
    }
    // Refusals did not extend the window: it reopens exactly ten seconds after the first request.
    now = 15_000
    for (let i = 0; i < 3; i++) expect(await hit()).toEqual({ allowed: true })
    now = 24_999
    expect(await hit()).toEqual({ allowed: false, retryAfterSeconds: 1 })
    expect(await limiter.check("auth", "other")).toEqual({ allowed: true })
    expect(await limiter.check("blob_io", "k")).toEqual({ allowed: true })
    expect(DEFAULT_RATE_LIMITS).toEqual({
      sandbox_create: { limit: 60, windowSeconds: 60 }, sandbox_write: { limit: 300, windowSeconds: 60 },
      blob_io: { limit: 2_000, windowSeconds: 60 }, auth: { limit: 120, windowSeconds: 60 },
    })
  })

  it("at ten thousand buckets drops expired windows first and otherwise the oldest caller", async () => {
    let now = 0
    const rules = { blob_io: { limit: 1, windowSeconds: 60 }, auth: { limit: 1, windowSeconds: 1 } }
    const blocked = async (limiter: ReturnType<typeof createEdgeRateLimiter>, key: string) => !(await limiter.check("blob_io", key)).allowed
    const oldest = createEdgeRateLimiter({ rules, now: () => now })
    for (let i = 0; i < 10_000; i++) await oldest.check("blob_io", "k" + i)
    await oldest.check("blob_io", "new")
    expect(await blocked(oldest, "k1")).toBe(true)
    expect(await blocked(oldest, "k0")).toBe(false) // evicted by "new", and its return evicts k1
    expect(await blocked(oldest, "k1")).toBe(false)
    expect([await blocked(oldest, "k3"), await blocked(oldest, "k9999"), await blocked(oldest, "new")]).toEqual([true, true, true])

    const expiring = createEdgeRateLimiter({ rules, now: () => now })
    for (let i = 0; i < 5_000; i++) await expiring.check("blob_io", "long" + i)
    for (let i = 0; i < 5_000; i++) await expiring.check("auth", "short" + i)
    now = 2_000
    // The full map sheds its 5,000 expired one-second windows, so the oldest live caller stays limited
    // through 4,999 further arrivals and is only displaced by the one after the map is full again.
    for (let i = 0; i < 5_000; i++) await expiring.check("blob_io", "late" + i)
    expect(await blocked(expiring, "long0")).toBe(true)
    await expiring.check("blob_io", "overflow")
    expect(await blocked(expiring, "long1")).toBe(true)
    expect(await blocked(expiring, "long0")).toBe(false)
  })

  it("lets a platform binding decide alone, failing open with a warning when it breaks", async () => {
    const seen: string[] = []
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const limiter = createEdgeRateLimiter({
        rules: { sandbox_create: { limit: 1, windowSeconds: 7 }, sandbox_write: { limit: 1, windowSeconds: 60 } },
        bindings: {
          sandbox_create: { limit: async ({ key }) => { seen.push(key); return { success: seen.length < 3 } } },
          auth: { limit: async () => { throw new Error("binding down") } },
          blob_io: { limit: async () => ({ success: "yes" }) as unknown as { success: boolean } },
        },
      })
      // The local limit of one would refuse the second request; only the binding's verdict counts.
      expect(await limiter.check("sandbox_create", "u:1")).toEqual({ allowed: true })
      expect(await limiter.check("sandbox_create", "u:1")).toEqual({ allowed: true })
      expect(await limiter.check("sandbox_create", "u:1")).toEqual({ allowed: false, retryAfterSeconds: 7 })
      expect(seen).toEqual(Array(3).fill("sandbox_create:u:1"))
      expect(warn).not.toHaveBeenCalled()
      for (let i = 0; i < 200; i++) expect(await limiter.check("auth", "ip:198.51.100.1/32")).toEqual({ allowed: true })
      expect(warn).toHaveBeenCalledTimes(200)
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({ event: "sh.rate_limit.binding_failed", route: "auth", message: "Error: binding down" })
      expect(await limiter.check("blob_io", "u:1")).toEqual({ allowed: true })
      expect(JSON.parse(String(warn.mock.calls[200]?.[0]))).toEqual({ event: "sh.rate_limit.invalid_outcome", route: "blob_io" })
      // A route without a binding still uses the local window.
      expect(await limiter.check("sandbox_write", "u:1")).toEqual({ allowed: true })
      expect(await limiter.check("sandbox_write", "u:1")).toEqual({ allowed: false, retryAfterSeconds: 60 })
    } finally {
      warn.mockRestore()
    }
    const response = rateLimitedResponse()
    expect([response.status, response.headers.get("retry-after"), response.headers.get("cache-control"), response.headers.get("content-type")])
      .toEqual([429, "60", "no-store", "application/json; charset=utf-8"])
    expect(await response.json()).toEqual({ error: "RateLimitExceeded", message: "Too many requests. Try again shortly." })
  })
})

it("keeps a caller's request ID only when it is a well-formed UUID and otherwise mints a fresh one", () => {
  const withId = (id?: string) => new Request("https://smithers.test/", id === undefined ? {} : { headers: { "x-smithers-request-id": id } })
  for (const id of [
    "123e4567-e89b-42d3-a456-426614174000", "123E4567-E89B-12D3-A456-426614174000",
    "00000000-0000-8000-b000-000000000000", "ffffffff-ffff-7fff-9fff-ffffffffffff",
  ]) expect(requestIdOf(withId(id))).toBe(id)
  const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const minted = [
    undefined, "", "not-a-uuid",
    "123e4567-e89b-02d3-a456-426614174000", // version 0
    "123e4567-e89b-92d3-a456-426614174000", // version 9
    "123e4567-e89b-42d3-c456-426614174000", // variant outside 8..b
    "123e4567-e89b-42d3-a456-42661417400", "123e4567-e89b-42d3-a456-4266141740000",
    "{123e4567-e89b-42d3-a456-426614174000}", "123e4567e89b42d3a456426614174000",
    "x 123e4567-e89b-42d3-a456-426614174000", "123e4567-e89b-42d3-a456-42661417400g",
  ].map(id => {
    const result = requestIdOf(withId(id))
    expect([id, result !== id && v4.test(result)]).toEqual([id, true])
    expect(requestIdOf(withId(result))).toBe(result)
    return result
  })
  expect(new Set(minted).size).toBe(minted.length)
})

describe("driver lease", () => {
  const human = (id: string): DriverPrincipal => ({ type: "human", id, label: id })
  const [a, b, c] = [human("a"), human("b"), human("c")]
  const bot: DriverPrincipal = { type: "agent", id: "a", label: "bot" }

  it("seats the first joiner who may drive and queues everyone else once, newest last", () => {
    let lease = joinLease(emptyLease(), b, false, 10)
    expect(lease).toEqual({ driver: null, viewers: [b], acquiredAt: null })
    lease = joinLease(lease, a, true, 20)
    expect(lease).toEqual({ driver: a, viewers: [b], acquiredAt: 20 })
    lease = joinLease(lease, c, true, 30)
    lease = joinLease(lease, b, true, 40)
    expect(lease).toEqual({ driver: a, viewers: [c, b], acquiredAt: 20 })
    // The driver reconnecting keeps the seat and its original time even without permission to take it.
    expect(joinLease(lease, a, false, 50)).toEqual(lease)
    // An agent sharing a human's ID is a different principal.
    lease = joinLease(lease, bot, true, 60)
    expect(lease).toEqual({ driver: a, viewers: [c, b, bot], acquiredAt: 20 })
    expect([isDriver(lease, "a"), isDriver(lease, "b"), isDriver(emptyLease(), "a")]).toEqual([true, false, false])
    const vacated = leaveLease(lease, a)
    expect(vacated).toEqual({ driver: null, viewers: [c, b, bot], acquiredAt: null })
    expect(joinLease(vacated, b, true, 70)).toEqual({ driver: b, viewers: [c, bot], acquiredAt: 70 })
  })

  it("hands the seat over only by permission, force or vacancy and never mutates the lease it was given", () => {
    const viewers = Object.freeze([b, c])
    const seated: DriverLease = Object.freeze({ driver: a, viewers, acquiredAt: 5 })
    expect(claimDriver(seated, a, true, 9).lease).toBe(seated)
    expect(claimDriver(seated, a, true, 9).granted).toBe(true)
    for (const refused of [claimDriver(seated, b, true, 9), claimDriver(seated, b, false, 9, { force: true }), claimDriver(seated, a, false, 9)]) {
      expect(refused.granted).toBe(false)
      expect(refused.lease).toBe(seated)
    }
    expect(claimDriver(seated, b, true, 9, { force: true })).toEqual({ granted: true, lease: { driver: b, viewers: [c, a], acquiredAt: 9 } })
    expect(claimDriver({ driver: null, viewers, acquiredAt: null }, c, true, 11)).toEqual({ granted: true, lease: { driver: c, viewers: [b], acquiredAt: 11 } })
    expect(releaseDriver(seated, b)).toBe(seated)
    expect(releaseDriver(seated, a)).toEqual({ driver: null, viewers: [b, c, a], acquiredAt: null })
    expect(leaveLease(seated, a)).toEqual({ driver: null, viewers: [b, c], acquiredAt: null })
    expect(leaveLease(seated, b)).toEqual({ driver: a, viewers: [c], acquiredAt: 5 })
    expect(leaveLease(seated, human("stranger"))).toEqual(seated)
    expect(seated).toEqual({ driver: a, viewers: [b, c], acquiredAt: 5 })
    const [first, second] = [emptyLease(), emptyLease()]
    expect(first).toEqual(second)
    expect(first.viewers).not.toBe(second.viewers)
  })
})

describe("sandbox policy", () => {
  const owner: User = { id: "gh:owner", login: "owner", avatarUrl: "", role: "user" }
  const stranger: User = { id: "gh:stranger", login: "stranger", avatarUrl: "", role: "user" }
  const maintainer: User = { id: "gh:maintainer", login: "maintainer", avatarUrl: "", role: "maintainer" }
  const sandbox = (over: Partial<Sandbox> = {}): Sandbox => ({
    id: "sb-1", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
    ownerId: owner.id, ownerLogin: owner.login, status: "ready", headCommit: null, commits: [],
    lease: emptyLease(), createdAt: 1, updatedAt: 1, ...over,
  })
  const repo = { org: "acme", repo: "app", defaultBranch: "main" }

  it("lets owners and maintainers drive a fork, only maintainers drive main, and says why otherwise", () => {
    const fork = sandbox()
    const main = sandbox({ id: "main-acme-app", kind: "repo", repo, branch: "main", isMain: true })
    expect([owner, stranger, maintainer].map(user => canDriveSandbox(user, fork))).toEqual([true, false, true])
    expect([owner, stranger, maintainer].map(user => canDriveSandbox(user, main))).toEqual([false, false, true])
    expect([owner, maintainer].map(isMaintainer)).toEqual([false, true])
    expect(pluck(failure(requireDriveSandbox(owner, main)), "_tag", "code", "message")).toEqual([
      "ForbiddenError", "main_maintainer_only", "Only maintainers can drive the main branch sandbox. Fork it to make changes."])
    expect(pluck(failure(requireDriveSandbox(stranger, fork)), "_tag", "code", "message")).toEqual([
      "ForbiddenError", "sandbox_read_only", "You have read-only access to this sandbox. Fork it to drive your own copy."])
    expect([failure(requireDriveSandbox(maintainer, main)), failure(requireDriveSandbox(owner, fork))]).toEqual([undefined, undefined])
    expect(pluck(failure(requireMaintainer(owner, "merge changesets into main")), "_tag", "code", "message")).toEqual([
      "ForbiddenError", "maintainer_required", "Only maintainers can merge changesets into main."])
    expect(failure(requireMaintainer(maintainer, "merge changesets into main"))).toBeUndefined()
    expect(pluck(failure(requireUser(null)), "_tag", "message")).toEqual(["UnauthorizedError", "Sign in with GitHub to use sandboxes."])
    expect(Effect.runSync(requireUser(owner))).toBe(owner)
  })

  it("refuses execution in every non-running state with a state-specific conflict", () => {
    const refusal = (over: Partial<Sandbox>) => pluck(failure(requireRunningSandbox(sandbox(over))), "_tag", "code", "status", "message")
    for (const status of ["starting", "ready", "sleeping"] as const) {
      expect(failure(requireRunningSandbox(sandbox({ status })))).toBeUndefined()
      expect(sandboxIsRunnable({ status })).toBe(true)
    }
    expect(refusal({ status: "stopping" })).toEqual(["HubTransportError", "sandbox_stopping", 409, "Sandbox is stopping. Retry Stop to finish."])
    expect(refusal({ status: "stopped" })).toEqual(["HubTransportError", "sandbox_stopped", 409, "Sandbox is stopped. Open another sandbox to continue."])
    expect(refusal({ status: "recovery-required" })).toEqual([
      "HubTransportError", "sandbox_recovery_required", 409, "Recovery required. No container snapshot is available."])
    expect(refusal({ status: "recovery-required", kind: "repo", repo })).toEqual([
      "HubTransportError", "sandbox_recovery_required", 409, "Recovery required. Only repository changes flushed to Hub can be restored."])
    for (const status of ["stopping", "stopped", "recovery-required"] as const) expect(sandboxIsRunnable({ status })).toBe(false)
    expect([sandboxIsRunnable(null), sandboxIsRunnable(undefined)]).toEqual([false, false])
  })

  it("reports the first exhausted quota in a fixed order with the numbers a person needs", () => {
    const quota = (over: Partial<QuotaUsage> = {}): QuotaUsage =>
      ({ ...buildQuotaUsage(owner, { activeSandboxes: 0, forksToday: 0, computeMinutesToday: 0 }), ...over })
    const refusal = (error: unknown) => pluck(error, "_tag", "metric", "current", "limit", "message")
    expect(quota()).toEqual({
      activeSandboxes: 0, maxSandboxes: 2, forksToday: 0, maxForksPerDay: 5,
      computeMinutesToday: 0, maxComputeMinutesPerDay: 120, unlimited: false,
    })
    expect(buildQuotaUsage(maintainer, { activeSandboxes: 3, forksToday: 2, computeMinutesToday: 1 }, { maxSandboxes: 9, maxForksPerDay: 8, maxComputeMinutesPerDay: 7 }))
      .toEqual({ activeSandboxes: 3, maxSandboxes: 9, forksToday: 2, maxForksPerDay: 8, computeMinutesToday: 1, maxComputeMinutesPerDay: 7, unlimited: true })
    const sandboxes = ["QuotaExceededError", "activeSandboxes", 2, 2, "Non-maintainer sandbox limit reached (2/2). Stop an existing sandbox to open another."]
    expect(refusal(failure(checkSandboxCreateQuota(owner, quota({ activeSandboxes: 2 }))))).toEqual(sandboxes)
    expect(refusal(failure(checkSandboxCreateQuota(owner, quota({ computeMinutesToday: 121 }))))).toEqual([
      "QuotaExceededError", "computeMinutesToday", 121, 120, "Daily compute limit reached (121/120 min)."])
    const exhausted = quota({ activeSandboxes: 2, computeMinutesToday: 120, forksToday: 5 })
    expect(refusal(failure(checkSandboxCreateQuota(owner, exhausted)))).toEqual(sandboxes)
    expect(refusal(failure(checkForkQuota(owner, exhausted)))).toEqual(sandboxes)
    expect(refusal(failure(checkForkQuota(owner, quota({ computeMinutesToday: 120, forksToday: 5 }))))).toEqual([
      "QuotaExceededError", "computeMinutesToday", 120, 120, "Daily compute limit reached (120/120 min)."])
    // The fork allowance does not limit opening a sandbox.
    expect(failure(checkSandboxCreateQuota(owner, quota({ forksToday: 5 })))).toBeUndefined()
    expect(refusal(failure(checkForkQuota(owner, quota({ forksToday: 5 }))))).toEqual([
      "QuotaExceededError", "forksToday", 5, 5, "Daily fork limit reached (5/5)."])
    expect(failure(checkForkQuota(owner, quota({ activeSandboxes: 1, computeMinutesToday: 119, forksToday: 4 })))).toBeUndefined()
    expect([failure(checkForkQuota(maintainer, exhausted)), failure(checkForkQuota(owner, { ...exhausted, unlimited: true })),
      failure(checkSandboxCreateQuota(maintainer, exhausted))]).toEqual([undefined, undefined, undefined])
    expect(DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES).toBe(500)
    expect([failure(checkGlobalSandboxCapacity(499)), failure(checkGlobalSandboxCapacity(3, 4))]).toEqual([undefined, undefined])
    for (const full of [checkGlobalSandboxCapacity(500), checkGlobalSandboxCapacity(4, 4)]) {
      expect(pluck(failure(full), "_tag", "code", "status")).toEqual(["HubTransportError", "sandbox_capacity_reached", 503])
    }
  })
})

it("accepts repository slugs exactly up to the hosting limits and reserves application routes", () => {
  const owner39 = "a" + "-".repeat(37) + "b"
  const name100 = "r".repeat(100)
  const valid: ReadonlyArray<readonly [unknown, unknown, string]> = [
    [" Acme ", " App.GIT ", "acme/app"], ["0", "_", "0/_"], [owner39, name100, owner39 + "/" + name100],
    ["acme", "a.git.git", "acme/a.git"], ["acme", ".github", "acme/.github"], ["acme", "...", "acme/..."],
    ["acme", name100 + ".git", "acme/" + name100],
  ]
  for (const [org, name, slug] of valid) expect([org, name, canonicalSlug(org, name)]).toEqual([org, name, slug])
  const invalid: ReadonlyArray<readonly [unknown, unknown]> = [
    [owner39 + "c", "app"], ["-acme", "app"], ["ac_me", "app"], ["ac.me", "app"], ["", "app"], ["acme", ""],
    ["acme", ".git"], ["acme", "."], ["acme", ".."], ["acme", name100 + "r"], ["acme", "a/b"], ["acme", "a b"],
    ["acme", "ä"], ["acme", 7], [null, "app"], [undefined, undefined], [["acme"], "app"],
  ]
  for (const [org, name] of invalid) expect([org, name, canonicalSlug(org, name)]).toEqual([org, name, undefined])
  expect(["api", "API", "Auth", "docs", "changelogs", "assets", "app", "SW.js", "favicon.ico"].map(isRepositoryOwnerRoute)).toEqual(Array(9).fill(false))
  expect(["apis", "application", "smithersai", "sw"].map(isRepositoryOwnerRoute)).toEqual(Array(4).fill(true))
  // Legacy records with an owner that hosting would refuse still get one stable lower-case key.
  expect([repoSlug(" Acme ", "App.git"), repoSlug(" Ac_Me ", " App.git ")]).toEqual(["acme/app", "ac_me/app"])
})

describe("SFS1 tree manifest", () => {
  const zero = "0".repeat(64)

  it("canonicalizes paths, modes, sizes and parents and refuses trees no filesystem could hold", () => {
    const tree = canonicalizeTreeEntries([
      { path: "/src/a0/", kind: "file", mode: 0, size: 3, sha256: "A".repeat(64) },
      { path: "src/a/b.txt", kind: "file", mode: 0o100755, size: 1, sha256: "b".repeat(64) },
      { path: "src/a-b", kind: "symlink", mode: 0, size: 999, sha256: "c".repeat(64), target: "é/x" },
      { path: "docs", kind: "dir", mode: 0o700, size: 12, sha256: "d".repeat(64) },
      { path: "src/a0", kind: "file", mode: 0o600, size: 4, sha256: "e".repeat(64) },
    ])
    expect(tree).toEqual([
      { path: "docs", kind: "dir", mode: 0o040700, size: 0, sha256: zero },
      { path: "src", kind: "dir", mode: 0o040755, size: 0, sha256: zero },
      { path: "src/a", kind: "dir", mode: 0o040755, size: 0, sha256: zero },
      { path: "src/a-b", kind: "symlink", mode: 0o120777, size: 4, sha256: zero, target: "é/x" },
      { path: "src/a/b.txt", kind: "file", mode: 0o100755, size: 1, sha256: "b".repeat(64) },
      { path: "src/a0", kind: "file", mode: 0o100600, size: 4, sha256: "e".repeat(64) },
    ])
    expect(canonicalizeTreeEntries(tree)).toEqual(tree)
    expect(canonicalizeTreeEntries([{ path: "f", kind: "file", mode: 0, size: 3, sha256: "AB".repeat(32) }]))
      .toEqual([{ path: "f", kind: "file", mode: 0o100644, size: 3, sha256: "ab".repeat(32) }])
    expect([normalizeManifestPath("//a/b//"), normalizeManifestPath("😀/x")]).toEqual(["a/b", "😀/x"])
    const file = (path: string, over: Partial<TreeEntry> = {}): TreeEntry => ({ path, kind: "file", mode: 0, size: 0, sha256: zero, ...over })
    const refused: ReadonlyArray<readonly [ReadonlyArray<TreeEntry>, RegExp]> = [
      [[file("f", { sha256: "z".repeat(64) })], /file entry "f" has invalid sha256/],
      [[file("f", { sha256: "ab" })], /invalid sha256/],
      [[file("f", { size: -1 })], /invalid size: -1/],
      [[file("f", { size: 1.5 })], /invalid size: 1\.5/],
      [[file("a"), file("a/b")], /non-directory "a" has descendant "a\/b"/],
      [[file("a/b/c"), { path: "a/b", kind: "symlink", mode: 0, size: 0, sha256: zero, target: "x" }], /non-directory "a\/b" has descendant/],
      [[file("a/../b")], /invalid manifest path segment/],
      [[file("./a")], /invalid manifest path segment/],
      [[file("a//b")], /invalid manifest path segment/],
      [[file("")], /cannot be empty/],
      [[file("///")], /cannot be empty/],
      [[file("a\0b")], /NUL byte/],
      [[file("a\ud800")], /unpaired UTF-16 surrogate/],
      [[file("\udc00a")], /unpaired UTF-16 surrogate/],
    ]
    for (const [entries, message] of refused) expect(() => canonicalizeTreeEntries(entries)).toThrow(message)
  })

  it("decodes a hand-assembled manifest byte for byte and rejects each malformed layout", () => {
    const record = (kind: number, path: string | Uint8Array, options: { mode?: number; size?: bigint; sha?: string; target?: string } = {}) => {
      const name = typeof path === "string" ? Buffer.from(path, "utf8") : Buffer.from(path)
      const target = Buffer.from(options.target ?? "", "utf8")
      const head = Buffer.alloc(47)
      head.writeUInt8(kind, 0)
      head.writeUInt32LE(options.mode ?? 0o100644, 1)
      head.writeBigUInt64LE(options.size ?? 0n, 5)
      Buffer.from(options.sha ?? zero, "hex").copy(head, 13)
      head.writeUInt16LE(name.length, 45)
      const tail = Buffer.alloc(2)
      tail.writeUInt16LE(target.length, 0)
      return Buffer.concat([head, name, tail, target])
    }
    const manifest = (records: ReadonlyArray<Uint8Array>, header: { magic?: string; version?: number; count?: number; flags?: number } = {}) => {
      const head = Buffer.alloc(16)
      head.write(header.magic ?? "SFS1", 0, "latin1")
      head.writeUInt32LE(header.version ?? 1, 4)
      head.writeUInt32LE(header.count ?? records.length, 8)
      head.writeUInt32LE(header.flags ?? 0, 12)
      return Buffer.concat([head, ...records])
    }
    const valid = manifest([
      record(2, "a", { mode: 0o040755 }),
      record(1, "a/b", { size: 5n, sha: "ab".repeat(32) }),
      record(3, "l", { mode: 0o120777, size: 1n, target: "a" }),
    ])
    const decoded = decodeSfs1Manifest(valid)
    expect(decoded).toEqual([
      { path: "a", kind: "dir", mode: 0o040755, size: 0, sha256: zero },
      { path: "a/b", kind: "file", mode: 0o100644, size: 5, sha256: "ab".repeat(32) },
      { path: "l", kind: "symlink", mode: 0o120777, size: 1, sha256: zero, target: "a" },
    ])
    expect(Buffer.from(encodeSfs1Manifest(decoded)).equals(valid)).toBe(true)
    expect(decodeSfs1Manifest(manifest([]))).toEqual([])

    const file = record(1, "f")
    const malformed: ReadonlyArray<readonly [string, Uint8Array, RegExp]> = [
      ["short header", Buffer.alloc(15), /too short \(15 bytes\)/],
      ["magic", manifest([], { magic: "SFS2" }), /invalid SFS1 magic/],
      ["version", manifest([], { version: 2 }), /unsupported SFS1 version: 2/],
      ["entry limit", manifest([], { count: 1_000_001 }), /entry count 1000001 exceeds limit/],
      ["flags", manifest([], { flags: 1 }), /unsupported SFS1 flags: 1/],
      ["missing entry", manifest([], { count: 1 }), /truncated SFS1 entry 0/],
      ["second entry missing", manifest([file], { count: 2 }), /truncated SFS1 entry 1/],
      ["kind", manifest([record(9, "f")]), /invalid SFS1 entry kind byte: 9/],
      ["size", manifest([record(1, "f", { size: 2n ** 53n })]), /size exceeds MAX_SAFE_INTEGER/],
      ["cut path", manifest([record(1, "abc").subarray(0, 51)]), /truncated SFS1 path in entry 0/],
      ["cut target", manifest([record(3, "l", { target: "abcdef" }).subarray(0, 54)]), /truncated SFS1 target in entry 0/],
      ["trailing slash", manifest([record(2, "a/")]), /non-canonical SFS1 path: "a\/"/],
      ["leading slash", manifest([record(1, "/a")]), /non-canonical SFS1 path: "\/a"/],
      ["empty segment", manifest([record(1, "a//b")]), /invalid manifest path segment/],
      ["parent segment", manifest([record(1, "..")]), /invalid manifest path segment/],
      ["empty path", manifest([record(1, "")]), /cannot be empty/],
      ["duplicate", manifest([file, file]), /duplicate SFS1 path: "f"/],
      ["file target", manifest([record(1, "f", { target: "x" })]), /non-symlink SFS1 entry "f" has non-empty target/],
      ["trailing byte", Buffer.concat([manifest([file]), Buffer.alloc(1)]), /trailing bytes in SFS1 manifest \(1 bytes\)/],
      ["uncounted entry", manifest([file, record(1, "g")], { count: 1 }), /trailing bytes in SFS1 manifest \(50 bytes\)/],
      ["file with child", manifest([record(1, "a"), record(1, "a/b")]), /non-dir "a" has descendant "a\/b"/],
    ]
    for (const [name, bytes, message] of malformed) expect(() => decodeSfs1Manifest(bytes), name).toThrow(message)
    // A path that is not UTF-8 is an error, never replacement characters.
    expect(() => decodeSfs1Manifest(manifest([record(1, Uint8Array.of(0xff, 0xfe))]))).toThrow()
  })
})

describe("Git object identities", () => {
  const utf8 = (text: string) => new TextEncoder().encode(text)
  const object = (type: string, payload: Buffer) => createHash("sha1").update(type + " " + payload.length + "\0").update(payload).digest("hex")
  const row = (mode: string, name: string, oid: string) => Buffer.concat([Buffer.from(mode + " " + name + "\0", "utf8"), Buffer.from(oid, "hex")])
  const leaf = (path: string, over: Partial<TreeEntry> = {}): TreeEntry => ({ path, kind: "file", mode: 0o100644, size: 0, sha256: "0".repeat(64), ...over })

  it("reproduces published digests, blob IDs and the Pro Git example trees", () => {
    expect(sha1Hex(utf8(""))).toBe("da39a3ee5e6b4b0d3255bfef95601890afd80709")
    expect(sha1Hex(utf8("abc"))).toBe("a9993e364706816aba3e25717850c26c9cd0d89d")
    expect(sha256Hex(utf8(""))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    expect(sha256Hex(utf8("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(hashGitBlob(utf8(""))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391")
    expect(hashGitBlob(utf8("what is up, doc?"))).toBe("bd9dbf5aae1a3862dd1526723246b20206e5fc37")
    expect(hashGitBlob(utf8("hello world\n"))).toBe("3b18e512dba79e4c8300dd08aeb37f8e728b8dad")
    expect(hashGitBlob(utf8("test content\n"))).toBe("d670460b4b4aece5915caf5c68d12f560a9fe3e4")
    expect(computeGitTreeOid([], new Map())).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904")
    // Git has no empty directories: a tree of only directories is the empty tree.
    expect(computeGitTreeOid([leaf("empty", { kind: "dir" }), leaf("empty/nested", { kind: "dir" })], new Map()))
      .toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904")
    const version1 = hashGitBlob(utf8("version 1\n"))
    const version2 = hashGitBlob(utf8("version 2\n"))
    const added = hashGitBlob(utf8("new file\n"))
    expect([version1, version2, added]).toEqual([
      "83baae61804e65cc73a7201a7252750c76066a30", "1f7a7a472abf3dd9643fd615f6da379c4acb3e3a", "fa49b077972391ad58037050f2a75f74e3671e92"])
    expect(computeGitTreeOid([leaf("test.txt")], new Map([["test.txt", version1]]))).toBe("d8329fc1cc938780ffdd9f94e0d364e0ea74f579")
    expect(computeGitTreeOid([leaf("new.txt"), leaf("test.txt")], new Map([["new.txt", added], ["test.txt", version2]])))
      .toBe("0155eb4229851634a0f03eb265b69f5a2d56f341")
    expect(computeGitTreeOid(
      [leaf("test.txt"), leaf("bak", { kind: "dir" }), leaf("bak/test.txt"), leaf("new.txt")],
      new Map([["bak/test.txt", version1], ["new.txt", added], ["test.txt", version2]]),
    )).toBe("3c4e9cd789d88d8d89c1073707c3585e41b0e614")
  })

  it("orders tree rows by raw bytes with directories compared as if slash-terminated", () => {
    const script = hashGitBlob(utf8("#!/bin/sh\n"))
    const inner = hashGitBlob(utf8("inner\n"))
    const empty = hashGitBlob(utf8(""))
    const entries = [
      leaf("😀"), leaf("～"), leaf("link", { kind: "symlink", mode: 0o120777, target: "a.txt" }), leaf("ab"),
      leaf("a", { kind: "dir", mode: 0o040755 }), leaf("a/z"), leaf("a.txt", { mode: 0o100755 }), leaf("a-b", { mode: 0o100600 }),
    ]
    const blobs = new Map([["a.txt", script], ["a/z", inner], ["a-b", inner]])
    const subtree = object("tree", row("100644", "z", inner))
    // "a" the directory sorts as "a/": after "a-b" and "a.txt", before "ab". U+FF5E precedes U+1F600 in
    // UTF-8 although its UTF-16 code unit is larger. "ab" has no recorded blob and hashes as empty.
    const expected = object("tree", Buffer.concat([
      row("100644", "a-b", inner), row("100755", "a.txt", script), row("40000", "a", subtree), row("100644", "ab", empty),
      row("120000", "link", hashGitBlob(utf8("a.txt"))), row("100644", "～", empty), row("100644", "😀", empty),
    ]))
    expect(computeGitTreeOid(entries, blobs)).toBe(expected)
    expect(computeGitTreeOid([...entries].reverse(), blobs)).toBe(expected)
  })

  it("hashes a commit as the exact text Git stores, measured in bytes", () => {
    const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    const [first, second] = ["1".repeat(40), "2".repeat(40)]
    const who = "Ada Lovelace <ada@example.test> 1700000000 +0000"
    const base = { treeOid: tree, author: "Ada Lovelace", email: "ada@example.test", timestampSec: 1_700_000_000 }
    const text = (parents: string, message: string) => Buffer.from("tree " + tree + "\n" + parents + "author " + who + "\ncommitter " + who + "\n\n" + message, "utf8")
    const merge = computeGitCommitOid({ ...base, parentOids: [first, second], message: "Merge é\n\nbody" })
    expect(merge).toBe(object("commit", text("parent " + first + "\nparent " + second + "\n", "Merge é\n\nbody\n")))
    expect(computeGitCommitOid({ ...base, parentOids: [first, second], message: "Merge é\n\nbody\n" })).toBe(merge)
    expect(computeGitCommitOid({ ...base, parentOids: [second, first], message: "Merge é\n\nbody" })).not.toBe(merge)
    expect(computeGitCommitOid({ ...base, parentOids: [], message: "root" })).toBe(object("commit", text("", "root\n")))
    expect(computeGitCommitOid({ ...base, parentOids: [], message: "" })).toBe(object("commit", text("", "\n")))
  })
})
