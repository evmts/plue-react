import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect, Layer, Redacted, Result } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildSlackPayload,
  buildTelegramText,
  configuredChannels,
  dispatchAlerts,
  drainAlerts,
} from "../src/canary/alerts.ts"
import { evaluateTransitions, SqliteCanaryStore } from "../src/canary/state.ts"
import type {
  AlertSinkConfig,
  CanaryAlertBatch,
  CanaryFetch,
  CanaryReport,
  ProbeStateTransition,
} from "../src/canary/types.ts"
import { HubClient, makeFetchHubClient, type HubClientService } from "../src/client/HubClient.ts"
import {
  loadLocalPreferences,
  pendingChangesetRequest,
  saveLocalPreferences,
  settleChangesetRequest,
} from "../src/client/LocalStore.ts"
import { Clipboard, ClipboardError, PairingCredential } from "../src/client/PairingCredential.ts"
import { blocksCloudPurchase, cloudSalesEnabled, waitlistResponse } from "../src/protocol/CloudAccess.ts"
import type { Changeset, CommitInfo, Sandbox, User } from "../src/protocol/Schemas.ts"
import {
  authenticatePersonMergeRequest,
  authenticateSessionRequest,
  clearOAuthStateCookieHeader,
  lookupSession,
  oauthStateCookieHeader,
  oauthStateCookieName,
  signOAuthState,
  signUserToken,
  verifyOAuthState,
  verifyUserToken,
  workerAuthConfig,
  type AuthConfig,
} from "../worker/Auth.ts"
import { handleCanaryFetch, type CanaryMonitorStub, type CanaryWorkerEnv } from "../worker/CanaryCore.ts"
import { reconcileChangesetMerge } from "../worker/ChangesetReconciliation.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { makeDurableObjectHubStore, operatorAddedRepository } from "../worker/HubObject.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { repositorySources } from "../worker/RepositorySource.ts"
import { RepositorySourceFlowError } from "../worker/RepositorySourceFlowHost.vibe"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import {
  stopBudget,
  validComputeAbsentReceipt,
  validStopOutcome,
  validStopReceipt,
} from "../worker/SandboxStop.ts"
import { assertValidAuthSecret, signAuthToken, verifyAuthToken } from "../worker/citc/Auth.ts"
import { makeDoSqlExecutor } from "../worker/citc/DoSqlMetadata.ts"
import {
  HubAuthError,
  HubConflictError,
  HubCorruptionError,
  HubInvalidInputError,
  HubNotFoundError,
  HubPermissionError,
  HubStorageError,
} from "../worker/citc/Errors.ts"
import { sha256Hex } from "../worker/citc/GitFormat.ts"
import { authenticateHubRequest, errorToStatus, handleHubRequest } from "../worker/citc/Http.ts"
import {
  Hub,
  HubLive,
  MetadataStore,
  MetadataStoreMemory,
  MetadataStoreSql,
  ObjectStore,
  ObjectStoreMemory,
  ObjectStoreR2,
  type R2BucketBinding,
} from "../worker/citc/index.ts"
import type { Sql } from "../worker/cloud/Cache.ts"
import { ciViews } from "../worker/cloud/CiView.ts"
import { ceiling, spendable } from "../worker/cloud/Cost.ts"
import { handleSiteRequest, SW_KILL_SWITCH_JS, type SiteEnv } from "../worker/index.ts"

const SHA_A = "a".repeat(64)
const OID_1 = "1".repeat(40)
const OID_2 = "2".repeat(40)
const OID_3 = "3".repeat(40)
const OID_TREE = "4".repeat(40)

const makeUser = (id: string, login: string, role: User["role"] = "user"): User => ({
  id,
  login,
  avatarUrl: "",
  role,
})

const makeSandboxFixture = (over: Partial<Sandbox> = {}): Sandbox => ({
  id: "sb-unit-1",
  kind: "repo",
  repo: { org: "acme", repo: "demo", defaultBranch: "main" },
  branch: "fork-1",
  isMain: false,
  parentSandboxId: null,
  ownerId: "gh:100",
  ownerLogin: "alice",
  status: "ready",
  headCommit: null,
  commits: [],
  lease: emptyLease(),
  createdAt: 1_000,
  updatedAt: 1_000,
  ...over,
})

