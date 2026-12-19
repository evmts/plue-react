import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Effect, Result, Schema } from "effect"
import { it } from "vitest"
import { makeFetchHubClient } from "../src/client/HubClient.ts"
import { CiRun } from "../src/protocol/CiRun.ts"
import { type Changeset, type Sandbox, TerminalClientMessage, TerminalServerMessage, type User } from "../src/protocol/Schemas.ts"
import { CODE_MODE_SDK_CATALOG, handleCodeModeMcp, type JsonRpcRequest, type SandboxTerminalBridge, searchCatalog } from "../worker/CodeModeMcp.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import { handleSiteRequest, type SiteEnv } from "../worker/index.ts"

// Fixtures are built and results are checked outside the timed loop. The last
// computed result is checked again after timing, so a workload that goes wrong
// while it is being measured still fails.
function workload<T>(name: string, run: () => T, verify: (result: T) => void | Promise<void>) {
  it(name, async ({ bench }) => {
    let result = run()
    await verify(result)
    const { latency } = await bench(name, () => {
      result = run()
    }).run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    await verify(result)
  })
}

function asyncWorkload<T>(name: string, run: () => Promise<T>, verify: (result: T) => void | Promise<void>) {
  it(name, async ({ bench }) => {
    let result = await run()
    await verify(result)
    const { latency } = await bench(name, async () => {
      result = await run()
    }).run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    await verify(result)
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const at = 1_800_000_000_000
const member = (i: number, role: User["role"] = "user"): User => ({ id: "gh:" + i, login: "dev-" + i, avatarUrl: "", role })
const maintainer = member(9_999, "maintainer")
const record = (id: string, owner: User, overrides: Partial<Sandbox> = {}): Sandbox => ({
  id, kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
  ownerId: owner.id, ownerLogin: owner.login, status: "ready", headCommit: null, commits: [], lease: emptyLease(),
  createdAt: at, updatedAt: at, ...overrides,
})
const hosted = (repo: string, branch = "topic"): Partial<Sandbox> => ({ kind: "repo", repo: { org: "acme", repo, defaultBranch: "main" }, branch })
const admission = repositoryAdmission("acme/app,acme/lib,acme/web,acme/cli")
const statuses = ["starting", "ready", "sleeping", "stopping", "stopped", "recovery-required"] as const

// --- 1 & 2. The memory store ---
const records = list(2_000, i => record("sb-" + i, member(i % 200)))
const clashes = list(500, i => record("sb-" + i * 4, member(777)))

// 1
workload("store • insert 2,000 sandbox records once, refuse 500 clashing IDs and read each record back", () => {
  const store = makeMemoryHubStore()
  let kept = 0
  for (const sandbox of records) if (Effect.runSync(store.insertSandboxIfAbsent(sandbox)) === sandbox) kept++
  for (const sandbox of clashes) if (Effect.runSync(store.insertSandboxIfAbsent(sandbox)) === sandbox) kept++
  let found = 0
  for (const sandbox of records) if (Effect.runSync(store.getSandbox(sandbox.id)) === sandbox) found++
  return { kept, found, missing: Effect.runSync(store.getSandbox("sb-absent")) }
}, result => {
  assert.deepEqual(result, { kept: 2_000, found: 2_000, missing: null })
})

// 2
workload("journal • 10,000 conditional writes over 100 keys, every other one from a stale read", () => {
  const { journal } = makeMemoryHubStore()
  const held: Array<string | null> = list(100, () => null)
  let accepted = 0
  for (let i = 0; i < 10_000; i++) {
    const key = i % 100
    const value = "v" + i
    if (Effect.runSync(journal.compareAndSwap("receipt/" + key, i % 2 === 0 ? held[key] ?? null : "stale-" + i, value))) {
      accepted++
      held[key] = value
    }
  }
  return { accepted, first: Effect.runSync(journal.get("receipt/0")), even: Effect.runSync(journal.get("receipt/98")), odd: Effect.runSync(journal.get("receipt/99")) }
}, result => {
  // Even steps write even keys from a fresh read; odd steps always present a stale value.
  assert.deepEqual(result, { accepted: 5_000, first: "v9900", even: "v9998", odd: null })
})

// --- 3. Quota over 200 owners ---
// Each owner holds ten records: seven scratch sandboxes in rotating states, a shared main,
// a fork of a withdrawn repository and a fork that is stopping.
const owners = list(200, i => member(i))
const quotaStore = makeMemoryHubStore()
for (const owner of owners) {
  for (let j = 0; j < 10; j++) {
    const status = statuses[j % statuses.length] ?? "ready"
    const shape = j === 7 ? { ...hosted("app", "main"), isMain: true } : j === 8 ? hosted("gone") : j === 9 ? hosted("app") : {}
    Effect.runSync(quotaStore.saveSandbox(record("q-" + owner.id + "-" + j, owner, { ...shape, status })))
  }
}
// Charged: starting, ready, sleeping, stopping, starting again, and the stopping fork.
const chargedPerOwner = 6

// 3
asyncWorkload("quota • charge 200 owners for their sandboxes among 2,000 records through the store's counters", async () => {
  const hub = new HubCore({ store: quotaStore, admission, now: () => at })
  let total = 0
  let least = Number.POSITIVE_INFINITY
  for (const owner of owners) {
    const quota = await run(hub.quotaOf(owner))
    total += quota.activeSandboxes
    least = Math.min(least, quota.activeSandboxes)
  }
  return { total, least, idle: (await run(hub.quotaOf(maintainer))).activeSandboxes }
}, result => {
  assert.deepEqual(result, { total: owners.length * chargedPerOwner, least: chargedPerOwner, idle: 0 })
})

// --- 4. Changeset rows under contention ---
const swapSandboxes = [record("sw-live", member(1)), record("sw-stopping", member(1), { status: "stopping" })]
const swapRow = (i: number, status: Changeset["status"]): Changeset => ({
  id: "cs-swap-" + i, repo: { org: "acme", repo: "app", defaultBranch: "main" }, sandboxId: "sw-live", branch: "topic-" + i, baseBranch: "main",
  parentChangesetId: null, title: "Change " + i, status, commits: [], authorId: "gh:1", authorLogin: "dev-1", stackIndex: 0, createdAt: i, mergedAt: null,
})
const swapRows = list(1_000, i => ({ capturing: swapRow(i, "capturing"), open: swapRow(i, "open"), closed: swapRow(i, "closed") }))

// 4
workload("changesets • make 5,000 conditional writes to 1,000 rows, three in five fenced, duplicated or from a stale read", () => {
  const store = makeMemoryHubStore()
  for (const sandbox of swapSandboxes) Effect.runSync(store.saveSandbox(sandbox))
  const tally = { inserted: 0, opened: 0, refused: 0 }
  const swap = (id: string, expected: Changeset | null, next: Changeset, fence?: string) =>
    Effect.runSync(store.compareAndSwapChangeset(id, expected, next, fence))
  for (const { capturing, open, closed } of swapRows) {
    // A capture fenced on a sandbox that is stopping never starts.
    if (swap(capturing.id, null, capturing, "sw-stopping")) tally.inserted += 1_000_000
    else tally.refused++
    if (swap(capturing.id, null, capturing, "sw-live")) tally.inserted++
    // A duplicate insert and a writer holding the superseded row both lose.
    if (swap(capturing.id, null, open)) tally.inserted += 1_000_000
    else tally.refused++
    if (swap(capturing.id, capturing, open)) tally.opened++
    if (swap(capturing.id, capturing, closed)) tally.opened += 1_000_000
    else tally.refused++
  }
  const stored = Effect.runSync(store.listChangesets("acme/app"))
  return { ...tally, rows: stored.length, open: stored.filter(row => row.status === "open").length, last: Effect.runSync(store.getChangeset("cs-swap-999")) }
}, result => {
  assert.deepEqual(result, { inserted: 1_000, opened: 1_000, refused: 3_000, rows: 1_000, open: 1_000, last: swapRows[999]?.open })
  assert.equal(result.last, swapRows[999]?.open)
})

// --- 5. Sandbox lists ---
type Shape = "scratch" | "fork" | "cloud" | "withdrawn" | "stopped" | "main"
const listOwners = list(30, i => member(1_000 + i))
const listed: Array<{ readonly sandbox: Sandbox; readonly shape: Shape; readonly owner: User }> = list(600, i => {
  const owner = listOwners[i % listOwners.length] ?? maintainer
  const shape = (["scratch", "fork", "fork", "cloud", "withdrawn", "stopped"] as const)[i % 6] ?? "scratch"
  const overrides: Partial<Sandbox> = shape === "fork" ? hosted(i % 2 === 0 ? "app" : "lib")
    : shape === "cloud" ? hosted("app") : shape === "withdrawn" ? hosted("gone") : shape === "stopped" ? { status: "stopped" } : {}
  return { owner, shape, sandbox: record((shape === "cloud" ? "cloud-" : "l-") + i, owner, { ...overrides, updatedAt: 1_000 + i }) }
})
for (const repo of ["app", "lib"]) {
  listed.push({ owner: maintainer, shape: "main", sandbox: record("main-acme-" + repo, maintainer, { ...hosted(repo, "main"), isMain: true, updatedAt: repo === "app" ? 5 : 6 }) })
}
const listStore = makeMemoryHubStore()
for (const { sandbox } of listed) Effect.runSync(listStore.saveSandbox(sandbox))
const viewers = [...listOwners.slice(0, 9), maintainer]
const visibleTo = (viewer: User) => listed
  .filter(({ shape, owner }) => shape === "main" || shape === "fork" || (shape === "cloud" && owner === viewer) ||
    (shape === "scratch" && (owner === viewer || viewer === maintainer)))
  .sort((a, b) => Number(b.shape === "main") - Number(a.shape === "main") || b.sandbox.updatedAt - a.sandbox.updatedAt)
  .map(({ sandbox }) => sandbox.id)
const expectedLists = viewers.map(visibleTo)

// 5
asyncWorkload("lists • list 602 sandboxes for 10 viewers through the store's visibility query", async () => {
  const hub = new HubCore({ store: listStore, admission, now: () => at })
  const lists: string[][] = []
  for (const viewer of viewers) lists.push((await run(hub.listSandboxes(viewer))).map(sandbox => sandbox.id))
  return lists
}, lists => {
  assert.deepEqual(lists, expectedLists)
  assert.deepEqual([lists[0]?.length, lists[3]?.length, lists[9]?.length], [222, 222, 302])
  assert.deepEqual(lists[9]?.slice(0, 2), ["main-acme-lib", "main-acme-app"])
})

// --- 6. Lease records ---
const leaseHolders = list(100, i => member(2_000 + i))

// 6
asyncWorkload("leases • record 2,000 lease changes on 100 sandboxes, refusing a held lease on the half that are stopping", async () => {
  let clock = at
  const store = makeMemoryHubStore()
  const hub = new HubCore({ store, now: () => ++clock })
  for (const [i, owner] of leaseHolders.entries()) {
    Effect.runSync(store.saveSandbox(record("ls-" + i, owner, { status: i % 2 === 0 ? "ready" : "stopping" })))
  }
  const tally = { stored: 0, cleared: 0, refused: 0 }
  for (let round = 0; round < 10; round++) {
    for (const [i, owner] of leaseHolders.entries()) {
      const held = { driver: { type: "human" as const, id: owner.id, label: owner.login }, viewers: [], acquiredAt: round }
      const taken = await Effect.runPromise(Effect.result(hub.updateLease("ls-" + i, () => held)))
      if (!Result.isFailure(taken)) tally.stored += taken.success.lease.driver?.id === owner.id ? 1 : 1_000_000
      else if (taken.failure._tag === "ChangesetConflictError" && taken.failure.message === "Sandbox is no longer running.") tally.refused++
      const released = await Effect.runPromise(Effect.result(hub.updateLease("ls-" + i, () => emptyLease())))
      if (!Result.isFailure(released) && released.success.lease.driver === null && released.success.lease.viewers.length === 0) tally.cleared++
    }
  }
  return { tally, running: await run(store.getSandbox("ls-0")), stopping: await run(store.getSandbox("ls-1")) }
}, ({ tally, running, stopping }) => {
  assert.deepEqual(tally, { stored: 500, cleared: 1_000, refused: 500 })
  // A running sandbox's record moves with each change; one that is stopping keeps its empty lease and its timestamp.
  assert.deepEqual([running?.status, running?.lease, (running?.updatedAt ?? 0) > at], ["ready", emptyLease(), true])
  assert.deepEqual([stopping?.status, stopping?.lease, stopping?.updatedAt], ["stopping", emptyLease(), at])
})

// --- 7 & 8. Forks and commit receipts ---
const requestedBranches = ["feature/x y!", "--lead--", "plain", "!!!", "été", "  spaced out  "] as const
const cleanedBranches = ["feature/x-y", "lead", "plain", "fork", "t", "spaced-out"] as const
const roomy = { maxSandboxes: 1_000_000, maxForksPerDay: 1_000_000, maxComputeMinutesPerDay: 1_000_000, maxGlobalActiveSandboxes: 1_000_000 }

// 7
asyncWorkload("forks • fork one sandbox 300 times under branch names that need cleaning", async () => {
  const store = makeMemoryHubStore()
  const hub = new HubCore({ store, limits: roomy, now: () => at })
  const source = await run(hub.openSandbox(member(1), { kind: "empty" }))
  const branches: string[] = []
  for (let i = 0; i < 300; i++) {
    branches.push((await run(hub.forkSandbox(member(1), { sourceSandboxId: source.id, branch: requestedBranches[i % 6] ?? "" }))).branch)
  }
  return { branches, quota: await run(hub.quotaOf(member(1))), stored: (await run(store.listSandboxes())).length }
}, result => {
  assert.deepEqual(result.branches, list(300, i => cleanedBranches[i % 6]))
  assert.deepEqual([result.quota.activeSandboxes, result.quota.forksToday, result.stored], [301, 300, 301])
})

const shas = list(200, i => i.toString(16).padStart(40, "0"))

// 8
asyncWorkload("history • record 1,000 commit receipts for 200 distinct commits on one sandbox", async () => {
  let clock = at
  const hub = new HubCore({ store: makeMemoryHubStore(), now: () => ++clock })
  const sandbox = await run(hub.openSandbox(member(1), { kind: "empty" }))
  for (let i = 0; i < 1_000; i++) {
    await run(hub.recordCommit(member(1), sandbox.id, { sha: shas[(i * 7) % 200] ?? "", message: "m" + i, author: "", branch: "" }))
  }
  return run(hub.getSandbox(sandbox.id))
}, stored => {
  // 7 and 200 are coprime, so the first 200 receipts name every commit once, in this order.
  assert.deepEqual(stored.commits.map(commit => commit.sha), list(200, i => shas[(i * 7) % 200]))
  assert.deepEqual([stored.headCommit?.sha, stored.headCommit?.message, stored.headCommit?.author], [shas[(999 * 7) % 200], "m999", "dev-1"])
  assert.deepEqual(stored.commits[0], { sha: shas[0], message: "m0", author: "dev-1", branch: "scratch", timestamp: stored.commits[0]?.timestamp })
})

// --- 9, 10 & 11. Code Mode ---
const queries = ["fork", "TERMINAL", " sha256 ", "ci", "merge", "smithers.", "", "Promise<", "quota", "zzz", "  Changeset"] as const
// One haystack per method; no query contains the separator.
const haystacks = CODE_MODE_SDK_CATALOG.map(entry => [entry.name, entry.category, entry.description, entry.signature].join("\u0000").toLowerCase())
const matchesFor = (query: string) => haystacks.filter(haystack => haystack.includes(query.trim().toLowerCase())).length
const expectedMatches = queries.map(matchesFor)

// 9
workload("code mode • search the SDK catalog 5,500 times with 11 queries", () => {
  const counts = queries.map(() => 0)
  for (let i = 0; i < 5_500; i++) counts[i % queries.length] = (counts[i % queries.length] ?? 0) + searchCatalog(queries[i % queries.length]).length
  return counts
}, counts => {
  assert.deepEqual(counts, expectedMatches.map(matches => matches * 500))
  assert.deepEqual([matchesFor(""), matchesFor("zzz")], [CODE_MODE_SDK_CATALOG.length, 0])
  assert(matchesFor("fork") >= 1 && matchesFor("fork") < CODE_MODE_SDK_CATALOG.length)
})

const offline = () => Effect.fail(new Error("These workloads run no commands."))
const terminal: SandboxTerminalBridge = { exec: offline, screen: offline, send: offline }
const rpcHub = new HubCore({ store: makeMemoryHubStore() })
const rpc = (request: JsonRpcRequest) => run(handleCodeModeMcp(rpcHub, terminal, member(1), request))
const methods = ["initialize", "ping", "notifications/initialized", "tools/list", "resources/list"] as const

// 10
asyncWorkload("code mode • answer 1,000 handshakes, pings, tool listings and unknown methods", async () => {
  const tally = { results: 0, unknown: 0, tools: 0, echoed: 0 }
  for (let i = 0; i < 1_000; i++) {
    const answer = await rpc({ jsonrpc: "2.0", id: i, method: methods[i % 5] ?? "ping" })
    if (answer.id === i) tally.echoed++
    if (answer.error?.code === -32601) tally.unknown++
    else if (answer.result !== undefined) tally.results++
    const tools = (answer.result as { readonly tools?: ReadonlyArray<unknown> } | undefined)?.tools
    if (tools !== undefined) tally.tools += tools.length
  }
  return tally
}, tally => {
  assert.deepEqual(tally, { results: 800, unknown: 200, tools: 400, echoed: 1_000 })
})

// 11
asyncWorkload("code mode • print the matching methods for 550 search tool calls", async () => {
  const blocks = queries.map(() => 0)
  for (let i = 0; i < 550; i++) {
    const answer = await rpc({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "smithers_search", arguments: { query: queries[i % queries.length] } } })
    const text = (answer.result as { readonly content: ReadonlyArray<{ readonly text: string }> }).content[0]?.text ?? ""
    blocks[i % queries.length] = (blocks[i % queries.length] ?? 0) + (text === "No matching SDK methods." ? 0 : text.split("\n\n").length)
  }
  return blocks
}, blocks => {
  assert.deepEqual(blocks, expectedMatches.map(matches => matches * 50))
})

// --- 12 & 13. Wire contracts ---
const lease = { driver: { type: "human", id: "gh:1", label: "dev-1" }, viewers: [{ type: "agent", id: "bot", label: "bot" }], acquiredAt: 5 }
const clientFrames: ReadonlyArray<unknown> = [
  { type: "input", data: "ls -la\r" }, { type: "resize", cols: 120, rows: 36 }, { type: "claim_driver" }, { type: "release_driver" }, { type: "ping", ts: 7 },
]
const hubFrames: ReadonlyArray<unknown> = [
  { type: "output", data: "total 0\r\n" }, { type: "replay", data: "$ ", cols: 120, rows: 36 }, { type: "lease", lease, youAreDriver: true, canDrive: true },
  { type: "commit", sandboxId: "sb-1", commit: { sha: "a".repeat(40), message: "m", author: "dev-1", branch: "topic", timestamp: 9 } },
  { type: "status", status: "stopped", message: "Terminal session ended." }, { type: "error", code: "not_driver", message: "Read-only." }, { type: "pong", ts: 7 },
]
const malformed: ReadonlyArray<unknown> = [{ type: "input" }, { type: "resize", cols: "120", rows: 36 }, { type: "explode" }, null, { type: "ping", ts: "7" }]
const fromClient = Schema.decodeUnknownSync(TerminalClientMessage)
const fromHub = Schema.decodeUnknownSync(TerminalServerMessage)

// 12
workload("wire • decode 6,000 terminal frames and refuse 500 malformed ones", () => {
  const tally = { client: 0, hub: 0, refused: 0, last: undefined as unknown }
  for (let i = 0; i < 2_500; i++) {
    fromClient(clientFrames[i % clientFrames.length])
    tally.client++
  }
  for (let i = 0; i < 3_500; i++) {
    tally.last = fromHub(hubFrames[i % hubFrames.length])
    tally.hub++
  }
  for (let i = 0; i < 500; i++) {
    try {
      fromClient(malformed[i % malformed.length])
    } catch {
      tally.refused++
    }
  }
  return tally
}, tally => {
  assert.deepEqual(tally, { client: 2_500, hub: 3_500, refused: 500, last: hubFrames[6] })
  assert.deepEqual(fromHub(hubFrames[2]), hubFrames[2])
})

const ciStatuses = ["waiting", "running", "ran", "hit", "failed", "skipped"] as const
const ciRuns = list(200, i => ({
  id: "run-" + i, title: "acme/app #" + i, status: (["running", "passed", "failed", "interrupted"] as const)[i % 4], durationMs: i * 1_000.5, revision: i,
  results: list(50, j => ({
    label: "//pkg/" + j + ":test", status: ciStatuses[(i + j) % 6], ...(j % 2 === 0 ? { needs: ["//pkg/" + (j + 1) + ":test"] } : {}),
    ...(j % 3 === 0 ? { durationMs: j * 10 } : {}), ...(j % 5 === 0 ? { savedMs: j * 100 } : {}),
  })),
}))
const decodeRun = Schema.decodeUnknownSync(CiRun)

// 13
workload("wire • decode 200 CI runs of 50 results each", () => {
  let results = 0
  let last: unknown
  for (const ciRun of ciRuns) {
    const decoded = decodeRun(ciRun)
    results += decoded.results.length
    last = decoded
  }
  return { results, last }
}, result => {
  assert.equal(result.results, 10_000)
  assert.deepEqual(result.last, ciRuns[199])
  assert.throws(() => decodeRun({ ...ciRuns[0], durationMs: -1 }))
})

// --- 14. The site worker ---
const shell = "<!doctype html><title>shell</title>\n"
const site: SiteEnv = {
  ASSETS: {
    fetch: async request => new URL(request.url).pathname === "/index.html"
      ? new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } })
      : new Response("Not found", { status: 404 }),
  },
  SH_API: { fetch: async () => { throw new Error("A page request must never reach the API.") } },
}
const visits = list(3_000, i => new Request("https://sh.test" +
  (i % 3 === 0 ? "/owner-" + i + "/repo-" + i : i % 3 === 1 ? "/assets/chunk-" + i + ".js" : "/owner-" + i + "/repo/src/file-" + i + ".css")))

