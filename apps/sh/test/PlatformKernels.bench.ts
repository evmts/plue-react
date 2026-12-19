import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect, Layer, ManagedRuntime } from "effect"
import { it } from "vitest"
import { buildSlackPayload, buildTelegramText } from "../src/canary/alerts.ts"
import { detectProxyErrorPage } from "../src/canary/runner.ts"
import { evaluateTransitions, SqliteCanaryStore } from "../src/canary/state.ts"
import type {
  CanaryAlertBatch,
  CanaryReport,
  ProbeAlertState,
  ProbeResult,
  ProbeStateTransition,
} from "../src/canary/types.ts"
import type { CiResult } from "../src/protocol/CiRun.ts"
import { canonicalSlug, hostingRepositorySlug } from "../src/protocol/Repository.ts"
import type { Changeset, CommitInfo, Sandbox, User } from "../src/protocol/Schemas.ts"
import { delegateStorageRequest } from "../worker/BoxStorageScope.ts"
import { reconcileChangesetMerge } from "../worker/ChangesetReconciliation.ts"
import { deriveCitcHubSecret, handleCitcHubHttp, mintCitcToken } from "../worker/CitcBridge.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { makeDurableObjectHubStore } from "../worker/HubObject.ts"
import { treeBytes } from "../worker/PublicSource.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { httpCategory, requestRoute } from "../worker/RequestTelemetry.ts"
import type { SandboxExecutionDescriptor } from "../worker/SandboxExecution.ts"
import { signAuthToken, verifyAuthToken } from "../worker/citc/Auth.ts"
import { makeDoSqlExecutor } from "../worker/citc/DoSqlMetadata.ts"
import { gitObjectHash } from "../worker/citc/GitFormat.ts"
import {
  Hub,
  HubLive,
  MetadataStoreMemory,
  ObjectStoreMemory,
} from "../worker/citc/index.ts"
import { digest, type Sql } from "../worker/cloud/Cache.ts"
import { ciViews } from "../worker/cloud/CiView.ts"
import { ceiling, spendable } from "../worker/cloud/Cost.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"
import { teamClassifier, type TeamClassifierRow } from "../worker/cloud/TeamClassifier.ts"

// Build fixtures and verify outputs outside the timed loop, keeping the last
// computed result observable and re-verified after benchmarking.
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

const makeSha = (n: number): string => n.toString(16).padStart(64, "0")
const makeOid = (n: number): string => n.toString(16).padStart(40, "0")

function makeSql(): {
  readonly db: DatabaseSync
  readonly sql: Sql
  readonly transactionSync: <A>(body: () => A) => A
} {
  const db = new DatabaseSync(":memory:")
  const sql: Sql = {
    exec(query: string, ...args: unknown[]) {
      if (args.length === 0 && query.includes(";")) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
      return { toArray: () => rows }
    },
  }
  const transactionSync = <A>(body: () => A): A => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = body()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return { db, sql, transactionSync }
}

// --- 1. DurableObjectHubStore SQLite visibility, quota, and lookup workload ---
const hubBenchHandle = makeSql()
const hubBenchStore = makeDurableObjectHubStore(hubBenchHandle.sql, hubBenchHandle.transactionSync)
const hubBenchQueries = (() => {
  const {
    listVisibleSandboxes,
    countActiveSandboxesForUser,
    countGlobalActiveSandboxes,
    findActiveRepoSandbox,
    findActiveEmptySandbox,
  } = hubBenchStore
  if (
    !listVisibleSandboxes ||
    !countActiveSandboxesForUser ||
    !countGlobalActiveSandboxes ||
    !findActiveRepoSandbox ||
    !findActiveEmptySandbox
  ) {
    throw new Error("Expected DurableObjectHubStore to expose SQLite visibility, quota, and index methods")
  }
  return {
    listVisibleSandboxes,
    countActiveSandboxesForUser,
    countGlobalActiveSandboxes,
    findActiveRepoSandbox,
    findActiveEmptySandbox,
  }
})()
const hubBenchBaseTs = Date.UTC(2026, 11, 18, 12, 0, 0)
const hubBenchBoxes: Array<Sandbox> = Array.from({ length: 200 }, (_, i) => {
  if (i === 0) {
    return {
      id: "main-acme-bench",
      kind: "repo",
      repo: { org: "acme", repo: "bench", defaultBranch: "main" },
      branch: "main",
      isMain: true,
      parentSandboxId: null,
      ownerId: "gh:u-0",
      ownerLogin: "u-0",
      status: "ready",
      headCommit: null,
      commits: [],
      lease: emptyLease(),
      createdAt: hubBenchBaseTs,
      updatedAt: hubBenchBaseTs,
    }
  }
  const ownerIdx = i % 20
  const isStopped = i % 10 === 0
  const isCloud = i % 10 === 1
  const isEmpty = i % 10 === 2
  return {
    id: isCloud ? `cloud-bench-${i}` : `sb-bench-${i}`,
    kind: isEmpty ? "empty" : "repo",
    repo: isEmpty ? null : { org: "acme", repo: "bench", defaultBranch: "main" },
    branch: isEmpty ? "scratch" : `fork-${i}`,
    isMain: false,
    parentSandboxId: isEmpty ? null : "main-acme-bench",
    ownerId: `gh:u-${ownerIdx}`,
    ownerLogin: `u-${ownerIdx}`,
    status: isStopped ? "stopped" : "ready",
    headCommit: null,
    commits: [],
    lease: emptyLease(),
    createdAt: hubBenchBaseTs,
    updatedAt: hubBenchBaseTs + i,
  }
})
for (const sb of hubBenchBoxes) {
  Effect.runSync(hubBenchStore.saveSandbox(sb))
}
const hubBenchExpectedMaintVisible = hubBenchBoxes.filter(
  (s) => s.status !== "stopped" && (!s.id.startsWith("cloud-") || s.ownerId === "gh:u-0"),
).length
const hubBenchExpectedUserVisible = hubBenchBoxes.filter(
  (s) =>
    s.status !== "stopped" &&
    (!s.id.startsWith("cloud-") || s.ownerId === "gh:u-1") &&
    (s.kind !== "empty" || s.ownerId === "gh:u-1"),
).length
const hubBenchExpectedGlobalActive = hubBenchBoxes.filter(
  (s) => !s.isMain && !["stopped", "stopping", "recovery-required"].includes(s.status),
).length
const hubBenchExpectedUserActiveSum = Array.from({ length: 20 }, (_, u) =>
  hubBenchBoxes.filter(
    (s) => s.ownerId === `gh:u-${u}` && !s.isMain && s.status !== "stopped" && s.status !== "recovery-required",
  ).length,
).reduce((acc, n) => acc + n, 0)