const makeTransactionalSql = () => {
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

const makeMemorySql = (): Sql => makeTransactionalSql().sql

class MemoryStorage implements Storage {
  readonly #map = new Map<string, string>()
  get length(): number {
    return this.#map.size
  }
  clear(): void {
    this.#map.clear()
  }
  getItem(key: string): string | null {
    return this.#map.get(key) ?? null
  }
  key(index: number): string | null {
    return Array.from(this.#map.keys())[index] ?? null
  }
  removeItem(key: string): void {
    this.#map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.#map.set(key, value)
  }
}

const makeCanaryReport = (at: number, ok: boolean, id = "p1"): CanaryReport => ({
  schemaVersion: 1,
  runId: `run-${at}`,
  startedAt: new Date(at).toISOString(),
  finishedAt: new Date(at + 10).toISOString(),
  timestampMs: at,
  durationMs: 10,
  vantage: "unit",
  overall: ok ? "green" : "red",
  counts: {
    total: 1,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    criticalFailed: ok ? 0 : 1,
    slaBreached: 0,
    timedOut: 0,
  },
  probes: [
    {
      id,
      name: id,
      group: "homepage",
      url: "https://smithers.sh/",
      critical: true,
      ok,
      status: ok ? 200 : 503,
      durationMs: 10,
      slaMs: 3_000,
      slaBreached: false,
      timedOut: false,
      ...(ok ? {} : { error: "upstream 503" }),
    },
  ],
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Platform Security, Storage, and Protocol Isolated Unit Suite", () => {
  // 1
  it("reconcileChangesetMerge reconciles valid landings idempotently and rejects every mismatch or main-head drift", () => {
    const main = makeSandboxFixture({
      id: "main-acme-demo",
      branch: "main",
      isMain: true,
      storageHeadCommitId: OID_1,
      commits: [{ sha: OID_1, message: "base", author: "will", branch: "main", timestamp: 100 }],
    })
    const cs: Changeset = {
      id: "cs-1",
      repo: { org: "acme", repo: "demo", defaultBranch: "main" },
      sandboxId: "sb-fork-1",
      branch: "feature-1",
      baseBranch: "main",
      parentChangesetId: null,
      title: "Fix bug",
      status: "open",
      commits: [],
      authorId: "gh:100",
      authorLogin: "alice",
      stackIndex: 0,
      createdAt: 200,
      mergedAt: null,
      storageSnapshot: {
        snapshotId: "snap-1",
        repoId: "acme/demo",
        sandboxId: "sb-fork-1",
        sourceRef: "refs/heads/feature-1",
        baseCommitId: OID_1,
        headCommitId: OID_2,
      },
    }
    const receipt = {
      operationId: "land-cs-1-snap-1",
      repoId: "acme/demo",
      snapshotId: "snap-1",
      sandboxId: "sb-fork-1",
      baseCommitId: OID_1,
      headCommitId: OID_2,
      previousMainCommitId: OID_1,
      landedCommitId: OID_2,
      gitTreeOid: OID_TREE,
      manifestSha256: SHA_A,
    }
    const landedCommit: CommitInfo = {
      sha: OID_2,
      message: "landed",
      author: "alice",
      branch: "trunk",
      timestamp: 300,
    }
    const currentMainCommit: CommitInfo = {
      sha: OID_3,
      message: "after",
      author: "will",
      branch: "trunk",
      timestamp: 400,
    }

    const first = reconcileChangesetMerge(cs, main, {
      changesetId: "cs-1",
      receipt,
      expectedMainHead: OID_1,
      landedCommit,
      currentMainCommit,
      mainSandboxId: main.id,
      now: 500,
    })
    expect(first.changeset.status).toBe("merged")
    expect(first.changeset.mergedAt).toBe(500)
    expect(first.changeset.repo.defaultBranch).toBe("trunk")
    expect(first.mainSandbox.branch).toBe("trunk")
    expect(first.mainSandbox.storageHeadCommitId).toBe(OID_3)
    expect(first.mainSandbox.commits.map((c) => c.sha)).toEqual([OID_1, OID_2, OID_3])

    // Idempotent replay of already-merged changeset with same operationId preserves original mergedAt.
    const replay = reconcileChangesetMerge(first.changeset, main, {
      changesetId: "cs-1",
      receipt,
      expectedMainHead: OID_1,
      landedCommit,
      currentMainCommit,
      mainSandboxId: main.id,
      now: 900,
    })
    expect(replay.changeset.mergedAt).toBe(500)

    // Fail-closed checks: null/missing snapshot, non-main, drifted main head, mismatched operationId, bad hex, closed cs.
    const baseInput = {
      changesetId: "cs-1",
      receipt,
      expectedMainHead: OID_1,
      landedCommit,
      currentMainCommit,
      mainSandboxId: main.id,
      now: 600,
    }
    expect(() => reconcileChangesetMerge(null, main, baseInput)).toThrow(/missing/)
    expect(() => reconcileChangesetMerge(cs, { ...main, isMain: false }, baseInput)).toThrow(/does not match/)
    expect(() =>
      reconcileChangesetMerge(cs, main, { ...baseInput, expectedMainHead: OID_2 }),
    ).toThrow(/Main advanced/)
    expect(() =>
      reconcileChangesetMerge(cs, main, { ...baseInput, receipt: { ...receipt, operationId: "land-wrong" } }),
    ).toThrow(/does not match/)
    expect(() =>
      reconcileChangesetMerge(cs, main, { ...baseInput, receipt: { ...receipt, manifestSha256: "not-hex" } }),
    ).toThrow(/does not match/)
    expect(() =>
      reconcileChangesetMerge({ ...cs, status: "closed" }, main, baseInput),
    ).toThrow(/cannot be reconciled/)
  })

  // 2
  it("SandboxStop validates stop vs compute-absent receipts strictly, rejects mixed keys, and preserves stage budget containment", () => {
    for (const kind of ["pristine", "sfs", "local"] as const) {
      const receipt = {
        sandboxId: "sb-1",
        operationId: "op-1",
        checkpointKind: kind,
        checkpointId: "cp-1",
        computeStopped: true,
      }
      expect(validStopReceipt(receipt, "sb-1", "op-1")).toBe(true)
      expect(validComputeAbsentReceipt(receipt, "sb-1", "op-1")).toBe(false)
      expect(validStopOutcome(receipt, "sb-1", "op-1")).toBe(true)
    }

    const validSnap = {
      sandboxId: "sb-1",
      operationId: "op-1",
      checkpointKind: "snapshot",
      checkpointId: "snap-1",
      checkpointImage: "img:v1",
      checkpointSize: 0,
      computeStopped: true,
    }
    expect(validStopReceipt(validSnap, "sb-1", "op-1")).toBe(true)
    expect(validStopReceipt({ ...validSnap, checkpointImage: "" }, "sb-1", "op-1")).toBe(false)
    expect(validStopReceipt({ ...validSnap, checkpointSize: -1 }, "sb-1", "op-1")).toBe(false)
    expect(validStopReceipt({ ...validSnap, checkpointId: "x".repeat(513) }, "sb-1", "op-1")).toBe(false)
    expect(validStopReceipt({ ...validSnap, checkpointAvailable: false }, "sb-1", "op-1")).toBe(false)

    const validAbsent = {
      sandboxId: "sb-1",
      operationId: "op-1",
      outcome: "compute-absent",
      computeStopped: true,
      absenceVerified: true,
      checkpointAvailable: false,
    }
    expect(validComputeAbsentReceipt(validAbsent, "sb-1", "op-1")).toBe(true)
    expect(validStopReceipt(validAbsent, "sb-1", "op-1")).toBe(false)
    expect(validStopOutcome(validAbsent, "sb-1", "op-1")).toBe(true)
    // Even an explicit `undefined` checkpoint key fails the `key in receipt` guard.
    expect(
      validComputeAbsentReceipt({ ...validAbsent, checkpointKind: undefined }, "sb-1", "op-1"),
    ).toBe(false)

    expect(stopBudget.nativeMs + stopBudget.snapshotMs + stopBudget.observationMs).toBeLessThanOrEqual(
      stopBudget.lifecycleMs,
    )
    expect(stopBudget.lifecycleMs).toBeLessThan(stopBudget.requestMs)
  })

  // 3
  it("Auth enforces required secret, dev-login gating, token purpose/expiry, and OAuth state nonce cookies", async () => {
    expect(() => workerAuthConfig({})).toThrow(/signing secret is unavailable/)
    expect(workerAuthConfig({ SESSION_SECRET: "sec", AUTH_DEV_MODE: "true" }).allowDevLogin).toBe(true)
    expect(
      workerAuthConfig({ SESSION_SECRET: "sec", AUTH_DEV_MODE: "true", GITHUB_CLIENT_ID: "cid" }).allowDevLogin,
    ).toBe(false)
    expect(
      workerAuthConfig({
        SESSION_SECRET: "sec",
        AUTH_DEV_MODE: "true",
        CHAT_API: { fetch: async () => new Response() },
      }).allowDevLogin,
    ).toBe(false)

    const secret = "unit-auth-signing-secret-32-bytes"
    const alice = makeUser("gh:1", "alice", "user")
    const sessionTok = await Effect.runPromise(signUserToken(alice, secret, 300, "session"))
    const delegatedTok = await Effect.runPromise(signUserToken(alice, secret, 300, "delegated"))
    const expiredTok = await Effect.runPromise(signUserToken(alice, secret, -10, "session"))

    expect(await Effect.runPromise(verifyUserToken(sessionTok, secret, "session"))).toEqual(alice)
    expect(await Effect.runPromise(verifyUserToken(delegatedTok, secret))).toEqual(alice)
    expect(await Effect.runPromise(verifyUserToken(delegatedTok, secret, "session"))).toBeNull()
    expect(await Effect.runPromise(verifyUserToken(expiredTok, secret, "session"))).toBeNull()
    expect(await Effect.runPromise(verifyUserToken(sessionTok, "wrong-secret", "session"))).toBeNull()

    expect(oauthStateCookieName(true)).toBe("__Host-sh_oauth_state")
    expect(oauthStateCookieName(false)).toBe("sh_oauth_state")
    expect(oauthStateCookieHeader("n1", true)).toContain("; Secure")
    expect(clearOAuthStateCookieHeader(false)).toContain("Max-Age=0")

    const state = await Effect.runPromise(signOAuthState("nonce-abc", "/acme/demo", secret, 300))
    expect(await Effect.runPromise(verifyOAuthState(state, "nonce-abc", secret))).toEqual({
      returnTo: "/acme/demo",
    })
    expect(await Effect.runPromise(verifyOAuthState(state, "nonce-xyz", secret))).toBeNull()
    const expiredState = await Effect.runPromise(signOAuthState("nonce-abc", "/app", secret, -5))
    expect(await Effect.runPromise(verifyOAuthState(expiredState, "nonce-abc", secret))).toBeNull()
  })

  // 4
  it("Auth distinguishes ChatApi signed-out vs upstream outage and enforces session vs person-merge boundaries", async () => {
    const secret = "unit-auth-boundary-secret-32-bytes"
    let upstreamMode: "ok-admin" | "signed-out" | "500" | "bad-json" = "ok-admin"
    const cfg: AuthConfig = {
      sessionSecret: secret,
      maintainerLogins: new Set(["will"]),
      allowDevLogin: false,
      chatApi: {
        fetch: async () => {
          if (upstreamMode === "500") return new Response("down", { status: 500 })
          if (upstreamMode === "bad-json") return new Response("{", { status: 200 })
          if (upstreamMode === "signed-out") return Response.json({ signedIn: false })
          return Response.json({ signedIn: true, personId: "p-42", login: "ops", role: "admin" })
        },
      },
    }

    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})

    const reqWithCookie = (headers: Record<string, string> = {}) =>
      new Request("https://smithers.sh/api/session", { headers: { cookie: "chat=1", ...headers } })

    const adminUser = await Effect.runPromise(lookupSession(reqWithCookie(), cfg))
    expect(adminUser).toMatchObject({ id: "gh:p-42", personId: "p-42", login: "ops", role: "maintainer" })

    upstreamMode = "signed-out"
    expect(await Effect.runPromise(lookupSession(reqWithCookie(), cfg))).toBeNull()

    upstreamMode = "500"
    expect(await Effect.runPromise(lookupSession(reqWithCookie(), cfg))).toBeUndefined()

    upstreamMode = "bad-json"
    expect(await Effect.runPromise(lookupSession(reqWithCookie(), cfg))).toBeUndefined()

    // Session & person-merge auth boundaries
    const alice = makeUser("gh:7", "alice", "maintainer")
    const sessionTok = await Effect.runPromise(signUserToken(alice, secret, 300, "session"))
    const delegatedTok = await Effect.runPromise(signUserToken(alice, secret, 300, "delegated"))
    const localCfg: AuthConfig = { sessionSecret: secret, maintainerLogins: new Set(["alice"]), allowDevLogin: false }

    expect(
      await Effect.runPromise(
        authenticateSessionRequest(
          new Request("https://smithers.sh/api/tokens", {
            headers: { authorization: `Bearer ${delegatedTok}` },
          }),
          localCfg,
        ),
      ),
    ).toBeNull()
    expect(
      await Effect.runPromise(
        authenticateSessionRequest(
          new Request("https://smithers.sh/api/tokens", {
            headers: { cookie: `smithers_sh_session=${sessionTok}`, "sec-fetch-site": "cross-site" },
          }),
          localCfg,
        ),
      ),
    ).toBeNull()
    expect(
      await Effect.runPromise(
        authenticateSessionRequest(
          new Request("https://smithers.sh/api/tokens", {
            headers: { authorization: `Bearer ${sessionTok}` },
          }),
          localCfg,
        ),
      ),
    ).toEqual(alice)

    // Person-merge requires cookie + exact same-origin Origin header (no bearer, no query token).
    expect(
      await Effect.runPromise(
        authenticatePersonMergeRequest(
          new Request("https://smithers.sh/api/changesets/1/merge", {
            headers: { cookie: `smithers_sh_session=${sessionTok}`, origin: "https://smithers.sh" },
          }),
          localCfg,
        ),
      ),
    ).toEqual(alice)
    expect(
      await Effect.runPromise(
        authenticatePersonMergeRequest(
          new Request("https://smithers.sh/api/changesets/1/merge?token=x", {
            headers: { cookie: `smithers_sh_session=${sessionTok}`, origin: "https://smithers.sh" },
          }),
          localCfg,
        ),
      ),
    ).toBeNull()
  })

  // 5
  it("citc/Auth enforces UTF-8 byte secret length, actor charset, 60s sandbox delegation cap, and exact expiry bounds", () => {
    const secret = "s".repeat(32)
    expect(() => assertValidAuthSecret("short-15-bytes!")).toThrow(/at least 16 bytes/)
    // 4 emoji = 16 UTF-8 bytes (even though string.length is 8) -> valid.
    expect(() => assertValidAuthSecret("\uD83D\uDE80".repeat(4))).not.toThrow()
    expect(() =>
      signAuthToken(secret, { actor: "bad/actor", iatMs: 1_000, expMs: 2_000 }),
    ).toThrow(/actor/)
    expect(() =>
      signAuthToken(secret, { actor: "alice", repos: [""], iatMs: 1_000, expMs: 2_000 }),
    ).toThrow(/repos/)
    expect(() =>
      signAuthToken(secret, { actor: "alice", sandbox: "sb-1", iatMs: 1_000, expMs: 2_000 }),
    ).toThrow(/Invalid sandbox delegation/)
    expect(() =>
      signAuthToken(secret, {
        actor: "alice",
        sandbox: "sb-1",
        repos: ["acme/demo"],
        iatMs: 1_000,
        expMs: 61_001,
      }),
    ).toThrow(/Invalid sandbox delegation/)

    const token = signAuthToken(secret, {
      actor: "alice",
      sandbox: "sb-1",
      repos: ["acme/demo"],
      iatMs: 10_000,
      expMs: 70_000,
    })
    expect(verifyAuthToken(secret, token, 10_000)).toEqual({
      ok: true,
      payload: { actor: "alice", sandbox: "sb-1", repos: ["acme/demo"], iatMs: 10_000, expMs: 70_000 },
    })
    expect(verifyAuthToken(secret, token, 70_000).ok).toBe(true)
    expect(verifyAuthToken(secret, token, 70_001)).toEqual({ ok: false, reason: "expired" })
    expect(verifyAuthToken(secret, token, 9_999)).toEqual({ ok: false, reason: "invalid_sandbox_delegation" })
    expect(verifyAuthToken("x".repeat(32), token, 20_000)).toEqual({ ok: false, reason: "invalid_signature" })
    expect(verifyAuthToken("tiny", token, 20_000)).toEqual({ ok: false, reason: "invalid_server_secret" })
    expect(verifyAuthToken(secret, "bad-prefix", 20_000)).toEqual({ ok: false, reason: "missing_sh1_prefix" })
    expect(verifyAuthToken(secret, "sh1.onlyonepart", 20_000)).toEqual({
      ok: false,
      reason: "malformed_token_structure",
    })
  })

  // 6
  it("DoSqlMetadata executes multi-key atomic CAS all-or-nothing and lists literal substr prefixes immune to SQL wildcards", async () => {
    const sql = makeMemorySql()
    const layer = MetadataStoreSql(makeDoSqlExecutor(sql))
    await Effect.runPromise(
      Effect.gen(function* () {
        const meta = yield* MetadataStore
        expect(yield* meta.createIfAbsent("ref", "a/b", '"v1"')).toBe(true)
        expect(yield* meta.createIfAbsent("ref", "a/b", '"v2"')).toBe(false)
        expect(yield* meta.get("ref", "a/b")).toBe('"v1"')

        expect(yield* meta.compareAndSwap("ref", "a/b", '"stale"', '"v2"')).toBe(false)
        expect(yield* meta.compareAndSwap("ref", "a/b", '"v1"', '"v2"')).toBe(true)

        // Atomic multi-key CAS: succeeds when both existing and absent checks match.
        const committed = yield* meta.atomic({
          checks: [
            { namespace: "ref", key: "a/b", expectedJson: '"v2"' },
            { namespace: "ref", key: "a/c", expectedJson: undefined },
          ],
          writes: [
            { namespace: "ref", key: "a/b", valueJson: '"v3"' },
            { namespace: "ref", key: "a/c", valueJson: '"created"' },
          ],
        })
        expect(committed).toBe(true)
        expect(yield* meta.get("ref", "a/b")).toBe('"v3"')
        expect(yield* meta.get("ref", "a/c")).toBe('"created"')

        // Failing one check must leave ALL keys untouched.
        const aborted = yield* meta.atomic({
          checks: [
            { namespace: "ref", key: "a/b", expectedJson: '"v3"' },
            { namespace: "ref", key: "a/c", expectedJson: '"wrong"' },
          ],
          writes: [
            { namespace: "ref", key: "a/b", valueJson: '"corrupted"' },
            { namespace: "ref", key: "a/d", valueJson: '"should-not-exist"' },
          ],
        })
        expect(aborted).toBe(false)
        expect(yield* meta.get("ref", "a/b")).toBe('"v3"')
        expect(yield* meta.get("ref", "a/d")).toBeUndefined()

        // Empty writes must fail closed.
        const emptyTx = yield* Effect.result(meta.atomic({ checks: [], writes: [] }))
        expect(Result.isFailure(emptyTx)).toBe(true)

        // SQL LIKE wildcards '%' and '_' must match literally via substr().
        yield* meta.put("ns", "x%1_a", '"literal"')
        yield* meta.put("ns", "xZZ1Ya", '"wildcard-bait"')
        expect(yield* meta.list("ns", "x%1_")).toEqual(['"literal"'])
      }).pipe(Effect.provide(layer)),
    )
  })

  // 7
  it("ObjectStoreMemory and ObjectStoreR2 enforce size limits, SHA-256 integrity on write and read, and detect R2 bit flips", async () => {
    const payload = new TextEncoder().encode("immutable-blob-data")
    const goodSha = sha256Hex(payload)

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObjectStore
        expect(yield* store.put(payload, goodSha)).toBe(goodSha)
        expect(yield* store.has(goodSha)).toBe(true)
        expect(yield* store.get(goodSha)).toEqual(payload)

        const badExpected = yield* Effect.result(store.put(payload, "0".repeat(64)))
        expect(Result.isFailure(badExpected) && badExpected.failure._tag).toBe("HubCorruptionError")

        const tooBig = yield* Effect.result(store.put(new Uint8Array(65)))
        expect(Result.isFailure(tooBig) && tooBig.failure._tag).toBe("HubStorageError")

        const missing = yield* Effect.result(store.get("f".repeat(64)))
        expect(Result.isFailure(missing) && missing.failure._tag).toBe("HubNotFoundError")

        const badHex = yield* Effect.result(store.has("not-hex"))
        expect(Result.isFailure(badHex) && badHex.failure._tag).toBe("HubStorageError")
      }).pipe(Effect.provide(ObjectStoreMemory(64))),
    )

    // R2 adapter: corrupt stored bytes after put and verify get() fails with HubCorruptionError.
    const backing = new Map<string, Uint8Array>()
    let reportedSizeOverride: number | undefined
    const bucket: R2BucketBinding = {
      async put(key, value) {
        backing.set(key, new Uint8Array(value))
      },
      async get(key) {
        const bytes = backing.get(key)
        if (!bytes) return null
        return {
          size: reportedSizeOverride ?? bytes.byteLength,
          arrayBuffer: async () => bytes.slice().buffer,
        }
      },
      async head(key) {
        return backing.has(key) ? { key } : null
      },
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const r2 = yield* ObjectStore
        yield* r2.put(payload)
        expect(yield* r2.has(goodSha)).toBe(true)

        // Flip a byte in R2 storage -> get must fail with HubCorruptionError.
        const corrupted = backing.get(`blobs/${goodSha}`)!
        corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff
        const readCorrupt = yield* Effect.result(r2.get(goodSha))
        expect(Result.isFailure(readCorrupt) && readCorrupt.failure._tag).toBe("HubCorruptionError")

        // Oversized R2 object header -> fail before reading body.
        reportedSizeOverride = 128
        const readOversized = yield* Effect.result(r2.get(goodSha))
        expect(Result.isFailure(readOversized) && readOversized.failure._tag).toBe("HubStorageError")
      }).pipe(Effect.provide(ObjectStoreR2(bucket, "blobs/", 64))),
    )
  })

  // 8
  it("citc/Http maps HubError statuses, enforces auth/scope/body limits, encodes BCH1 batches, and sets store cache headers", async () => {
    expect(errorToStatus(new HubNotFoundError({ kind: "repo", id: "x", message: "m" }))).toBe(404)
    expect(errorToStatus(new HubPermissionError({ actor: "a", repo: "r", action: "read", message: "m" }))).toBe(403)
    expect(errorToStatus(new HubAuthError({ reason: "expired", message: "m" }))).toBe(401)
    expect(errorToStatus(new HubConflictError({ repo: "acme/a", message: "m" }))).toBe(409)
    expect(
      errorToStatus(new HubCorruptionError({ expectedSha256: SHA_A, actualSha256: "0".repeat(64), message: "m" })),
    ).toBe(500)
    expect(errorToStatus(new HubInvalidInputError({ field: "f", message: "m" }))).toBe(400)
    expect(errorToStatus(new HubStorageError({ operation: "op", message: "PAYLOAD_TOO_LARGE:99:10" }))).toBe(413)
    expect(errorToStatus(new HubStorageError({ operation: "op", message: "other" }))).toBe(400)

    const secret = "citc-http-unit-secret-32-bytes!!"
    const scopedTok = signAuthToken(secret, { actor: "alice", repos: ["acme/a"], iatMs: 1_000, expMs: 90_000 })
    const denied = await Effect.runPromise(
      Effect.result(
        authenticateHubRequest(
          new Request("https://hub/v1/repos/acme/b/refs/main", {
            headers: { authorization: `Bearer ${scopedTok}` },
          }),
          { authSecret: secret },
          5_000,
          "acme/b",
        ),
      ),
    )
    expect(Result.isFailure(denied) && denied.failure.reason).toBe("scope_denied")
    expect(
      await Effect.runPromise(
        authenticateHubRequest(
          new Request("https://hub/v1/repos", { headers: { "x-smithers-actor": "dev-bob" } }),
          { allowUnsignedDevActor: true },
          5_000,
        ),
      ),
    ).toEqual({ actor: "dev-bob" })

    const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))
    await Effect.runPromise(
      Effect.gen(function* () {
        const hub = yield* Hub
        const badEnc = yield* handleHubRequest(new Request("https://hub/v1/repos/%zz/a"))
        expect(badEnc.status).toBe(400)

        const tooBig = yield* handleHubRequest(
          new Request("https://hub/v1/blobs/auto", { method: "PUT", headers: { "content-length": "99999999" } }),
          { maxBodyBytes: 1024, verifiedActor: "alice" },
        )
        expect(tooBig.status).toBe(413)

        // BCH1 batch binary response wire format check.
        const b1 = new TextEncoder().encode("hello")
        const sha1 = yield* hub.putBlob("alice", b1)
        const batchRes = yield* handleHubRequest(
          new Request("https://hub/v1/blobs/batch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sha256s: [sha1] }),
          }),
          { verifiedActor: "alice" },
        )
        expect(batchRes.status).toBe(200)
        const buf = new Uint8Array(yield* Effect.promise(() => batchRes.arrayBuffer()))
        expect(new TextDecoder().decode(buf.subarray(0, 4))).toBe("BCH1")
        const dv = new DataView(buf.buffer, buf.byteOffset)
        expect(dv.getUint32(4, true)).toBe(1)
        expect(new TextDecoder().decode(buf.subarray(8, 72))).toBe(sha1)
        expect(dv.getUint32(72, true)).toBe(5)
        expect(new TextDecoder().decode(buf.subarray(76, 81))).toBe("hello")

        // Verified-tree endpoint rejects missing/invalid expectedGitTreeOid before committing.
        yield* hub.createRepo({ actor: "alice", org: "acme", name: "a", visibility: "public" })
        const badOid = yield* handleHubRequest(
          new Request("https://hub/v1/repos/acme/a/commits/verified-tree", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetRef: "main", message: "m", delta: [], expectedGitTreeOid: "short" }),
          }),
          { verifiedActor: "alice" },
        )
        expect(badOid.status).toBe(400)

        // Package store cache headers: mutable alias -> no-cache, pinned key -> immutable + ETag.
        yield* hub.registerPackageStore({
          actor: "alice",
          manager: "pnpm",
          key: "linux-x64",
          os: "linux",
          arch: "x64",
          lockfileHash: SHA_A,
          entries: [],
        })
        yield* hub.registerPackageStore({
          actor: "alice",
          manager: "pnpm",
          key: "sha256-deadbeef",
          os: "linux",
          arch: "x64",
          lockfileHash: SHA_A,
          entries: [],
        })
        const mutRes = yield* handleHubRequest(new Request("https://hub/v1/stores/pnpm/linux-x64/tree.sfs1"))
        expect(mutRes.status).toBe(200)
        expect(mutRes.headers.get("cache-control")).toBe("public, no-cache")
        expect(mutRes.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/)

        const pinRes = yield* handleHubRequest(new Request("https://hub/v1/stores/pnpm/sha256-deadbeef/tree.sfs1"))
        expect(pinRes.status).toBe(200)
        expect(pinRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
      }).pipe(Effect.provide(layer)),
    )
  })

  // 9
  it("makeDurableObjectHubStore migrates legacy tables, enforces SQLite visibility/accrual/runnable CAS, and reconciles stacked merges atomically", async () => {
    const { sql, transactionSync } = makeTransactionalSql()
    // Pre-seed a legacy pre-column-migration sandboxes table to verify ALTER TABLE + backfill.
    const legacyMain = makeSandboxFixture({
      id: "main-acme-demo",
      branch: "main",
      isMain: true,
      ownerId: "gh:will",
      ownerLogin: "will",
      storageHeadCommitId: OID_1,
      commits: [{ sha: OID_1, message: "base", author: "will", branch: "main", timestamp: 1_000 }],
      createdAt: 1_000,
      updatedAt: 1_000,
    })
    sql.exec("CREATE TABLE sandboxes (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)")
    sql.exec("INSERT INTO sandboxes VALUES (?, ?, ?)", legacyMain.id, JSON.stringify(legacyMain), legacyMain.updatedAt)

    const nonTxStore = makeDurableObjectHubStore(sql)
    const store = makeDurableObjectHubStore(sql, transactionSync)
    const {
      findActiveRepoSandbox,
      listVisibleSandboxes,
      countActiveSandboxesForUser,
      countGlobalActiveSandboxes,
      accrueUserCompute,
      accrueSandboxCompute,
    } = store
    if (
      !findActiveRepoSandbox ||
      !listVisibleSandboxes ||
      !countActiveSandboxesForUser ||
      !countGlobalActiveSandboxes ||
      !accrueUserCompute ||
      !accrueSandboxCompute
    ) {
      throw new Error("Expected DurableObjectHubStore to expose SQLite visibility, quota, lookup, and compute accrual methods")
    }

    // Backfilled main row is visible and excluded from active user/global quotas.
    const backfilled = await Effect.runPromise(findActiveRepoSandbox("acme/demo", true))
    expect(backfilled?.id).toBe(legacyMain.id)

    // operatorAddedRepository accepts only ready + operatorAdded=1 + matching canonicalRepo/repoId.
    const lookupAdded = operatorAddedRepository(sql)
    await Effect.runPromise(
      store.journal.put(
        "repo-source/request/acme/good",
        JSON.stringify({
          state: "ready",
          operatorAdded: true,
          input: { actorLogin: "will" },
          receipt: { canonicalRepo: "acme/good", repoId: "acme/good" },
        }),
      ),
    )
    await Effect.runPromise(
      store.journal.put(
        "repo-source/request/acme/mismatch",
        JSON.stringify({
          state: "ready",
          operatorAdded: true,
          input: { actorLogin: "will" },
          receipt: { canonicalRepo: "acme/other", repoId: "acme/mismatch" },
        }),
      ),
    )
    expect(lookupAdded("acme/good")).toBe("will")
    expect(lookupAdded("acme/mismatch")).toBeUndefined()

    const dayBase = Date.UTC(2026, 11, 18, 12, 0, 0)
    const aliceFork = makeSandboxFixture({
      id: "sb-alice-1",
      ownerId: "gh:alice",
      ownerLogin: "alice",
      branch: "feat-1",
      createdAt: dayBase,
      updatedAt: dayBase,
    })
    const aliceEmpty = makeSandboxFixture({
      id: "sb-alice-empty",
      kind: "empty",
      repo: null,
      branch: "scratch",
      ownerId: "gh:alice",
      ownerLogin: "alice",
      createdAt: dayBase,
      updatedAt: dayBase,
    })
    const aliceCloud = makeSandboxFixture({
      id: "cloud-lease-99",
      ownerId: "gh:alice",
      ownerLogin: "alice",
      branch: "paid",
      createdAt: dayBase,
      updatedAt: dayBase,
    })
    const aliceStopped = makeSandboxFixture({
      id: "sb-alice-stopped",
      ownerId: "gh:alice",
      ownerLogin: "alice",
      status: "stopped",
      createdAt: dayBase,
      updatedAt: dayBase,
    })
    for (const sb of [aliceFork, aliceEmpty, aliceCloud, aliceStopped]) {
      await Effect.runPromise(store.saveSandbox(sb))
    }

    // Visibility isolation: stopped hidden for all; cloud hidden from maintainers; empty hidden from non-maintainers.
    const bobVisible = await Effect.runPromise(listVisibleSandboxes({ userId: "gh:bob", isMaintainer: false }))
    expect(bobVisible.map((s) => s.id).sort()).toEqual(["main-acme-demo", "sb-alice-1"])
    const maintVisible = await Effect.runPromise(listVisibleSandboxes({ userId: "gh:will", isMaintainer: true }))
    expect(maintVisible.map((s) => s.id).sort()).toEqual(["main-acme-demo", "sb-alice-1", "sb-alice-empty"])
    const aliceVisible = await Effect.runPromise(listVisibleSandboxes({ userId: "gh:alice", isMaintainer: false }))
    expect(aliceVisible.map((s) => s.id).sort()).toEqual(["cloud-lease-99", "main-acme-demo", "sb-alice-1", "sb-alice-empty"])

    // Quota counters exclude main/stopped and respect repo approval predicate.
    expect(
      await Effect.runPromise(countActiveSandboxesForUser("gh:alice", (o, r) => `${o}/${r}` === "acme/demo")),
    ).toBe(3)
    expect(await Effect.runPromise(countActiveSandboxesForUser("gh:alice", () => false))).toBe(1)
    expect(await Effect.runPromise(countGlobalActiveSandboxes())).toBe(3)

    // Compute accrual floors live minutes, avoids double counting, ignores cloud/main, and ceils >=1s on stop.
    const after150s = await Effect.runPromise(accrueUserCompute("gh:alice", dayBase + 150_000))
    expect(after150s.computeMinutesToday).toBe(4) // 2 min each for sb-alice-1 + sb-alice-empty; cloud & main excluded
    const repeated = await Effect.runPromise(accrueUserCompute("gh:alice", dayBase + 150_000))
    expect(repeated.computeMinutesToday).toBe(4)
    await Effect.runPromise(accrueSandboxCompute(aliceFork.id, dayBase + 155_000, true))
    expect((await Effect.runPromise(store.getUsage("gh:alice", "2026-12-18"))).computeMinutesToday).toBe(5)

    // Runnable-gated compareAndSwapChangeset succeeds while ready, refuses once stopping.
    const parentCs: Changeset = {
      id: "cs-parent",
      repo: { org: "acme", repo: "demo", defaultBranch: "main" },
      sandboxId: aliceFork.id,
      branch: "feat-1",
      baseBranch: "main",
      parentChangesetId: null,
      title: "Parent",
      status: "open",
      commits: [],
      authorId: "gh:alice",
      authorLogin: "alice",
      stackIndex: 0,
      createdAt: dayBase,
      mergedAt: null,
      storageSnapshot: {
        snapshotId: "snap-p",
        repoId: "acme/demo",
        sandboxId: aliceFork.id,
        sourceRef: "refs/heads/feat-1",
        baseCommitId: OID_1,
        headCommitId: OID_2,
      },
    }
    const { storageSnapshot: _parentSnap, ...parentWithoutSnap } = parentCs
    const childCs: Changeset = {
      ...parentWithoutSnap,
      id: "cs-child",
      branch: "feat-2",
      baseBranch: "feat-1",
      parentChangesetId: "cs-parent",
      title: "Child",
      stackIndex: 1,
    }
    expect(await Effect.runPromise(store.compareAndSwapChangeset(parentCs.id, null, parentCs, aliceFork.id))).toBe(true)
    await Effect.runPromise(store.saveChangeset(childCs))
    await Effect.runPromise(store.saveSandbox({ ...aliceFork, status: "stopping" }))
    expect(
      await Effect.runPromise(
        store.compareAndSwapChangeset(parentCs.id, parentCs, { ...parentCs, title: "Late" }, aliceFork.id),
      ),
    ).toBe(false)

    // reconcileMerge requires transactionSync and atomically rebases open child baseBranch to landed default branch.
    const mergeInput = {
      changesetId: parentCs.id,
      receipt: {
        operationId: "land-cs-parent-snap-p",
        repoId: "acme/demo",
        snapshotId: "snap-p",
        sandboxId: aliceFork.id,
        baseCommitId: OID_1,
        headCommitId: OID_2,
        previousMainCommitId: OID_1,
        landedCommitId: OID_2,
        gitTreeOid: OID_TREE,
        manifestSha256: SHA_A,
      },
      expectedMainHead: OID_1,
      landedCommit: { sha: OID_2, message: "landed", author: "alice", branch: "trunk", timestamp: dayBase + 10 },
      currentMainCommit: { sha: OID_2, message: "landed", author: "alice", branch: "trunk", timestamp: dayBase + 10 },
      mainSandboxId: legacyMain.id,
      now: dayBase + 20,
    }
    expect(Result.isFailure(await Effect.runPromise(Effect.result(nonTxStore.reconcileMerge(mergeInput))))).toBe(true)
    const reconciled = await Effect.runPromise(store.reconcileMerge(mergeInput))
    expect(reconciled.changeset.status).toBe("merged")
    expect(reconciled.mainSandbox.storageHeadCommitId).toBe(OID_2)
    expect((await Effect.runPromise(store.getChangeset(childCs.id)))?.baseBranch).toBe("trunk")
  })

  // 10
  it("CiView enforces incremental x-progress-offset replay, gap 409, 500ms cooldown 429, and read/finish projections", async () => {
    const sql = makeMemorySql()
    sql.exec(`CREATE TABLE sh_ci_runs (
      run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
      deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
    let now = 10_000
    const views = ciViews(sql, () => now)
    const run = "r-inc-1"
    sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,NULL)", run, "cloud-1", "f1", 10, 60_000, 90_000, 1)
    views.start(run)

    const post = (body: string, offset?: string, contentLength?: string) =>
      views.upload(
        "cloud-1",
        run,
        new Request("https://hub/ci-progress", {
          method: "POST",
          headers: {
            "content-length": contentLength ?? String(Buffer.byteLength(body)),
            ...(offset !== undefined ? { "x-progress-offset": offset } : {}),
          },
          body,
        }),
      )

    const chunk1 = `${JSON.stringify({ plan: [{ label: "//a:t" }, { label: "//b:t", needs: ["//a:t"] }] })}\n`
    const len1 = Buffer.byteLength(chunk1)
    // Bad offset header or missing trailing newline -> 400.
    expect((await post(chunk1, "-1")).status).toBe(400)
    expect((await post(chunk1.slice(0, -1), "0")).status).toBe(400)

    // First contiguous chunk at offset 0 -> 204 with next offset.
    const r1 = await post(chunk1, "0")
    expect(r1.status).toBe(204)
    expect(r1.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Replay of already-committed bytes succeeds immediately (204) even during 500ms cooldown.
    const replay = await post(chunk1, "0")
    expect(replay.status).toBe(204)
    expect(replay.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Forward gap or partial overlap -> 409 with authoritative cursor.
    const chunk2 = `${JSON.stringify({ label: "//a:t", status: "ran", durationMs: 25 })}\n`
    const gap = await post(chunk2, String(len1 + 5))
    expect(gap.status).toBe(409)
    expect(gap.headers.get("x-progress-next-offset")).toBe(String(len1))

    const overlap = await post(chunk1 + chunk2, "0")
    expect(overlap.status).toBe(409)
    expect(overlap.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Fresh contiguous chunk inside 500ms cooldown -> 429; at exact +500ms -> 204.
    now += 499
    expect((await post(chunk2, String(len1))).status).toBe(429)
    now += 1
    const r2 = await post(chunk2, String(len1))
    expect(r2.status).toBe(204)
    expect(r2.headers.get("x-progress-next-offset")).toBe(String(len1 + Buffer.byteLength(chunk2)))

    const liveView = await views.read("cloud-1", null).json()
    expect(liveView).toMatchObject({
      id: run,
      status: "running",
      results: [
        { label: "//a:t", status: "ran", durationMs: 25 },
        { label: "//b:t", status: "waiting", needs: ["//a:t"] },
      ],
    })

    // Finish preserves planned needs; past-deadline unread receipt reports interrupted with empty results.
    views.finish(run, [
      { label: "//a:t", status: "ran", durationMs: 25 },
      { label: "//b:t", status: "failed", durationMs: 40 },
    ])
    sql.exec("UPDATE sh_ci_runs SET receipt=? WHERE run=?", JSON.stringify({ exitCode: 1, output: "{}", durationMs: 65 }), run)
    const finished = await views.read("cloud-1", null).json()
    expect(finished).toMatchObject({
      status: "failed",
      durationMs: 65,
      results: [
        { label: "//a:t", status: "ran", durationMs: 25 },
        { label: "//b:t", status: "failed", durationMs: 40, needs: ["//a:t"] },
      ],
    })
  })

  // 11
  it("RepositorySource enforces operator-only add requests, retryAtMs deferral, checkOpen pending guard, and operation fencing", async () => {
    const store = makeMemoryHubStore()
    const added = new Set<string>()
    const admission = repositoryAdmission("acme/ready", new Set(["will"]), (slug) =>
      added.has(slug) ? "will" : undefined,
    )
    const operator = makeUser("gh:will", "will", "maintainer")
    const visitor = makeUser("gh:bob", "bob", "user")
    const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))

    await Effect.runPromise(
      Effect.gen(function* () {
        const reader = {
          resolve: () => Effect.die("unused"),
          enumerate: () => Effect.die("unused"),
          readBlob: () => Effect.die("unused"),
        }
        const { connect, callbacks } = yield* repositorySources(store.journal, admission, reader)

        let failMode: "retryable" | "fatal" | "ok" = "retryable"
        const retryAt = Date.now() + 60_000
        const sources = connect({
          import: () => {
            if (failMode === "retryable") {
              return Effect.fail(
                new RepositorySourceFlowError({
                  code: "upstream_rate_limited",
                  message: "Rate limited",
                  retryable: true,
                  retryAtMs: retryAt,
                }),
              )
            }
            if (failMode === "fatal") {
              return Effect.fail(
                new RepositorySourceFlowError({
                  code: "unsupported_mode",
                  message: "Bad mode",
                  retryable: false,
                }),
              )
            }
            added.add("acme/new")
            return Effect.succeed({
              repoId: "acme/new",
              canonicalRepo: "acme/new",
              defaultBranch: "main",
              sourceCommitOid: OID_1,
              gitTreeOid: OID_TREE,
              commitId: OID_2,
              manifestSha256: SHA_A,
            })
          },
        })

        // Non-operator cannot request add or inspect unapproved status.
        expect(Result.isFailure(yield* Effect.result(sources.request(visitor, "acme/new")))).toBe(true)
        expect(Result.isFailure(yield* Effect.result(sources.status(visitor, "acme/new")))).toBe(true)

        const requested = yield* sources.request(operator, "acme/new")
        expect(requested).toMatchObject({
          state: "requested",
          canAdd: false,
          canResume: true,
          workspaceAvailable: false,
        })
        expect(requested.requestId).toBeTruthy()

        // checkOpen refuses while workspaceAvailable is false and state !== ready.
        const openBlocked = yield* Effect.result(sources.checkOpen("acme", "new"))
        expect(Result.isFailure(openBlocked) && openBlocked.failure.code).toBe("repository_source_pending")

        // Retryable launch failure stores retryAtMs and defers immediate relaunch with 503.
        const firstLaunch = yield* Effect.result(sources.launch(operator, "acme/new", requested.requestId!))
        expect(
          Result.isFailure(firstLaunch) &&
            firstLaunch.failure._tag === "HubTransportError" &&
            firstLaunch.failure.status,
        ).toBe(503)
        const deferred = yield* Effect.result(sources.launch(operator, "acme/new", requested.requestId!))
        expect(
          Result.isFailure(deferred) &&
            deferred.failure._tag === "HubTransportError" &&
            deferred.failure.retryAtMs,
        ).toBe(retryAt)

        // Wrong operationId fails fenced callback with source_conflict.
        const staleCallback = yield* Effect.result(
          callbacks.pin({
            operationId: "stale-op-id",
            actorId: operator.id,
            actorLogin: operator.login,
            owner: "acme",
            repo: "new",
          }),
        )
        expect(Result.isFailure(staleCallback) && staleCallback.failure.code).toBe("source_conflict")

        // Fatal failure flips canAdd=true so operator can replace request, then launch succeeds.
        failMode = "fatal"
        const raw = yield* store.journal.get("repo-source/request/acme/new")
        const clearedRetry = JSON.parse(raw!) as Record<string, unknown>
        clearedRetry["state"] = "requested"
        delete clearedRetry["failure"]
        yield* store.journal.put("repo-source/request/acme/new", JSON.stringify(clearedRetry))

        const fatalRes = yield* Effect.result(sources.launch(operator, "acme/new", requested.requestId!))
        expect(
          Result.isFailure(fatalRes) &&
            fatalRes.failure._tag === "HubTransportError" &&
            fatalRes.failure.status,
        ).toBe(409)

        failMode = "ok"
        const replaced = yield* sources.request(operator, "acme/new")
        expect(replaced.requestId).not.toBe(requested.requestId)
        const ready = yield* sources.launch(operator, "acme/new", replaced.requestId!)
        expect(ready).toMatchObject({ state: "ready", sourceCommitOid: OID_1 })
        expect(Result.isSuccess(yield* Effect.result(sources.checkOpen("acme", "new")))).toBe(true)
      }).pipe(Effect.provide(layer)),
    )
  })

  // 12
  it("Cloud Cost and CloudAccess enforce 180s buffer ceiling, 20% holdback floor, and strict waitlist gating", async () => {
    const base = ceiling(0, 0)
    const step = ceiling(1, 0) - base
    expect(step).toBeGreaterThan(0)
    expect(base).toBe(180 * step)
    expect(ceiling(900, 3_000)).toBe((900 + 180) * step + 3_000)

    expect(spendable(0)).toBe(0)
    expect(spendable(4)).toBe(0)
    expect(spendable(5)).toBe(4)
    expect(spendable(999)).toBe(796)
    expect(spendable(1_000)).toBe(800)

    expect(cloudSalesEnabled("enabled")).toBe(true)
    for (const v of [undefined, null, "", "waitlist", "ENABLED", "enabled ", true]) {
      expect(cloudSalesEnabled(v)).toBe(false)
    }

    expect(blocksCloudPurchase(new Request("https://smithers.sh/api/billing/checkout", { method: "POST" }), "waitlist")).toBe(true)
    expect(blocksCloudPurchase(new Request("https://smithers.sh/api/cloud", { method: "POST" }), undefined)).toBe(true)
    expect(blocksCloudPurchase(new Request("https://smithers.sh/api/cloud", { method: "POST" }), "enabled")).toBe(false)
    expect(blocksCloudPurchase(new Request("https://smithers.sh/api/cloud", { method: "GET" }), "waitlist")).toBe(false)
    expect(blocksCloudPurchase(new Request("https://smithers.sh/api/billing/webhook", { method: "POST" }), "waitlist")).toBe(false)

    const wl = waitlistResponse()
    expect(wl.status).toBe(403)
    expect(wl.headers.get("cache-control")).toBe("no-store")
    expect(await wl.json()).toEqual({ code: "waitlist_only", waitlist: "https://ci.smithers.sh/invite" })
  })

  // 13
  it("HubClient translates WebSocket URLs, validates admission/waitlist receipts, and isolates anonymous waitlist credentials", async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = []
    let mode: "anon-ok" | "signed-ok" | "bad-receipt" | "bad-admission" | "http-err" = "anon-ok"
    const client = makeFetchHubClient({
      baseUrl: "https://smithers.sh/",
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        seen.push({ url, init })
        if (url.endsWith("/api/session")) {
          if (mode === "signed-ok") {
            return Response.json({
              authenticated: true,
              user: { id: "gh:p9", personId: "p9", login: "alice", avatarUrl: "", role: "user" },
              quota: null,
              authMode: "github",
            })
          }
          return Response.json({ authenticated: false, user: null, quota: null, authMode: "github" })
        }
        if (url.includes("/admission")) {
          return mode === "bad-admission"
            ? Response.json({ approved: "yes" })
            : Response.json({ approved: false, canAdd: true })
        }
        if (url.endsWith("/api/waitlist/join")) {
          if (mode === "bad-receipt") return Response.json({ status: "submitted", repoUrl: "wrong", position: 1 })
          return Response.json({ status: "submitted", repoUrl: "https://github.com/acme/demo", position: 7 }, { status: 201 })
        }
        if (mode === "http-err") {
          return Response.json({ code: "quota_exceeded", message: "Too many boxes" }, { status: 429 })
        }
        return Response.json({ sandboxes: [], quota: { activeSandboxes: 0, maxSandboxes: 2, forksToday: 0, maxForksPerDay: 5, computeMinutesToday: 0, maxComputeMinutesPerDay: 120, unlimited: false } })
      }) as typeof fetch,
    })

    expect(client.wsUrlFor("sb/1?x")).toBe("wss://smithers.sh/api/sandboxes/sb%2F1%3Fx/ws")
    expect(await Effect.runPromise(client.repositoryAdmission("acme", "demo"))).toEqual({
      approved: false,
      canAdd: true,
    })

    // Anonymous waitlist join sends credentials: "omit" and canonicalizes .git + case.
    const anonReceipt = await Effect.runPromise(client.requestRepository("https://github.com/Acme/Demo.GIT"))
    expect(anonReceipt).toEqual({ status: "submitted", repoUrl: "https://github.com/acme/demo", position: 7 })
    expect(seen.at(-1)?.init?.credentials).toBe("omit")

    // Signed-in waitlist join sends x-smithers-device-person header.
    mode = "signed-ok"
    await Effect.runPromise(client.requestRepository("https://github.com/Acme/Demo"))
    const signedHeaders = seen.at(-1)?.init?.headers as Record<string, string>
    expect(signedHeaders["x-smithers-device-person"]).toBe("p9")

    // Query string formatting for listSandboxes.
    await Effect.runPromise(client.listSandboxes({ org: "acme", repo: "demo", kind: "repo" }))
    expect(seen.at(-1)?.url).toBe("https://smithers.sh/api/sandboxes?org=acme&repo=demo&kind=repo")

    // Strict validation failures & HTTP error propagation.
    mode = "bad-receipt"
    expect(Result.isFailure(await Effect.runPromise(Effect.result(client.requestRepository("https://github.com/acme/demo", "p9"))))).toBe(true)
    mode = "bad-admission"
    expect(Result.isFailure(await Effect.runPromise(Effect.result(client.repositoryAdmission("acme", "demo"))))).toBe(true)
    mode = "http-err"
    const errRes = await Effect.runPromise(Effect.result(client.listSandboxes()))
    expect(Result.isFailure(errRes) && errRes.failure).toMatchObject({ status: 429, code: "quota_exceeded", message: "Too many boxes" })
  })

  // 14
  it("SandboxSessionCoordinator enforces per-user and per-sandbox caps while preserving drivers, multi-tab leases, and stop()", () => {
    const closed: Array<{ id: string; code: number | undefined; reason: string | undefined }> = []
    const sent: Record<string, Array<Record<string, unknown>>> = {}
    const mkSocket = (id: string) => {
      sent[id] = []
      return {
        send: (raw: string) => {
          sent[id]!.push(JSON.parse(raw) as Record<string, unknown>)
        },
        close: (code?: number, reason?: string) => {
          closed.push({ id, code, reason })
        },
      }
    }

    const alice = makeUser("gh:alice", "alice", "user")
    const bob = makeUser("gh:bob", "bob", "user")
    const sandbox = makeSandboxFixture({ ownerId: alice.id, ownerLogin: alice.login })
    const coord = new SandboxSessionCoordinator(
      { write: () => {}, resize: () => {}, replay: () => ({ data: "boot", cols: 80, rows: 24 }) },
      undefined,
      { maxClientsPerUser: 2, maxClientsPerSandbox: 3 },
    )

    // Attach 2 tabs for alice (tab1 is driver, tab2 is same-principal overlap) + 1 viewer bob.
    coord.attach("a1", { socket: mkSocket("a1"), user: alice, principal: { type: "human", id: alice.id, label: "alice" } }, sandbox, 1)
    coord.attach("a2", { socket: mkSocket("a2"), user: alice, principal: { type: "human", id: alice.id, label: "alice" } }, sandbox, 2)
    coord.attach("b1", { socket: mkSocket("b1"), user: bob, principal: { type: "human", id: bob.id, label: "bob" } }, sandbox, 3)
    expect(coord.clientCount).toBe(3)
    expect(coord.lease.driver?.id).toBe(alice.id)

    // Detaching a1 while a2 is still attached keeps alice in the lease.
    coord.detach("a1")
    expect(coord.lease.driver?.id).toBe(alice.id)

    // Re-attach a3, then a4 -> exceeds maxClientsPerUser (2) and evicts oldest client (a2) with 1008.
    coord.attach("a3", { socket: mkSocket("a3"), user: alice, principal: { type: "human", id: alice.id, label: "alice" } }, sandbox, 4)
    coord.attach("a4", { socket: mkSocket("a4"), user: alice, principal: { type: "human", id: alice.id, label: "alice" } }, sandbox, 5)
    expect(closed.some((c) => c.id === "a2" && c.code === 1008)).toBe(true)

    // Exceeding maxClientsPerSandbox (3) evicts non-driver viewer b1, preserving alice.
    const carol = makeUser("gh:carol", "carol", "user")
    coord.attach("c1", { socket: mkSocket("c1"), user: carol, principal: { type: "human", id: carol.id, label: "carol" } }, sandbox, 6)
    expect(closed.some((c) => c.id === "b1" && c.code === 1008)).toBe(true)
    expect(coord.lease.driver?.id).toBe(alice.id)

    // broadcastCommit delivers structured commit frame to all attached clients.
    const commit: CommitInfo = { sha: OID_1, message: "msg", author: "alice", branch: "fork-1", timestamp: 99 }
    coord.broadcastCommit(sandbox.id, commit)
    expect(sent["c1"]!.some((m) => m["type"] === "commit" && m["sandboxId"] === sandbox.id)).toBe(true)

    // stop() closes all sockets with 1000, clears lease, and refuses subsequent attaches.
    coord.stop("shutting down")
    expect(coord.clientCount).toBe(0)
    expect(coord.lease.driver).toBeNull()
    coord.attach("late", { socket: mkSocket("late"), user: alice, principal: { type: "human", id: alice.id, label: "alice" } }, sandbox, 7)
    expect(closed.some((c) => c.id === "late" && c.code === 1000)).toBe(true)
  })

  // 15
  it("HubCore enforces two-phase stop quota holding, receipt immutability, recovery-required isolation, and cloud box privacy", async () => {
    let clock = 1_000_000
    const store = makeMemoryHubStore()
    const admission = repositoryAdmission("acme/demo", new Set(["will"]))
    const hub = new HubCore({ store, admission, now: () => clock })
    const alice = makeUser("gh:alice", "alice", "user")
    const bob = makeUser("gh:bob", "bob", "user")
    const maint = makeUser("gh:will", "will", "maintainer")

    const main = await Effect.runPromise(hub.openSandbox(maint, { kind: "repo", org: "acme", repo: "demo" }))
    const stopMain = await Effect.runPromise(Effect.result(hub.requestStopSandbox(maint, main.id)))
    expect(Result.isFailure(stopMain) && stopMain.failure).toMatchObject({ code: "cannot_stop_main" })

    const fork1 = await Effect.runPromise(hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "f1" }))
    const fork2 = await Effect.runPromise(hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "f2" }))
    expect((await Effect.runPromise(hub.quotaOf(alice))).activeSandboxes).toBe(2)

    // requestStopSandbox transitions to stopping and keeps quota held until finalized.
    const pending1 = await Effect.runPromise(hub.requestStopSandbox(alice, fork1.id))
    expect(pending1.status).toBe("stopping")
    expect(pending1.stopOperationId).toBeTruthy()
    expect((await Effect.runPromise(hub.quotaOf(alice))).activeSandboxes).toBe(2)

    // Invalid receipt is rejected with 503 stop_receipt_invalid.
    const badReceipt = await Effect.runPromise(
      Effect.result(
        hub.finalizeStopSandbox(alice, fork1.id, {
          sandboxId: fork1.id,
          operationId: "wrong-op",
          checkpointKind: "pristine",
          checkpointId: "cp",
          computeStopped: true,
        }),
      ),
    )
    expect(Result.isFailure(badReceipt) && badReceipt.failure).toMatchObject({ code: "stop_receipt_invalid" })

    // Valid receipt finalizes stop, releases active quota, and rejects mutated replay.
    clock += 120_000
    const stopped1 = await Effect.runPromise(
      hub.finalizeStopSandbox(alice, fork1.id, {
        sandboxId: fork1.id,
        operationId: pending1.stopOperationId!,
        checkpointKind: "local",
        checkpointId: "local:abc",
        computeStopped: true,
      }),
    )
    expect(stopped1.status).toBe("stopped")
    expect((await Effect.runPromise(hub.quotaOf(alice))).activeSandboxes).toBe(1)

    const mutatedReplay = await Effect.runPromise(
      Effect.result(
        hub.finalizeStopSandbox(alice, fork1.id, {
          sandboxId: fork1.id,
          operationId: pending1.stopOperationId!,
          checkpointKind: "local",
          checkpointId: "local:different",
          computeStopped: true,
        }),
      ),
    )
    expect(Result.isFailure(mutatedReplay) && mutatedReplay.failure._tag).toBe("ChangesetConflictError")

    // Compute-absent receipt transitions fork2 to recovery-required: owner can inspect, others cannot.
    const pending2 = await Effect.runPromise(hub.requestStopSandbox(alice, fork2.id))
    const rec2 = await Effect.runPromise(
      hub.finalizeStopSandbox(alice, fork2.id, {
        sandboxId: fork2.id,
        operationId: pending2.stopOperationId!,
        outcome: "compute-absent",
        computeStopped: true,
        absenceVerified: true,
        checkpointAvailable: false,
      }),
    )
    expect(rec2.status).toBe("recovery-required")
    expect((await Effect.runPromise(hub.quotaOf(alice))).activeSandboxes).toBe(0)
    expect((await Effect.runPromise(hub.getSandboxForUser(alice, fork2.id))).status).toBe("recovery-required")
    expect(Result.isFailure(await Effect.runPromise(Effect.result(hub.getSandboxForUser(bob, fork2.id))))).toBe(true)

    // Cloud-prefixed sandboxes are hidden from other users (even maintainers) in listSandboxes.
    const cloudFork = await Effect.runPromise(
      hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "paid" }, "cloud-lease-1"),
    )
    expect((await Effect.runPromise(hub.listSandboxes(alice))).some((s) => s.id === cloudFork.id)).toBe(true)
    expect((await Effect.runPromise(hub.listSandboxes(maint))).some((s) => s.id === cloudFork.id)).toBe(false)
  })

  // 16
  it("handleSiteRequest enforces /sw.js kill-switch, waitlist gating, Accept/Sec-Fetch-Dest negotiation, HEAD body stripping, and 101 passthrough", async () => {
    const apiCalls: Array<string> = []
    const env: SiteEnv = {
      SH_CLOUD_SALES: "waitlist",
      ASSETS: {
        fetch: async (req) => {
          const path = new URL(req.url).pathname
          if (path === "/index.html") {
            return new Response("<!doctype html><html><body>SPA</body></html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            })
          }
          return new Response("Not found", { status: 404 })
        },
      },
      SH_API: {
        fetch: async (req) => {
          apiCalls.push(`${req.method} ${new URL(req.url).pathname}`)
          return Response.json({ forwarded: true }, { status: 200 })
        },
      },
    }

    const sw = await handleSiteRequest(new Request("https://smithers.sh/sw.js"), env)
    expect(sw.status).toBe(200)
    expect(sw.headers.get("service-worker-allowed")).toBe("/")
    expect(await sw.text()).toBe(SW_KILL_SWITCH_JS)

    const checkout = await handleSiteRequest(
      new Request("https://smithers.sh/api/billing/checkout", { method: "POST" }),
      env,
    )
    expect(checkout.status).toBe(403)
    expect(await checkout.json()).toMatchObject({ code: "waitlist_only" })

    const enabledCheckout = await handleSiteRequest(
      new Request("https://smithers.sh/api/billing/checkout", { method: "POST" }),
      { ...env, SH_CLOUD_SALES: "enabled" },
    )
    expect(enabledCheckout.status).toBe(200)
    expect(apiCalls).toEqual(["POST /api/billing/checkout"])

    // Dotted repo accepts iframe Sec-Fetch-Dest & strips body on HEAD, rejects Accept text/html;q=0.
    const iframeDoc = await handleSiteRequest(
      new Request("https://smithers.sh/mrdoob/three.js", {
        method: "HEAD",
        headers: { "sec-fetch-dest": "iframe" },
      }),
      env,
    )
    expect(iframeDoc.status).toBe(200)
    expect(await iframeDoc.text()).toBe("")
    expect(iframeDoc.headers.get("x-frame-options")).toBe("DENY")
    expect(iframeDoc.headers.get("content-security-policy")).toBe("frame-ancestors 'none'")
    expect(iframeDoc.headers.get("vary")).toContain("Sec-Fetch-Dest")

    const qZero = await handleSiteRequest(
      new Request("https://smithers.sh/mrdoob/three.js", { headers: { accept: "text/html;q=0, application/json" } }),
      env,
    )
    expect(qZero.status).toBe(404)

    const missingAsset = await handleSiteRequest(new Request("https://smithers.sh/assets/missing.js"), env)
    expect(missingAsset.status).toBe(404)
  })

  // 17
  it("LocalStore migrates legacy sidebar preference, survives corrupt JSON, and scopes/settles pending changeset request IDs", () => {
    const local = new MemoryStorage()
    const session = new MemoryStorage()
    vi.stubGlobal("localStorage", local)
    vi.stubGlobal("sessionStorage", session)

    local.setItem("smithers.sh.local.v1", JSON.stringify({ sidebarOpen: false, staleToken: "drop-me" }))
    expect(loadLocalPreferences()).toEqual({ sidebarOpen: false })
    expect(local.getItem("smithers.sh.local.v1")).toBeNull()
    expect(local.getItem("smithers.sh.preferences.v1")).toBe(JSON.stringify({ sidebarOpen: false }))

    local.setItem("smithers.sh.preferences.v1", "{corrupt-json")
    expect(loadLocalPreferences()).toEqual({ sidebarOpen: true })

    saveLocalPreferences({ sidebarOpen: false })
    expect(loadLocalPreferences()).toEqual({ sidebarOpen: false })

    const first = pendingChangesetRequest("gh:1", "sb-1", "Fix auth", null)
    const replayed = pendingChangesetRequest("gh:1", "sb-1", "Fix auth", null)
    const otherUser = pendingChangesetRequest("gh:2", "sb-1", "Fix auth", null)
    expect(replayed.requestId).toBe(first.requestId)
    expect(otherUser.requestId).not.toBe(first.requestId)

    // Corrupt non-UUID stored entry is replaced with a fresh UUID.
    const storedKey = `smithers.sh.changeset-request.v1:${encodeURIComponent("gh:1")}:${encodeURIComponent("sb-1")}:${encodeURIComponent("Fix auth")}`
    session.setItem(storedKey, JSON.stringify({ requestId: "not-a-uuid" }))
    const regenerated = pendingChangesetRequest("gh:1", "sb-1", "Fix auth", null)
    expect(regenerated.requestId).toMatch(/^[a-f0-9-]{36}$/)
    expect(regenerated.requestId).not.toBe(first.requestId)

    settleChangesetRequest("gh:1", "sb-1", "Fix auth")
    const afterSettle = pendingChangesetRequest("gh:1", "sb-1", "Fix auth", null)
    expect(afterSettle.requestId).not.toBe(regenerated.requestId)
  })

  // 18
  it("PairingCredential keeps bearer tokens out of PairingInfo, isolates across accounts, and propagates ClipboardError safely", async () => {
    let mintedCount = 0
    let failClipboard = false
    const copied: Array<string> = []
    const stubHub = {
      mintToken: () =>
        Effect.sync(() => {
          mintedCount += 1
          return {
            token: `tok-secret-${mintedCount}`,
            mcpUrl: "https://smithers.sh/api/mcp",
            cliAttachExample: "ignored",
          }
        }),
    } as unknown as HubClientService

    const layer = PairingCredential.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HubClient, stubHub),
          Layer.succeed(Clipboard, {
            writeText: (text) =>
              failClipboard
                ? Effect.fail(new ClipboardError({ message: "Copy failed." }))
                : Effect.sync(() => {
                    copied.push(Redacted.value(text))
                  }),
          }),
        ),
      ),
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        const pairing = yield* PairingCredential
        const info = yield* pairing.mint("gh:alice")
        expect(info).toEqual({
          mcpUrl: "https://smithers.sh/api/mcp",
          cliCommand: "smithers-sh attach --url https://smithers.sh",
        })
        expect(JSON.stringify(info)).not.toContain("tok-secret-1")

        yield* pairing.copy("gh:alice", "token")
        yield* pairing.copy("gh:alice", "command")
        expect(mintedCount).toBe(1)

        yield* pairing.copy("gh:bob", "token")
        expect(mintedCount).toBe(2)

        yield* pairing.clear()
        yield* pairing.copy("gh:bob", "token")
        expect(mintedCount).toBe(3)

        failClipboard = true
        const copyFail = yield* Effect.result(pairing.copy("gh:bob", "token"))
        expect(Result.isFailure(copyFail) && copyFail.failure._tag).toBe("ClipboardError")
        expect(Result.isFailure(copyFail) && copyFail.failure.message).not.toContain("tok-secret")
      }).pipe(Effect.provide(layer)),
    )

    expect(copied).toEqual([
      "tok-secret-1",
      "SMITHERS_TOKEN=tok-secret-1 smithers-sh attach --url https://smithers.sh",
      "tok-secret-2",
      "tok-secret-3",
    ])
  })

  // 19
  it("SqliteCanaryStore deduplicates ticks, migrates legacy delivered rows, prunes runs while keeping pending alert reports, and evaluates repeat_red/mixed", () => {
    const sql = makeMemorySql()
    // Pre-seed legacy 'delivered' row before initializing store.
    sql.exec(`CREATE TABLE canary_alerts (
      alert_id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
      summary TEXT NOT NULL, payload_json TEXT NOT NULL, delivery_status TEXT NOT NULL)`)
    sql.exec("INSERT INTO canary_alerts VALUES ('legacy-1', 100, 'degraded', 's', '{}', 'delivered')")

    const store = new SqliteCanaryStore(sql, { failThreshold: 1, recoverThreshold: 1, maxHistoryRuns: 2 })
    expect(store.pendingCount()).toBe(0)
    expect(store.listAlerts(10)[0]?.deliveryStatus).toBe("accepted")

    // Tick 1 fails -> creates pending alert; duplicate/older tick is ignored.
    const r1 = store.recordRun(makeCanaryReport(1_000, false))
    expect(r1.duplicate).toBe(false)
    expect(r1.alertBatch?.kind).toBe("degraded")
    expect(store.recordRun(makeCanaryReport(1_000, true)).duplicate).toBe(true)
    expect(store.recordRun(makeCanaryReport(900, true)).duplicate).toBe(true)

    // 3 more healthy ticks prune tick 1 from canary_runs (maxHistoryRuns=2), yet pendingAlerts still restores its saved report.
    store.recordRun(makeCanaryReport(2_000, true))
    store.recordRun(makeCanaryReport(3_000, true))
    store.recordRun(makeCanaryReport(4_000, true))
    expect(store.listRuns(10)).toHaveLength(2)
    expect(store.pendingAlerts().some((p) => p.batch.alertId === r1.alertBatch!.alertId)).toBe(true)

    // Unconfigured delivery (0 outcomes) marks unconfigured; full acceptance cleans up saved report.
    store.recordDeliveries(r1.alertBatch!.alertId, [], 4_000)
    expect(store.listAlerts(10).find((a) => a.alertId === r1.alertBatch!.alertId)?.deliveryStatus).toBe("unconfigured")
    store.requireChannels(r1.alertBatch!.alertId, ["webhook"])
    store.recordDeliveries(r1.alertBatch!.alertId, [{ channel: "webhook", ok: true, status: 200 }], 4_100)
    expect(store.acceptedChannels(r1.alertBatch!.alertId).has("webhook")).toBe(true)
    expect(
      sql.exec("SELECT v FROM canary_meta WHERE k = ?", `alert-report:${r1.alertBatch!.alertId}`).toArray(),
    ).toHaveLength(0)

    // evaluateTransitions repeat_red + mixed batch summary.
    const rep = makeCanaryReport(5_000, false, "a")
    const okProbe = makeCanaryReport(5_000, true, "b").probes[0]!
    const mixedReport: CanaryReport = {
      ...rep,
      probes: [rep.probes[0]!, okProbe],
    }
    const prev = new Map([
      ["a", { probeId: "a", status: "failing" as const, consecutiveFailures: 2, consecutiveSuccesses: 0, lastAlertedState: "failing" as const, lastAlertedAt: 1_000, lastChangedAt: 1_000, lastError: "down" }],
      ["b", { probeId: "b", status: "failing" as const, consecutiveFailures: 2, consecutiveSuccesses: 0, lastAlertedState: "failing" as const, lastAlertedAt: 1_000, lastChangedAt: 1_000, lastError: "down" }],
    ])
    const res = evaluateTransitions(prev, mixedReport, { failThreshold: 1, recoverThreshold: 1, repeatAlertAfterMs: 3_000 })
    expect(res.transitions.map((t) => `${t.probeId}:${t.kind}`)).toEqual(["a:repeat_red", "b:red_to_green"])
    expect(res.alertBatch?.kind).toBe("mixed")
    expect(res.alertBatch?.summary).toContain("STILL RED")
    expect(res.alertBatch?.summary).toContain("RECOVERED")
  })

  // 20
  it("Canary alerts & CanaryCore enforce channel isolation, Slack/Telegram caps, /healthz freshness, read/admin auth, and /history clamping", async () => {
    expect(
      configuredChannels({
        webhookUrl: "  https://hooks.example/a ",
        slackWebhookUrl: "   ",
        telegramBotToken: "token-only",
      }),
    ).toEqual(["webhook"])

    const transitions: Array<ProbeStateTransition> = Array.from({ length: 18 }, (_, i) => ({
      probeId: `probe-${i}`,
      probeName: `Probe ${i}`,
      group: "homepage",
      url: `https://smithers.sh/p/${i}`,
      kind: "green_to_red",
      previousStatus: "suspect",
      nextStatus: "failing",
      consecutiveFailures: 2,
      durationMs: 120 + i,
      status: 503,
      error: "E".repeat(400),
    }))
    const report = makeCanaryReport(1_797_552_000_000, false)
    const batch: CanaryAlertBatch = {
      alertId: "alert-1",
      at: report.timestampMs,
      vantage: "unit",
      overall: "red",
      kind: "degraded",
      transitions,
      summary: "degraded",
      counts: report.counts,
    }
    expect(buildSlackPayload(batch, report).text).toContain("…and 6 more.")
    expect(buildTelegramText(batch, report).length).toBeLessThanOrEqual(4000)

    // dispatchAlerts redacts transport errors and honors webhookSecret + idempotency-key.
    let sawAuth = ""
    let sawIdem = ""
    const outcomes = await dispatchAlerts(
      batch,
      report,
      { webhookUrl: "https://hooks.example/wh", webhookSecret: "sec-1", slackWebhookUrl: "https://hooks.example/sl" },
      (async (url, init) => {
        if (url.endsWith("/wh")) {
          sawAuth = init?.headers?.["authorization"] ?? ""
          sawIdem = init?.headers?.["idempotency-key"] ?? ""
          return { status: 200, headers: { get: () => null }, text: async () => "ok", json: async () => ({}) }
        }
        throw new Error("secret-network-hostname")
      }) satisfies CanaryFetch,
    )
    expect(sawAuth).toBe("Bearer sec-1")
    expect(sawIdem).toBe("alert-1")
    expect(outcomes.find((o) => o.channel === "slack")).toMatchObject({
      ok: false,
      error: "Notification transport failed [REDACTED]",
    })

    // drainAlerts: failing webhook blocks later webhook alerts while email keeps delivering in order.
    const store = new SqliteCanaryStore(makeMemorySql(), { failThreshold: 1, recoverThreshold: 1 })
    store.recordRun(makeCanaryReport(10_000, false))
    store.recordRun(makeCanaryReport(20_000, true))
    const emails: Array<string> = []
    const whCalls: Array<string> = []
    const sink: AlertSinkConfig = {
      webhookUrl: "https://hooks.example/wh",
      email: async (b) => {
        emails.push(b.kind)
        return true
      },
    }
    await drainAlerts(store, 20_000, sink, async (_u, init) => {
      whCalls.push(init?.headers?.["x-smithers-canary-event"] ?? "")
      return { status: 503, headers: { get: () => null }, text: async () => "", json: async () => ({}) }
    })
    expect(whCalls).toEqual(["degraded"]) // second webhook blocked by first failure to preserve order
    expect(emails).toEqual(["degraded", "recovery"]) // email was not starved

    // CanaryCore HTTP handler: /healthz freshness, /status read auth + KV fallback, /history limit clamp, /run admin auth.
    let latest: CanaryReport | null = makeCanaryReport(Date.now() - 60_000, true)
    const seenLimits: Array<number | undefined> = []
    const stub: CanaryMonitorStub = {
      tick: async (at) => ({ duplicate: false, report: makeCanaryReport(at, true), transitionCount: 0, alertId: null, deliveries: [] }),
      latestStatus: async () => latest,
      history: async (limit) => {
        seenLimits.push(limit)
        return { pendingAlertCount: 0, configuredChannelCount: 0, runs: [], alerts: [] }
      },
    }
    const env: CanaryWorkerEnv = {
      CANARY_MONITOR: { getByName: () => stub },
      CANARY_READ_TOKEN: "read-tok",
      CANARY_ADMIN_TOKEN: "admin-tok",
      CANARY_HISTORY: {
        get: async () => makeCanaryReport(Date.now() - 10 * 60_000, true),
        put: async () => {},
      },
    }

    expect((await handleCanaryFetch(new Request("https://c.test/healthz"), env)).status).toBe(200)
    const headOk = await handleCanaryFetch(new Request("https://c.test/healthz", { method: "HEAD" }), env)
    expect(headOk.status).toBe(200)
    expect(await headOk.text()).toBe("")

    // Expired (>7m) latest falls back from KV and marks status unknown/expired; /healthz returns 503.
    latest = null
    expect((await handleCanaryFetch(new Request("https://c.test/healthz"), env)).status).toBe(503)
    expect((await handleCanaryFetch(new Request("https://c.test/status"), env)).status).toBe(401)
    const stRes = await handleCanaryFetch(
      new Request("https://c.test/status", { headers: { authorization: "Bearer read-tok" } }),
      env,
    )
    expect(stRes.status).toBe(200)
    expect(await stRes.json()).toMatchObject({ overall: "unknown", evidence: "expired" })

    await handleCanaryFetch(
      new Request("https://c.test/history?limit=999", { headers: { authorization: "Bearer read-tok" } }),
      env,
    )
    await handleCanaryFetch(
      new Request("https://c.test/history?limit=-3", { headers: { authorization: "Bearer read-tok" } }),
      env,
    )
    expect(seenLimits).toEqual([200, 50])

    expect(
      (await handleCanaryFetch(new Request("https://c.test/run", { method: "POST" }), { ...env, CANARY_ADMIN_TOKEN: undefined })).status,
    ).toBe(503)
    expect(
      (await handleCanaryFetch(new Request("https://c.test/run", { method: "POST", headers: { authorization: "Bearer wrong" } }), env)).status,
    ).toBe(401)
    expect(
      (await handleCanaryFetch(new Request("https://c.test/run", { method: "POST", headers: { authorization: "Bearer admin-tok" } }), env)).status,
    ).toBe(200)
    expect((await handleCanaryFetch(new Request("https://c.test/nope"), env)).status).toBe(404)
  })
})