// 14
asyncWorkload("site • answer 3,000 paths with no file behind them as the shell or a plain 404", async () => {
  const tally = { shell: 0, missing: 0, sealed: 0 }
  for (const visit of visits) {
    const response = await handleSiteRequest(visit, site)
    if (response.status === 200) tally.shell++
    else if (response.status === 404) tally.missing++
    if (response.headers.get("x-frame-options") === "DENY") tally.sealed++
  }
  return tally
}, async tally => {
  assert.deepEqual(tally, { shell: 1_000, missing: 2_000, sealed: 1_000 })
  const [page, asset] = [await handleSiteRequest(new Request("https://sh.test/owner-0/repo-0"), site), await handleSiteRequest(new Request("https://sh.test/assets/chunk-1.js"), site)]
  assert.deepEqual([await page.text(), page.headers.get("cache-control"), await asset.text()], [shell, "public, max-age=0, must-revalidate", "Not found"])
})

// --- 15. Merge authority ---
const mergeStore = makeMemoryHubStore()
const unverified: Changeset = {
  id: "cs-unverified", repo: { org: "acme", repo: "app", defaultBranch: "main" }, sandboxId: "sb-1", branch: "topic", baseBranch: "main",
  parentChangesetId: null, title: "Change", status: "open", commits: [], authorId: "gh:1", authorLogin: "dev-1", stackIndex: 0, createdAt: 1, mergedAt: null,
}
Effect.runSync(mergeStore.saveChangeset(unverified))
const mergeHub = new HubCore({ store: mergeStore, admission })
const attempts = [
  () => mergeHub.mergeChangeset(maintainer, "cs-unverified"),
  () => mergeHub.mergeChangeset(member(1), "cs-unverified", "person"),
  () => mergeHub.mergeChangeset(maintainer, "cs-missing", "person"),
  () => mergeHub.mergeChangeset(maintainer, "cs-unverified", "person"),
] as const