// 1
workload("hub-store • run 200-box DurableObjectHubStore SQLite visibility, quota, and index queries", () => {
  const maintVisible = Effect.runSync(
    hubBenchQueries.listVisibleSandboxes({ userId: "gh:u-0", isMaintainer: true }),
  ).length
  const userVisible = Effect.runSync(
    hubBenchQueries.listVisibleSandboxes({ userId: "gh:u-1", isMaintainer: false }),
  ).length
  let userActiveSum = 0
  for (let u = 0; u < 20; u++) {
    userActiveSum += Effect.runSync(
      hubBenchQueries.countActiveSandboxesForUser(`gh:u-${u}`, (o, r) => `${o}/${r}` === "acme/bench"),
    )
  }
  const globalActive = Effect.runSync(hubBenchQueries.countGlobalActiveSandboxes())
  const mainId = Effect.runSync(hubBenchQueries.findActiveRepoSandbox("acme/bench", true))?.id ?? ""
  const emptyId = Effect.runSync(hubBenchQueries.findActiveEmptySandbox("gh:u-2"))?.id ?? ""
  return { maintVisible, userVisible, userActiveSum, globalActive, mainId, emptyId }
}, ({ maintVisible, userVisible, userActiveSum, globalActive, mainId, emptyId }) => {
  assert.equal(maintVisible, hubBenchExpectedMaintVisible)
  assert.equal(userVisible, hubBenchExpectedUserVisible)
  assert.equal(userActiveSum, hubBenchExpectedUserActiveSum)
  assert.equal(globalActive, hubBenchExpectedGlobalActive)
  assert.equal(mainId, "main-acme-bench")
  assert(emptyId.startsWith("sb-bench-"))
})

// --- 2. HubCore multi-user open, fork, commit, two-phase stop, and quota accounting ---
const hubCoreAdmission = repositoryAdmission("acme/core", new Set(["will"]))
const hubCoreMaint: User = { id: "gh:will", login: "will", avatarUrl: "", role: "maintainer" }
const hubCoreUsers: ReadonlyArray<User> = Array.from({ length: 25 }, (_, i) => ({
  id: `gh:dev-${i}`,
  login: `dev-${i}`,
  avatarUrl: "",
  role: "user",
}))

// 2
asyncWorkload("hub-core • run 25 full user fork, commit, and two-phase stop lifecycles", async () => {
  let clock = 1_700_000_000_000
  const hub = new HubCore({ store: makeMemoryHubStore(), admission: hubCoreAdmission, now: () => clock })
  const main = await Effect.runPromise(hub.openSandbox(hubCoreMaint, { kind: "repo", org: "acme", repo: "core" }))
  let forksCreated = 0
  let commitsRecorded = 0
  let stoppedCount = 0
  let finalActiveSum = 0

  for (let i = 0; i < hubCoreUsers.length; i++) {
    const user = hubCoreUsers[i]!
    clock += 1_000
    const fork = await Effect.runPromise(hub.forkSandbox(user, { sourceSandboxId: main.id, branch: `feat-${i}` }))
    forksCreated += 1
    await Effect.runPromise(
      hub.recordCommit(user, fork.id, {
        sha: makeOid(i + 1),
        message: `commit ${i}`,
        author: user.login,
        branch: fork.branch,
        timestamp: clock,
      }),
    )
    commitsRecorded += 1
    clock += 65_000
    const pending = await Effect.runPromise(hub.requestStopSandbox(user, fork.id))
    const finished = await Effect.runPromise(
      hub.finalizeStopSandbox(user, fork.id, {
        sandboxId: fork.id,
        operationId: pending.stopOperationId!,
        checkpointKind: "pristine",
        checkpointId: `cp-${i}`,
        computeStopped: true,
      }),
    )
    if (finished.status === "stopped") stoppedCount += 1
    finalActiveSum += (await Effect.runPromise(hub.quotaOf(user))).activeSandboxes
  }
  return { forksCreated, commitsRecorded, stoppedCount, finalActiveSum }
}, ({ forksCreated, commitsRecorded, stoppedCount, finalActiveSum }) => {
  assert.equal(forksCreated, 25)
  assert.equal(commitsRecorded, 25)
  assert.equal(stoppedCount, 25)
  assert.equal(finalActiveSum, 0)
})

// --- 3. Cloud Gifts SQLite redemption, check activation, and fork reservation ---
const giftBenchCode = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"
const giftBenchWrongCode = "ZbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"
const giftBenchOverhead = 1_000
const giftBenchUnit = ceiling(900, giftBenchOverhead)
const giftBenchForkBudget = Math.ceil((100 * giftBenchUnit * 5) / 4) + 5
const giftBenchExpectedForkLimit = Math.floor(spendable(giftBenchForkBudget) / giftBenchUnit)
const giftBenchNow = 1_700_000_000_000
const giftBenchRawOffer = JSON.stringify({
  team: "bench-team",
  repo: "acme/gift-bench",
  members: ["p-alice", "p-bob"],
  fundingId: "bench-gift-1",
  codeHash: digest(giftBenchCode),
  redeemBy: giftBenchNow + 86_400_000,
  forkMicroUsd: giftBenchForkBudget,
  ciMicroUsd: giftBenchForkBudget,
  overheadMicroUsd: giftBenchOverhead,
})
const giftBenchAdmission = repositoryAdmission("acme/gift-bench", new Set(["will"]))

// 3
workload("cloud-gifts • run SQLite gift redemption, dual-check activation, and 100 fork reservations", () => {
  const { sql, transactionSync } = makeSql()
  const gifts = cloudGifts(sql, giftBenchRawOffer, giftBenchAdmission, transactionSync)!
  const wrongRejected = gifts.redeem("p-alice", giftBenchWrongCode, giftBenchNow)
  const redeemed = gifts.redeem("p-alice", giftBenchCode, giftBenchNow + 10)
  const localOk = gifts.recordCheck("local_agent", giftBenchNow + 20, { person: "p-alice" })
  const hostedOk = gifts.recordCheck("hosted_github", giftBenchNow + 30, { person: "p-bob" })
  let reserved = 0
  for (let i = 0; i < giftBenchExpectedForkLimit; i++) {
    if (gifts.reserve("p-alice", "acme/gift-bench", giftBenchNow + 40 + i, () => {})) reserved += 1
  }
  const overLimit = gifts.reserve("p-alice", "acme/gift-bench", giftBenchNow + 500, () => {})
  const finalStatus = gifts.status("p-alice", giftBenchNow + 600)
  return { wrongRejected, redeemed, localOk, hostedOk, reserved, overLimit, finalStatus }
}, ({ wrongRejected, redeemed, localOk, hostedOk, reserved, overLimit, finalStatus }) => {
  assert.equal(wrongRejected, false)
  assert.equal(redeemed, true)
  assert.equal(localOk, true)
  assert.equal(hostedOk, true)
  assert.equal(reserved, giftBenchExpectedForkLimit)
  assert.equal(overLimit, false)
  assert.equal(finalStatus?.state, "active")
  assert.equal(finalStatus?.forks, giftBenchExpectedForkLimit)
  assert.equal(finalStatus?.canStart, false)
})

// --- 4. Admitted + Person-Guarded CitC Hub HTTP pipeline ---
const citcBenchSecret = "citc-policy-bench-session-secret-0123456789"
const citcBenchAdmission = repositoryAdmission("acme/bench", new Set(["will"]))
const citcBenchRuntime = ManagedRuntime.make(
  HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory))),
)
let citcBenchFixture:
  | {
      readonly token: string
      readonly commitId: string
      readonly batchBody: string
      readonly mainCommitBody: string
    }
  | undefined

async function ensureCitcBenchFixture() {
  if (citcBenchFixture) return citcBenchFixture
  const seeded = await citcBenchRuntime.runPromise(
    Effect.gen(function* () {
      const hub = yield* Hub
      yield* hub.createRepo({ actor: "will", org: "acme", name: "bench", visibility: "public" })
      const shas: Array<string> = []
      const delta: Array<{ readonly path: string; readonly op: "put"; readonly sha256: string; readonly mode: number }> = []
      for (let i = 0; i < 10; i++) {
        const bytes = new TextEncoder().encode(`export const module${i} = ${i}\n`)
        const sha256 = yield* hub.putBlob("will", bytes)
        shas.push(sha256)
        delta.push({ path: `src/mod-${i}.ts`, op: "put", sha256, mode: 0o100644 })
      }
      const committed = yield* hub.commit({
        actor: "will",
        repoId: "acme/bench",
        targetRef: "main",
        message: "seed benchmark tree",
        delta,
      })
      yield* hub.createSandbox({
        actor: "will",
        sandboxId: "main-acme-bench",
        mounts: [{ repoId: "acme/bench", ref: "main" }],
      })
      return { commitId: committed.commitId, shas }
    }),
  )
  citcBenchFixture = {
    token: mintCitcToken(citcBenchSecret, "will"),
    commitId: seeded.commitId,
    batchBody: JSON.stringify({ sha256s: seeded.shas }),
    mainCommitBody: JSON.stringify({ targetRef: "main", message: "blocked-delegated", delta: [] }),
  }
  return citcBenchFixture
}