// 15
asyncWorkload("merge • refuse 2,000 merges by agents, by non-maintainers, of unknown changesets and of unverified ones", async () => {
  const reasons = new Map<string, number>()
  for (let i = 0; i < 2_000; i++) {
    const attempt = attempts[i % 4]
    if (attempt === undefined) continue
    const result = await Effect.runPromise(Effect.result(attempt()))
    const reason = Result.isFailure(result)
      ? result.failure._tag + ":" + (result.failure._tag === "ForbiddenError" ? result.failure.code : result.failure._tag === "ChangesetNotFoundError" ? result.failure.changesetId : result.failure.message)
      : "merged"
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  return Object.fromEntries(reasons)
}, async reasons => {
  assert.deepEqual(reasons, {
    "ForbiddenError:person_required": 500, "ForbiddenError:maintainer_required": 500,
    "ChangesetNotFoundError:cs-missing": 500, "ChangesetConflictError:Changeset has no verified storage snapshot.": 500,
  })
  assert.equal(await run(mergeStore.getChangeset("cs-unverified")), unverified)
})

// --- 16. Reading a sandbox that needs recovery ---
// Fifty owners each hold a running sandbox and one that needs recovery. With no storage
// authority configured, only its owner may read the latter.
const readers = list(50, i => member(3_000 + i))
const readStore = makeMemoryHubStore()
for (const [i, owner] of readers.entries()) {
  Effect.runSync(readStore.saveSandbox(record("rd-live-" + i, owner)))
  Effect.runSync(readStore.saveSandbox(record("rd-lost-" + i, owner, { status: "recovery-required" })))
}
const readHub = new HubCore({ store: readStore, now: () => at })

// 16
asyncWorkload("reads • answer 3,000 sandbox reads by owners, strangers and a maintainer, withholding what needs recovery from all but its owner", async () => {
  const tally = { read: 0, recovered: 0, withheld: 0, missing: 0 }
  for (let i = 0; i < 3_000; i++) {
    const holder = i % 50
    // Two reads in five are of a running sandbox, two of one needing recovery, one of nothing.
    const target = i % 5
    const reader = i % 3 === 0 ? readers[holder] : i % 3 === 1 ? readers[(holder + 1) % 50] : maintainer
    if (reader === undefined) continue
    const id = (target < 2 ? "rd-live-" : target < 4 ? "rd-lost-" : "rd-gone-") + holder
    const result = await Effect.runPromise(Effect.result(readHub.getSandboxForUser(reader, id)))
    if (!Result.isFailure(result)) {
      if (result.success.id === id) tally.read++
      if (result.success.status === "recovery-required" && result.success.ownerId === reader.id) tally.recovered++
    } else if (result.failure._tag === "ForbiddenError" && result.failure.code === "sandbox_read_only") tally.withheld++
    else if (result.failure._tag === "SandboxNotFoundError" && result.failure.sandboxId === id) tally.missing++
  }
  return tally
}, async tally => {
  // Each of the 15 pairings of target and reader occurs 200 times: 6 read a running sandbox,
  // 2 are an owner reading their own lost one, 4 are someone else's lost one and 3 find nothing.
  assert.deepEqual(tally, { read: 1_600, recovered: 400, withheld: 800, missing: 600 })
  const refused = await Effect.runPromise(Effect.result(readHub.getSandboxForUser(maintainer, "rd-lost-0")))
  assert(Result.isFailure(refused) && refused.failure._tag === "ForbiddenError")
  assert.deepEqual([refused.failure.code, refused.failure.message], ["sandbox_read_only", "Sandbox is unavailable."])
})

// --- 17. Shared terminal sessions ---
const shared = record("sb-shared", member(0))
const watch = (coordinator: SandboxSessionCoordinator, who: User) => {
  const seen = { leases: 0, errors: 0 }
  coordinator.attach("tab-" + who.id, {
    socket: {
      send: raw => {
        if (raw.startsWith("{\"type\":\"lease\"")) seen.leases++
        else if (raw.startsWith("{\"type\":\"error\"")) seen.errors++
      },
      close: () => {},
    },
    user: who, principal: { type: "human", id: who.id, label: who.login },
  }, shared)
  return seen
}

// 17
workload("terminal • hand the keyboard between an owner and a maintainer 1,000 times in front of 30 viewers", () => {
  let recorded = 0
  let typed = 0
  const coordinator = new SandboxSessionCoordinator({ write: () => { typed++ }, resize: () => {}, replay: () => ({ data: "", cols: 120, rows: 36 }) }, () => { recorded++ })
  const owner = watch(coordinator, member(0))
  const boss = watch(coordinator, maintainer)
  const viewers = list(30, i => watch(coordinator, member(100 + i)))
  for (let i = 0; i < 1_000; i++) {
    coordinator.handleClientMessage("tab-" + maintainer.id, { type: "claim_driver" })
    coordinator.handleClientMessage("tab-gh:0", { type: "claim_driver" })
    coordinator.handleClientMessage("tab-gh:0", { type: "input", data: "refused" })
    coordinator.handleClientMessage("tab-" + maintainer.id, { type: "input", data: "ls\r" })
    coordinator.handleClientMessage("tab-" + maintainer.id, { type: "release_driver" })
    coordinator.handleClientMessage("tab-gh:0", { type: "claim_driver" })
  }
  return { recorded, typed, owner, boss, last: viewers[29], lease: coordinator.lease }
}, result => {
  // 32 arrivals, then a forced claim, a release and a claim per round.
  assert.deepEqual([result.recorded, result.typed], [32 + 3_000, 1_000])
  // Each round the owner is told once that the seat is taken and once that it is read-only.
  assert.deepEqual([result.owner.errors, result.boss.errors, result.last?.errors], [2_000, 0, 0])
  assert.deepEqual([result.owner.leases, result.last?.leases], [32 + 3_000, 1 + 3_000])
  assert.deepEqual([result.lease.driver?.id, result.lease.viewers.length], ["gh:0", 31])
})

// --- 18. Changeset lists ---
const repos = ["app", "lib", "web", "cli"] as const
const changesetStore = makeMemoryHubStore()
for (let i = 0; i < 2_000; i++) {
  Effect.runSync(changesetStore.saveChangeset({
    ...unverified, id: "cs-" + i, repo: { org: i % 8 < 4 ? "acme" : "ACME", repo: repos[i % 4] ?? "app", defaultBranch: "main" },
    stackIndex: i % 5, createdAt: (i * 7_919) % 1_000,
  }))
}

// 18
workload("changesets • list 2,000 changesets in stack order, for each of 4 repositories and all together", () => {
  const lists = repos.map(repo => Effect.runSync(changesetStore.listChangesets("Acme/" + repo)))
  return { lists, all: Effect.runSync(changesetStore.listChangesets()) }
}, ({ lists, all }) => {
  assert.deepEqual([...lists.map(entries => entries.length), all.length], [500, 500, 500, 500, 2_000])
  for (const [index, entries] of [...lists, all].entries()) {
    for (let i = 1; i < entries.length; i++) {
      const [before, after] = [entries[i - 1], entries[i]]
      assert(before !== undefined && after !== undefined)
      const order = before.stackIndex - after.stackIndex || before.createdAt - after.createdAt || Number(before.id.slice(3)) - Number(after.id.slice(3))
      assert(order < 0, "Out of order at " + i + " in list " + index)
      if (index < 4) assert.equal(after.repo.repo, repos[index])
    }
  }
})

// --- 19. Opening sandboxes ---
const branches = [undefined, "main", "topic-0", "topic-1", "topic-2", "topic-3", "topic-4", "topic-5", "topic-6", " topic-0 "] as const
const openings = list(3_000, i => {
  const who = member(i % 20)
  if (i % 5 === 0) return { who, key: "scratch of " + who.login, request: { kind: "empty" as const } }
  const repo = repos[i % 4] ?? "app"
  const branch = branches[i % 10]
  const settled = branch === undefined || branch === "main" ? "main" : branch.trim()
  return {
    who, key: repo + " at " + settled,
    request: { kind: "repo" as const, org: i % 2 === 0 ? "ACME" : " acme ", repo: i % 3 === 0 ? repo + ".git" : repo.toUpperCase(), ...(branch === undefined ? {} : { branch }) },
  }
})
const expectedSandboxes = new Set(openings.map(opening => opening.key)).size

// 19
asyncWorkload("opening • resolve 3,000 open requests from 20 people to the sandboxes they name", async () => {
  const store = makeMemoryHubStore()
  const hub = new HubCore({ store, admission, limits: roomy, now: () => at })
  const resolved = new Map<string, string>()
  let moved = 0
  for (const opening of openings) {
    const sandbox = await run(hub.openSandbox(opening.who, opening.request))
    if ((resolved.get(opening.key) ?? sandbox.id) !== sandbox.id) moved++
    resolved.set(opening.key, sandbox.id)
  }
  return { moved, distinct: new Set(resolved.values()).size, stored: (await run(store.listSandboxes())).length, main: resolved.get("lib at main") }
}, result => {
  // Request 1 is the first to name a default branch: lib, spelled " acme " / "LIB" / "main".
  assert.deepEqual(result, { moved: 0, distinct: expectedSandboxes, stored: expectedSandboxes, main: "main-acme-lib" })
})

// --- 20. The hub client over loopback HTTP ---
let served = 0
const server = http.createServer((request, response) => {
  request.resume()
  request.on("end", () => {
    served++
    const path = (request.url ?? "").split("?")[0] ?? ""
    const answer: readonly [number, unknown] = path === "/api/sandboxes" ? [200, { sandboxes: [], quota: { activeSandboxes: 0 } }]
      : path === "/api/sandboxes/open" ? [201, { sandbox: { id: "sb-1" }, quota: { activeSandboxes: 1 } }]
      : path.endsWith("/exec") ? [403, { error: "ForbiddenError", code: "sandbox_read_only", message: "Read-only." }]
      : [404, { error: "not_found", message: "Route not found." }]
    response.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]))
  })
})
await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve) })
server.unref()
const client = makeFetchHubClient({ baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port, token: "bench-token" })

// 20
asyncWorkload("client • make 300 hub client calls over loopback HTTP and map each answer", async () => {
  const tally = { lists: 0, opened: 0, refused: 0, other: 0 }
  for (let i = 0; i < 100; i++) {
    const [roster, opened, ran] = [
      await Effect.runPromise(Effect.result(client.listSandboxes({ kind: "repo" }))),
      await Effect.runPromise(Effect.result(client.openSandbox({ kind: "empty" }))),
      await Effect.runPromise(Effect.result(client.execSandbox("sb " + i, "ls"))),
    ]
    if (!Result.isFailure(roster) && roster.success.sandboxes.length === 0) tally.lists++
    if (!Result.isFailure(opened) && opened.success.sandbox.id === "sb-1") tally.opened++
    if (Result.isFailure(ran) && ran.failure.status === 403 && ran.failure.code === "sandbox_read_only" && ran.failure.message === "Read-only.") tally.refused++
    else tally.other++
  }
  return tally
}, tally => {
  assert.deepEqual(tally, { lists: 100, opened: 100, refused: 100, other: 0 })
  assert(served >= 300 && served % 300 === 0, "Every call must reach the server exactly once: " + served)
})