// 4
asyncWorkload("citc-policy • evaluate 120 admitted and person-guarded CitC Hub HTTP requests", async () => {
  const fx = await ensureCitcBenchFixture()
  const opts = {
    sessionSecret: citcBenchSecret,
    admission: citcBenchAdmission,
    storageBackend: "memory",
  } as const
  const runHttp = (req: Request) => citcBenchRuntime.runPromise(handleCitcHubHttp(req, opts))
  const authHeaders = { authorization: `Bearer ${fx.token}` }

  let refsOk = 0
  let batchesOk = 0
  let treesOk = 0
  let personDenied = 0
  let admissionDenied = 0

  for (let i = 0; i < 40; i++) {
    const res = await runHttp(new Request("https://hub/api/hub/v1/repos/acme/bench/refs/main", { headers: authHeaders }))
    if (res.status === 200) refsOk += 1
  }
  for (let i = 0; i < 20; i++) {
    const res = await runHttp(
      new Request("https://hub/api/hub/v1/blobs/batch", {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: fx.batchBody,
      }),
    )
    const buf = new Uint8Array(await res.arrayBuffer())
    if (res.status === 200 && new TextDecoder().decode(buf.subarray(0, 4)) === "BCH1") batchesOk += 1
  }
  for (let i = 0; i < 20; i++) {
    const res = await runHttp(
      new Request(`https://hub/api/hub/v1/repos/acme/bench/commits/${fx.commitId}/tree.sfs1`, { headers: authHeaders }),
    )
    const buf = new Uint8Array(await res.arrayBuffer())
    if (res.status === 200 && new TextDecoder().decode(buf.subarray(0, 4)) === "SFS1") treesOk += 1
  }
  for (let i = 0; i < 20; i++) {
    const res = await runHttp(
      new Request("https://hub/api/hub/v1/repos/acme/bench/commits", {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: fx.mainCommitBody,
      }),
    )
    if (res.status === 403) personDenied += 1
  }
  for (let i = 0; i < 20; i++) {
    const res = await runHttp(new Request("https://hub/api/hub/v1/repos/other/secret/refs/main", { headers: authHeaders }))
    if (res.status === 403) admissionDenied += 1
  }
  return { refsOk, batchesOk, treesOk, personDenied, admissionDenied }
}, ({ refsOk, batchesOk, treesOk, personDenied, admissionDenied }) => {
  assert.equal(refsOk, 40)
  assert.equal(batchesOk, 20)
  assert.equal(treesOk, 20)
  assert.equal(personDenied, 20)
  assert.equal(admissionDenied, 20)
})

// --- 5 & 6. DoSqlMetadata atomic CAS & literal prefix listing ---
const casSql = makeSql()
const casExec = makeDoSqlExecutor(casSql.sql)
casSql.sql.exec("INSERT INTO citc_kv (ns, k, value_json) VALUES (?, ?, ?)", "bench", "counter", "0")
let expectedCasCounter = 0

// 5
asyncWorkload("sqlite-meta • execute 100 atomic multi-key CAS transactions in DoSqlMetadata", async () => {
  let current = expectedCasCounter
  let ok = 0
  for (let i = 0; i < 100; i++) {
    const next = current + 1
    const committed = await casExec.atomic({
      checks: [{ namespace: "bench", key: "counter", expectedJson: String(current) }],
      writes: [
        { namespace: "bench", key: "counter", valueJson: String(next) },
        { namespace: "bench", key: "last", valueJson: JSON.stringify({ seq: next }) },
      ],
    })
    if (committed) {
      current = next
      ok += 1
    }
  }
  expectedCasCounter = current
  return { ok, current }
}, ({ ok, current }) => {
  assert.equal(ok, 100)
  const stored = casSql.db.prepare("SELECT value_json FROM citc_kv WHERE ns='bench' AND k='counter'").get() as
    | { value_json: string }
    | undefined
  assert.equal(stored?.value_json, String(current))
})

const listSql = makeSql()
const listExec = makeDoSqlExecutor(listSql.sql)
for (let i = 0; i < 500; i++) {
  const k = String(i).padStart(4, "0")
  listSql.sql.exec("INSERT INTO citc_kv (ns, k, value_json) VALUES (?, ?, ?)", "ref", `repo/a_%_${k}`, JSON.stringify({ id: k }))
  listSql.sql.exec("INSERT INTO citc_kv (ns, k, value_json) VALUES (?, ?, ?)", "ref", `repo/aXX_${k}`, JSON.stringify({ decoy: k }))
  listSql.sql.exec("INSERT INTO citc_kv (ns, k, value_json) VALUES (?, ?, ?)", "ref", `repo/other_${k}`, JSON.stringify({ other: k }))
}

// 6
asyncWorkload("sqlite-meta • prefix-list 500 matching keys with literal substr() filtering", () =>
  listExec.list("ref", "repo/a_%_"),
(rows) => {
  assert.equal(rows.length, 500)
  assert.equal(rows[0], '{"id":"0000"}')
  assert.equal(rows[499], '{"id":"0499"}')
})

// --- 7. CiView incremental offset SQLite CAS uploads ---
const viewSql = makeSql()
viewSql.sql.exec(`CREATE TABLE sh_ci_runs (
  run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
  deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
let viewClock = 100_000
const benchViews = ciViews(viewSql.sql, () => viewClock)
const viewChunks = Array.from({ length: 50 }, (_, i) =>
  `${JSON.stringify({ label: `//v:t-${i}`, status: i % 4 === 0 ? "hit" : "ran", durationMs: 10 + i })}\n`,
)
const viewTotalBytes = viewChunks.reduce((acc, c) => acc + Buffer.byteLength(c), 0)
let viewRunSeq = 0

// 7
asyncWorkload("ci-view • process 50 incremental NDJSON progress uploads with SQLite CAS", async () => {
  viewRunSeq += 1
  const runId = `bench-view-${viewRunSeq}`
  viewClock += 1_000
  viewSql.sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,NULL)", runId, "cloud-bench", "f1", 10, viewClock + 600_000, viewClock + 900_000, 1)
  benchViews.start(runId)
  let offset = 0
  let accepted = 0
  let lastNextOffset = ""
  for (const chunk of viewChunks) {
    viewClock += 500
    const len = Buffer.byteLength(chunk)
    const res = await benchViews.upload(
      "cloud-bench",
      runId,
      new Request("https://hub/ci-progress", {
        method: "POST",
        headers: { "content-length": String(len), "x-progress-offset": String(offset) },
        body: chunk,
      }),
    )
    if (res.status === 204) {
      accepted += 1
      lastNextOffset = res.headers.get("x-progress-next-offset") ?? ""
      offset += len
    }
  }
  return { runId, accepted, lastNextOffset }
}, async ({ runId, accepted, lastNextOffset }) => {
  assert.equal(accepted, 50)
  assert.equal(lastNextOffset, String(viewTotalBytes))
  const row = viewSql.db.prepare("SELECT bytes, rows FROM sh_ci_views WHERE run = ?").get(runId) as
    | { bytes: number; rows: string }
    | undefined
  assert.equal(row?.bytes, viewTotalBytes)
  const parsed = JSON.parse(row?.rows ?? "[]") as Array<CiResult>
  assert.equal(parsed.length, 50)
  assert.equal(parsed[49]?.label, "//v:t-49")
})

// --- 8. PublicSource Git treeBytes serialization ---
const rawPublicTree = Array.from({ length: 1000 }, (_, i) => ({
  path: i % 5 === 0 ? `dir-${i}` : `file-${i}.ts`,
  mode: i % 5 === 0 ? "040000" : i % 11 === 0 ? "100755" : "100644",
  type: i % 5 === 0 ? "tree" : "blob",
  sha: makeOid(i + 1),
}))
const expectedPublicTreeBytes = treeBytes(rawPublicTree)
const expectedPublicTreeOid = gitObjectHash("tree", expectedPublicTreeBytes)

// 8
workload("git • serialize PublicSource treeBytes for 1,000 mixed blobs and subtrees", () => treeBytes(rawPublicTree), (bytes) => {
  assert.equal(bytes.byteLength, expectedPublicTreeBytes.byteLength)
  assert.equal(gitObjectHash("tree", bytes), expectedPublicTreeOid)
})

// --- 9 & 10. CitC Auth HMAC-SHA256 signing and verification ---
const authSecret = "benchmark-hmac-secret-key-0123456789abcdef"
const tokenPayloads = Array.from({ length: 200 }, (_, i) => ({
  actor: `dev-user-${i}`,
  sandbox: `sb-${i}`,
  repos: ["smithersai/smithers"] as const,
  iatMs: 1_700_000_000_000,
  expMs: 1_700_000_060_000,
}))
const signedTokens = tokenPayloads.map((p) => signAuthToken(authSecret, p))
const mixedVerifyTokens = signedTokens.map((tok, i) => {
  if (i < 180) return tok
  if (i < 190) {
    return signAuthToken(authSecret, {
      actor: `exp-${i}`,
      sandbox: `sb-${i}`,
      repos: ["smithersai/smithers"],
      iatMs: 1_699_999_900_000,
      expMs: 1_699_999_950_000,
    })
  }
  return signAuthToken("wrong-secret-key-0123456789abcdef", tokenPayloads[i]!)
})

// 9
workload("auth • sign 200 sandbox-scoped sh1. HMAC-SHA256 tokens", () => tokenPayloads.map((p) => signAuthToken(authSecret, p)), (tokens) => {
  assert.equal(tokens.length, 200)
  const first = verifyAuthToken(authSecret, tokens[0]!, 1_700_000_030_000)
  const last = verifyAuthToken(authSecret, tokens[199]!, 1_700_000_030_000)
  assert.equal(first.ok, true)
  assert.equal(last.ok, true)
  if (first.ok) assert.equal(first.payload.actor, "dev-user-0")
  if (last.ok) assert.equal(last.payload.sandbox, "sb-199")
})

// 10
workload("auth • verify 200 mixed valid, expired, and bad-signature sh1. tokens", () => {
  let valid = 0
  let expired = 0
  let badSig = 0
  for (const tok of mixedVerifyTokens) {
    const res = verifyAuthToken(authSecret, tok, 1_700_000_030_000)
    if (res.ok) valid += 1
    else if (res.reason === "expired") expired += 1
    else if (res.reason === "invalid_signature") badSig += 1
  }
  return { valid, expired, badSig }
}, ({ valid, expired, badSig }) => {
  assert.equal(valid, 180)
  assert.equal(expired, 10)
  assert.equal(badSig, 10)
})

// --- 11. SqliteCanaryStore multi-probe run recording & history pruning ---
const canaryBatchReports: Array<CanaryReport> = Array.from({ length: 50 }, (_, r) => {
  const at = 1_700_000_000_000 + r * 60_000
  const ok = r % 2 === 0
  return {
    schemaVersion: 1,
    runId: `run-${r}`,
    startedAt: new Date(at).toISOString(),
    finishedAt: new Date(at + 10).toISOString(),
    timestampMs: at,
    durationMs: 10,
    vantage: "bench",
    overall: ok ? "green" : "red",
    counts: { total: 20, passed: ok ? 20 : 15, failed: ok ? 0 : 5, criticalFailed: ok ? 0 : 5, slaBreached: 0, timedOut: 0 },
    probes: Array.from({ length: 20 }, (_, p) => {
      const pOk = ok || p >= 5
      return {
        id: `probe-${p}`,
        name: `Probe ${p}`,
        group: "homepage",
        url: `https://smithers.sh/p/${p}`,
        critical: true,
        ok: pOk,
        status: pOk ? 200 : 503,
        durationMs: 15,
        slaMs: 3_000,
        slaBreached: false,
        timedOut: false,
        ...(pOk ? {} : { error: "down" }),
      }
    }),
  }
})

// 11
workload("canary-store • record 50 multi-probe canary runs and prune history in SQLite", () => {
  const { sql } = makeSql()
  const store = new SqliteCanaryStore(sql, { failThreshold: 1, recoverThreshold: 1, maxHistoryRuns: 20 })
  for (const rep of canaryBatchReports) store.recordRun(rep)
  return {
    retainedRuns: store.listRuns(50).length,
    latestRunId: store.getLatestRun()?.runId,
    pendingAlerts: store.pendingCount(),
  }
}, ({ retainedRuns, latestRunId, pendingAlerts }) => {
  assert.equal(retainedRuns, 20)
  assert.equal(latestRunId, "run-49")
  assert.equal(pendingAlerts, 49)
})

// --- 12. ChangesetReconciliation chained merges ---
const reconcileInitialMain: Sandbox = {
  id: "main-acme-demo",
  kind: "repo",
  repo: { org: "acme", repo: "demo", defaultBranch: "main" },
  branch: "main",
  isMain: true,
  parentSandboxId: null,
  ownerId: "gh:1",
  ownerLogin: "will",
  status: "ready",
  headCommit: null,
  commits: [{ sha: makeOid(1), message: "init", author: "will", branch: "main", timestamp: 1 }],
  lease: emptyLease(),
  createdAt: 1,
  updatedAt: 1,
  storageHeadCommitId: makeOid(1),
}
const reconcileSteps = Array.from({ length: 500 }, (_, i) => {
  const baseSha = makeOid(i + 1)
  const landedSha = makeOid(i + 2)
  const csId = `cs-${i}`
  const snapId = `snap-${i}`
  const cs: Changeset = {
    id: csId,
    repo: { org: "acme", repo: "demo", defaultBranch: "main" },
    sandboxId: `sb-${i}`,
    branch: `fork-${i}`,
    baseBranch: "main",
    parentChangesetId: null,
    title: `Change ${i}`,
    status: "open",
    commits: [],
    authorId: "gh:2",
    authorLogin: "alice",
    stackIndex: i,
    createdAt: 100 + i,
    mergedAt: null,
    storageSnapshot: {
      snapshotId: snapId,
      repoId: "acme/demo",
      sandboxId: `sb-${i}`,
      sourceRef: `refs/heads/fork-${i}`,
      baseCommitId: baseSha,
      headCommitId: landedSha,
    },
  }
  const commit: CommitInfo = { sha: landedSha, message: `m-${i}`, author: "alice", branch: "main", timestamp: 200 + i }
  return {
    cs,
    input: {
      changesetId: csId,
      receipt: {
        operationId: `land-${csId}-${snapId}`,
        repoId: "acme/demo",
        snapshotId: snapId,
        sandboxId: `sb-${i}`,
        baseCommitId: baseSha,
        headCommitId: landedSha,
        previousMainCommitId: baseSha,
        landedCommitId: landedSha,
        gitTreeOid: makeOid(10_000 + i),
        manifestSha256: makeSha(10_000 + i),
      },
      expectedMainHead: baseSha,
      landedCommit: commit,
      currentMainCommit: commit,
      mainSandboxId: "main-acme-demo",
      now: 500 + i,
    },
  }
})

// 12
workload("hub-reconcile • reconcile 500 chained changeset merges with receipt verification", () => {
  let main = reconcileInitialMain
  let lastStatus: Changeset["status"] = "open"
  for (const step of reconcileSteps) {
    const out = reconcileChangesetMerge(step.cs, main, step.input)
    main = out.mainSandbox
    lastStatus = out.changeset.status
  }
  return { commitCount: main.commits.length, head: main.storageHeadCommitId, lastStatus }
}, ({ commitCount, head, lastStatus }) => {
  assert.equal(commitCount, 501)
  assert.equal(head, makeOid(501))
  assert.equal(lastStatus, "merged")
})

// --- 13, 14, 15. Canary transition evaluator, proxy scanner, alert formatters ---
const canaryProbes: Array<ProbeResult> = Array.from({ length: 200 }, (_, i) => ({
  id: `probe-${i}`,
  name: `Probe ${i}`,
  group: "homepage",
  url: `https://smithers.sh/probe/${i}`,
  critical: true,
  ok: i % 4 !== 0,
  status: i % 4 !== 0 ? 200 : 503,
  durationMs: 40 + (i % 100),
  slaMs: 5_000,
  slaBreached: false,
  timedOut: false,
  ...(i % 4 !== 0 ? {} : { error: "upstream 503" }),
}))
const canaryPrev = new Map<string, ProbeAlertState>(
  canaryProbes.map((p) => [
    p.id,
    {
      probeId: p.id,
      status: p.ok ? "failing" : "suspect",
      consecutiveFailures: p.ok ? 0 : 1,
      consecutiveSuccesses: 0,
      lastAlertedState: p.ok ? "failing" : "healthy",
      lastAlertedAt: 1_000,
      lastChangedAt: 1_000,
      lastError: null,
    },
  ]),
)
const canaryReport: CanaryReport = {
  schemaVersion: 1,
  runId: "bench-run",
  startedAt: "2026-12-18T12:00:00.000Z",
  finishedAt: "2026-12-18T12:00:01.000Z",
  timestampMs: 1_797_595_200_000,
  durationMs: 250,
  vantage: "bench",
  overall: "red",
  counts: { total: 200, passed: 150, failed: 50, criticalFailed: 50, slaBreached: 0, timedOut: 0 },
  probes: canaryProbes,
}

// 13
workload("canary • evaluate anti-flap transitions for 200 probes", () => evaluateTransitions(canaryPrev, canaryReport, { failThreshold: 2, recoverThreshold: 1 }), (res) => {
  assert.equal(res.transitions.length, 200)
  assert.equal(res.transitions.filter((t) => t.kind === "green_to_red").length, 50)
  assert.equal(res.transitions.filter((t) => t.kind === "red_to_green").length, 150)
  assert.equal(res.alertBatch?.kind, "mixed")
  assert.equal(res.nextStates.get("probe-0")?.status, "failing")
  assert.equal(res.nextStates.get("probe-1")?.status, "healthy")
})

const bigBenignHtml = "<html><head><title>Smithers</title></head><body>" + "<p>healthy content line</p>\n".repeat(3800) + "</body></html>"
const bigErrorHtml = "<html><body>" + "<p>proxy filler line</p>\n".repeat(3800) + "<title>502 Bad Gateway</title></body></html>"
const benignHeaders = { get: () => null }

// 14
workload("canary • scan 100 KiB benign and 502-error HTML bodies for proxy markers", () => ({
  benign: detectProxyErrorPage(200, benignHeaders, bigBenignHtml),
  proxyErr: detectProxyErrorPage(502, benignHeaders, bigErrorHtml),
}), ({ benign, proxyErr }) => {
  assert.equal(benign, null)
  assert(proxyErr !== null && proxyErr.includes("502 bad gateway"))
})

const sixtyTransitions: Array<ProbeStateTransition> = Array.from({ length: 60 }, (_, i) => ({
  probeId: `probe-${i}`,
  probeName: `Probe ${i}`,
  group: "cloud-api",
  url: `https://smithers.sh/api/p/${i}`,
  kind: i % 2 === 0 ? "green_to_red" : "red_to_green",
  previousStatus: i % 2 === 0 ? "suspect" : "failing",
  nextStatus: i % 2 === 0 ? "failing" : "healthy",
  consecutiveFailures: i % 2 === 0 ? 2 : 0,
  durationMs: 85 + i,
  status: i % 2 === 0 ? 503 : 200,
  error: i % 2 === 0 ? "gateway timeout" : null,
}))
const sixtyBatch: CanaryAlertBatch = {
  alertId: "bench-alert-60",
  at: canaryReport.timestampMs,
  vantage: "bench",
  overall: "red",
  kind: "mixed",
  transitions: sixtyTransitions,
  summary: "mixed",
  counts: canaryReport.counts,
}

// 15
workload("canary • format Slack and Telegram alert payloads for 60 transitions", () => ({
  slack: buildSlackPayload(sixtyBatch, canaryReport),
  telegram: buildTelegramText(sixtyBatch, canaryReport),
}), ({ slack, telegram }) => {
  assert(slack.text.startsWith(":rotating_light:"))
  assert(slack.text.includes("probe-0") && slack.text.includes("probe-11") && !slack.text.includes("probe-12"))
  assert(slack.text.includes("…and 48 more."))
  assert(telegram.startsWith("ALERT:") && telegram.includes("probe-0") && telegram.length <= 4000)
})

// --- 16 & 17. SQLite TeamClassifier observe & priority ranking ---
const observeHandle = makeSql()
const observeClf = teamClassifier(observeHandle.sql)
const observeRows: Array<TeamClassifierRow> = Array.from({ length: 500 }, (_, i) => ({
  label: `//pkg-${i % 120}:target-${i}`,
  status: i % 10 === 0 ? "failed" : i % 3 === 0 ? "hit" : "ran",
  durationMs: 100 + i * 5,
}))
let observeSeq = 0

// 16
workload("classifier • observe 500-target CI run into SQLite team classifier", () => {
  observeSeq += 1
  const runId = `run-${observeSeq}`
  observeClf.observe("bench/repo", runId, observeRows)
  return { seq: observeSeq, runId }
}, ({ seq, runId }) => {
  const row = observeHandle.db.prepare("SELECT model FROM cloud_ci_classifier WHERE scope = ?").get("bench/repo") as
    | { model: string }
    | undefined
  assert(typeof row?.model === "string")
  const parsed = JSON.parse(row.model) as { n: number; runs: Array<string>; t: Array<unknown> }
  const expectedRunHash = createHash("sha256").update(runId).digest("base64url").slice(0, 16)
  assert.equal(parsed.n, seq)
  assert(parsed.runs.includes(expectedRunHash))
  assert(parsed.t.length >= 32 && parsed.t.length <= 256)
})

// Seed 110 failing-cohort targets + 146 always-passing targets across 8 runs so
// MAX_ADMITTED (32/run) and the >50% mass-failure guard admit all 110 cleanly
// with deterministic #1 (//pkg-0:check) and #2 (//pkg-1:check).
const rankHandle = makeSql()
const rankClf = teamClassifier(rankHandle.sql)
for (let r = 0; r < 8; r++) {
  const batch: Array<TeamClassifierRow> = [
    ...Array.from({ length: 110 }, (_, i) => {
      const fail =
        i === 0
          ? true
          : i === 1
            ? r === 0 || r >= 5
            : r < 4
              ? Math.floor(i / 28) === r
              : i % 2 === r % 2
      return {
        label: `//pkg-${i}:check`,
        status: fail ? "failed" : "ran",
        durationMs: i === 0 ? 20 : i === 1 ? 50 : 5_000 + i * 50,
      }
    }),
    ...Array.from({ length: 146 }, (_, i) => ({
      label: `//pass-${i}:ok`,
      status: "ran",
      durationMs: 100,
    })),
  ]
  rankClf.observe("rank/repo", `seed-${r}`, batch)
}

// 17
workload("classifier • rank top 100 priority hints from 256-target SQLite model", () => rankClf.priorities("rank/repo"), (hints) => {
  assert.equal(hints.length, 100)
  assert.equal(hints[0], "//pkg-0:check")
  assert.equal(hints[1], "//pkg-1:check")
  assert.equal(new Set(hints).size, 100)
  assert(hints.every((h) => /^\/\/pkg-\d+:check$/.test(h)))
})

// --- 18, 19, 20. Routing, Telemetry & Loopback Storage Delegation ---
const rawRepoInputs = Array.from({ length: 1000 }, (_, i) =>
  i % 3 === 0
    ? `https://github.com:443/Org-${i % 50}/Repo.${i}.git/`
    : i % 3 === 1
      ? `Org-${i % 50}/Repo-${i}`
      : `https://evil.example/org-${i}/repo-${i}`,
)

// 18
workload("routing • canonicalize and validate 1,000 hosting URLs and slugs", () => {
  let accepted = 0
  let first = ""
  let last = ""
  for (const raw of rawRepoInputs) {
    const slug = hostingRepositorySlug(raw)
    if (slug && canonicalSlug(slug.split("/")[0], slug.split("/")[1]) === slug) {
      if (!first) first = slug
      last = slug
      accepted += 1
    }
  }
  return { accepted, first, last }
}, ({ accepted, first, last }) => {
  assert.equal(accepted, 667)
  assert.equal(first, "org-0/repo.0")
  assert.equal(last, "org-49/repo.999")
})

const telemetrySamples = Array.from({ length: 2000 }, (_, i) => ({
  path:
    i % 5 === 0
      ? "/api/health"
      : i % 5 === 1
        ? `/api/hub/v1/blobs/${i}`
        : i % 5 === 2
          ? `/auth/callback?code=${i}`
          : i % 5 === 3
            ? `/api/sandboxes/sb-${i}`
            : `/org-${i}/repo-${i}`,
  status: [200, 101, 400, 403, 429, 503][i % 6]!,
}))

// 19
workload("telemetry • classify 2,000 request routes and HTTP status categories", () => {
  const routes: Record<string, number> = {}
  const categories: Record<string, number> = {}
  for (const sample of telemetrySamples) {
    const r = requestRoute(sample.path)
    const c = httpCategory(sample.status)
    routes[r] = (routes[r] ?? 0) + 1
    categories[c] = (categories[c] ?? 0) + 1
  }
  return { routes, categories }
}, ({ routes, categories }) => {
  assert.deepEqual(routes, {
    "/api/health": 400,
    "/hub/*": 400,
    "/auth/*": 400,
    "/api/*": 400,
    unknown: 400,
  })
  assert.equal(categories["infrastructure"], 333)
  assert.equal(categories["quota"], 333)
  assert.equal(categories["policy"], 333)
  assert.equal(categories["invalid_request"], 333)
  assert.equal(categories["upgraded"], 334)
  assert.equal(categories["success"], 334)
})

const delegationBinding: SandboxExecutionDescriptor = {
  sandboxId: "sb-bench-1",
  actor: "alice",
  repoIds: ["smithersai/smithers"],
}
const delegationRequests = Array.from({ length: 200 }, (_, i) =>
  new Request(`http://169.254.1.1/v1/blobs/${makeSha(i + 1)}`, {
    headers: { cookie: "drop=1", "x-smithers-actor": "spoof" },
  }),
)

// 20
workload("delegation • sign 200 container loopback storage requests", () => {
  let signed = 0
  let stripped = 0
  let firstAuth = ""
  for (const req of delegationRequests) {
    const out = delegateStorageRequest(req, delegationBinding, authSecret, 1_700_000_000_000)
    if (out) {
      const auth = out.headers.get("authorization") ?? ""
      if (auth.startsWith("Bearer sh1.")) {
        if (!firstAuth) firstAuth = auth
        signed += 1
      }
      if (!out.headers.has("cookie") && !out.headers.has("x-smithers-actor")) stripped += 1
    }
  }
  return { signed, stripped, firstAuth }
}, ({ signed, stripped, firstAuth }) => {
  assert.equal(signed, 200)
  assert.equal(stripped, 200)
  const verified = verifyAuthToken(deriveCitcHubSecret(authSecret), firstAuth.slice("Bearer ".length), 1_700_000_000_000)
  assert.deepEqual(verified, {
    ok: true,
    payload: {
      actor: "alice",
      sandbox: "sb-bench-1",
      repos: ["smithersai/smithers"],
      iatMs: 1_700_000_000_000,
      expMs: 1_700_000_060_000,
    },
  })
})
