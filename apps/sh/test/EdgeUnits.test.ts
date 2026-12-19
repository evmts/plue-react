import { createHash, createHmac } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MICRO_USD_PER_USD } from "@smthrs/mvp/contracts/billing"
import { Effect, Result } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ForbiddenError } from "../src/protocol/Errors.ts"
import { recoveryMessage, repoSlug, sandboxIsRunnable, type Sandbox, type User } from "../src/protocol/Schemas.ts"
import { openLocalStorage } from "../src/server/LocalStorage.ts"
import { duration } from "../src/ui/CiLayout.ts"
import { money, quote, sessionMinutes } from "../src/ui/CloudPricing.ts"
import { AppRoute, isRepositoryRoute, isRepositorySandboxRoute, repositoryRoute } from "../src/ui/routes.ts"
import {
  type AuthConfig,
  authenticateRequest,
  clearOAuthStateCookieHeader,
  clearSessionCookieHeader,
  oauthStateCookieHeader,
  oauthStateCookieName,
  readOAuthStateCookie,
  sessionCookieHeader,
  signOAuthState,
  signUserToken,
  verifyOAuthState,
  verifyUserToken,
} from "../worker/Auth.ts"
import { deriveCitcHubSecret, mintCitcToken, normalizeCitcActor } from "../worker/CitcBridge.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { utcDayStartMs } from "../worker/HubCore.ts"
import { requireRunningSandbox } from "../worker/Policy.ts"
import * as PublicSource from "../worker/PublicSource.ts"
import { REDACTED_CREDENTIAL, redactCredentials } from "../worker/Redaction.ts"
import {
  noRepositoryAdmission,
  repositoryAdmission,
  requireRepositoryAdmission,
  sourceRequestKey,
} from "../worker/RepositoryAdmission.ts"
import { verifyAuthToken } from "../worker/citc/Auth.ts"
import { bytesToHex, hexToBytes } from "../worker/citc/Manifest.ts"

const secret = "edge-unit-session-secret-0123456789abcdef"
const ada: User = { id: "gh:7", login: "ada", avatarUrl: "", role: "user" }

// A token assembled with node:crypto rather than the production signer.
const handSigned = (key: string, body: string) => body + "." + createHmac("sha256", key).update(body).digest("base64url")
const handSignedJson = (key: string, payload: Record<string, unknown>) =>
  handSigned(key, Buffer.from(JSON.stringify(payload)).toString("base64url"))
const nowSeconds = () => Math.floor(Date.now() / 1000)

describe("local storage adapter", () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "sh-edge-units-")) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  // 1
  it("runs scripts, returns rows from reads and counts rows from writes", () => {
    const storage = openLocalStorage(join(dir, "application.sqlite"))
    try {
      const run = (query: string, ...bindings: unknown[]) => {
        const result = storage.sql.exec(query, ...bindings)
        return { rows: result.toArray(), written: "rowsWritten" in result ? result.rowsWritten : undefined }
      }
      expect(run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL); CREATE INDEX notes_body ON notes(body)"))
        .toEqual({ rows: [], written: undefined })
      expect(run("INSERT INTO notes (body) VALUES (?)", "first")).toEqual({ rows: [], written: 1 })
      expect(run("INSERT INTO notes (body) VALUES (?)", "second")).toEqual({ rows: [], written: 1 })
      expect(run("UPDATE notes SET body = body || '!'")).toEqual({ rows: [], written: 2 })
      // The metadata store reads its compare-and-swap outcome this way.
      expect(run("SELECT changes() AS n").rows).toEqual([{ n: 2 }])
      expect(run("UPDATE notes SET body = ? WHERE id = ?", "never", 99)).toEqual({ rows: [], written: 0 })
      expect(run("  select id, body FROM notes ORDER BY id").rows).toEqual([{ id: 1, body: "first!" }, { id: 2, body: "second!" }])
      // Its atomic transaction is one WITH ... INSERT ... RETURNING statement.
      expect(run("WITH incoming(body) AS (SELECT ?) INSERT INTO notes (body) SELECT body FROM incoming RETURNING id, body", "third").rows)
        .toEqual([{ id: 3, body: "third" }])
      expect(run("SELECT count(*) AS n FROM notes WHERE body = ?", "third").rows).toEqual([{ n: 1 }])
      expect(run("PRAGMA journal_mode").rows).toEqual([{ journal_mode: "wal" }])
    } finally { storage.close() }
  })

  // 2
  it("stores objects by exact key as independent copies and replaces them whole", async () => {
    const storage = openLocalStorage(join(dir, "application.sqlite"))
    try {
      const read = async (key: string) => {
        const object = await storage.objects.get(key)
        return object === null ? null : { size: object.size, bytes: Array.from(new Uint8Array(await object.arrayBuffer())) }
      }
      expect(await read("blobs/a")).toBeNull()
      expect(await storage.objects.head("blobs/a")).toBeNull()

      const original = Uint8Array.from([0, 255, 1, 0, 128])
      await storage.objects.put("blobs/a", original)
      original.fill(7)
      expect(await read("blobs/a")).toEqual({ size: 5, bytes: [0, 255, 1, 0, 128] })
      expect(await storage.objects.head("blobs/a")).not.toBeNull()
      expect(await read("blobs/")).toBeNull()
      expect(await read("blobs/ab")).toBeNull()

      const first = await storage.objects.get("blobs/a")
      if (first === null) throw new Error("Expected the stored object")
      new Uint8Array(await first.arrayBuffer()).fill(9)
      expect(await read("blobs/a")).toEqual({ size: 5, bytes: [0, 255, 1, 0, 128] })

      await storage.objects.put("blobs/a", Uint8Array.from([42]))
      await storage.objects.put("blobs/ab", Uint8Array.from([1, 2]))
      expect(await read("blobs/a")).toEqual({ size: 1, bytes: [42] })
      expect(await read("blobs/ab")).toEqual({ size: 2, bytes: [1, 2] })
    } finally { storage.close() }
  })

  // 3
  it("commits a transaction's result, rolls back every write on a throw and keeps committed data across a reopen", async () => {
    const file = join(dir, "application.sqlite")
    const first = openLocalStorage(file)
    const counters = (storage: ReturnType<typeof openLocalStorage>) =>
      storage.sql.exec("SELECT name, value FROM counters ORDER BY name").toArray()
    try {
      first.sql.exec("CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)")
      expect(first.transactionSync(() => {
        first.sql.exec("INSERT INTO counters VALUES (?, ?)", "kept", 1)
        return "committed"
      })).toBe("committed")

      const failure = new Error("abort this transaction")
      expect(() => first.transactionSync(() => {
        first.sql.exec("INSERT INTO counters VALUES (?, ?)", "lost", 2)
        first.sql.exec("UPDATE counters SET value = 99 WHERE name = ?", "kept")
        throw failure
      })).toThrow(failure)
      expect(counters(first)).toEqual([{ name: "kept", value: 1 }])

      // A constraint failure is rolled back the same way and leaves the connection usable.
      expect(() => first.transactionSync(() => {
        first.sql.exec("INSERT INTO counters VALUES (?, ?)", "partial", 3)
        first.sql.exec("INSERT INTO counters VALUES (?, ?)", "kept", 4)
      })).toThrow()
      expect(counters(first)).toEqual([{ name: "kept", value: 1 }])
      first.transactionSync(() => { first.sql.exec("INSERT INTO counters VALUES (?, ?)", "later", 5) })
      await first.objects.put("receipt", Uint8Array.from([3, 1, 4]))
    } finally { first.close() }

    const second = openLocalStorage(file)
    try {
      expect(counters(second)).toEqual([{ name: "kept", value: 1 }, { name: "later", value: 5 }])
      const receipt = await second.objects.get("receipt")
      expect(receipt === null ? null : Array.from(new Uint8Array(await receipt.arrayBuffer()))).toEqual([3, 1, 4])
    } finally { second.close() }
  })
})

describe("repository admission", () => {
  // 4
  it("requires an approved repository with a stable refusal and approves nothing by default", async () => {
    expect(noRepositoryAdmission.isApproved("acme", "app")).toBe(false)
    expect(noRepositoryAdmission.canProvision("will")).toBe(false)
    expect(noRepositoryAdmission.canProvision("")).toBe(false)
    expect(sourceRequestKey("acme/app")).toBe("repo-source/request/acme/app")

    const refused = await Effect.runPromise(Effect.result(requireRepositoryAdmission(noRepositoryAdmission, "acme", "app")))
    if (!Result.isFailure(refused)) throw new Error("Expected the unapproved repository to be refused")
    expect(refused.failure).toBeInstanceOf(ForbiddenError)
    expect([refused.failure.code, refused.failure.message]).toEqual(["repository_not_added", "Repository not added."])

    const listed = repositoryAdmission("acme/app")
    expect(await Effect.runPromise(requireRepositoryAdmission(listed, " ACME ", "App.git"))).toBeUndefined()
    const other = await Effect.runPromise(Effect.result(requireRepositoryAdmission(listed, "acme", "app2")))
    expect(Result.isFailure(other)).toBe(true)
  })

  // 5
  it("honours an operator-added repository only while its operator is still a provisioner", () => {
    const added = new Map([["acme/tools", "Will"], ["acme/ghost", "mallory"]])
    const lookups: string[] = []
    const addedBy = (slug: string) => {
      lookups.push(slug)
      return added.get(slug)
    }
    const admission = repositoryAdmission(" Acme/App.git , solo, a/b/c, /x, acme/ ,,", new Set(["WILL"]), addedBy)

    // A listed slug is approved without consulting the operator record.
    expect(admission.isApproved("acme", "app")).toBe(true)
    expect(lookups).toEqual([])
    // Malformed list entries approve nothing.
    expect(admission.isApproved("a", "b")).toBe(false)
    expect(admission.isApproved("solo", "solo")).toBe(false)
    expect(admission.isApproved("ACME", "Tools.git")).toBe(true)
    expect(admission.isApproved("acme", "ghost")).toBe(false)
    expect(admission.isApproved("acme", "unknown")).toBe(false)
    expect(lookups).toEqual(["a/b", "solo/solo", "acme/tools", "acme/ghost", "acme/unknown"])
    // A name no host could serve is refused before any lookup.
    expect(admission.isApproved("bad org!", "tools")).toBe(false)
    expect(admission.isApproved("acme", "..")).toBe(false)
    expect(lookups).toHaveLength(5)

    expect(admission.canProvision("wILL")).toBe(true)
    expect(admission.canProvision("mallory")).toBe(false)

    const revoked = repositoryAdmission("", new Set(), addedBy)
    expect(revoked.isApproved("acme", "tools")).toBe(false)
    expect(revoked.canProvision("will")).toBe(false)
  })
})

// 6
it("formats prices with two to six decimals and quotes a session against its cap", () => {
  expect(MICRO_USD_PER_USD).toBe(1_000_000)
  expect([0, 1, 100, 120_000, 123_400, 123_456, 1_000_000, 1_500_000, 12_345_678, -250_000, -1].map(money)).toEqual([
    "$0.00", "$0.000001", "$0.0001", "$0.12", "$0.1234", "$0.123456", "$1.00", "$1.50", "$12.345678", "-$0.25", "-$0.000001",
  ])
  expect(sessionMinutes).toEqual([15, 60])
  for (const limit of sessionMinutes) {
    const full = quote(limit, limit)
    expect(full.returned).toBe("$0.00")
    expect(full.used).toBe(full.held)
    // Time past the cap is never billed, and the hold does not depend on use.
    expect(quote(limit, limit * 4)).toEqual(full)
    expect(quote(limit, 0).held).toBe(full.held)
  }
})

describe("storage hub identity", () => {
  // 7
  it("turns any login into a valid storage actor", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["will", "will"],
      ["  Will Cory  ", "Will-Cory"],
      ["dev:bot@smithers.sh", "dev:bot@smithers.sh"],
      ["a/b\\c", "a-b-c"],
      ["é", "-"],
      ["😀", "--"],
      ["", "smithers"],
      ["   ", "smithers"],
      ["x".repeat(200), "x".repeat(128)],
      [" " + "y".repeat(128) + "z", "y".repeat(128)],
    ]
    for (const [login, actor] of cases) {
      expect(normalizeCitcActor(login), JSON.stringify(login)).toBe(actor)
      expect(normalizeCitcActor(login)).toMatch(/^[A-Za-z0-9._@:-]{1,128}$/)
      expect(normalizeCitcActor(normalizeCitcActor(login))).toBe(actor)
    }
  })

  // 8
  it("mints storage tokens under a derived secret for a day by default", () => {
    const hubSecret = deriveCitcHubSecret(secret)
    expect(hubSecret).toBe(createHash("sha256").update("smithers-citc-hub-v1:" + secret).digest("hex"))
    expect(deriveCitcHubSecret(secret + "x")).not.toBe(hubSecret)

    const before = Date.now()
    const token = mintCitcToken(secret, " Will Cory ", [])
    const after = Date.now()
    expect(token.startsWith("sh1.")).toBe(true)
    const verified = verifyAuthToken(hubSecret, token, after)
    if (!verified.ok) throw new Error("Expected the minted token to verify: " + verified.reason)
    expect(verified.payload.actor).toBe("Will-Cory")
    expect(verified.payload.repos).toBeUndefined()
    expect(verified.payload.sandbox).toBeUndefined()
    expect(verified.payload.iatMs).toBeGreaterThanOrEqual(before)
    expect(verified.payload.iatMs).toBeLessThanOrEqual(after)
    expect(verified.payload.expMs - verified.payload.iatMs).toBe(86_400_000)
    // The session secret itself never verifies a storage token.
    expect(verifyAuthToken(secret, token, after).ok).toBe(false)

    const scoped = verifyAuthToken(hubSecret, mintCitcToken(secret, "will", ["acme/app"], 5_000), Date.now())
    if (!scoped.ok) throw new Error("Expected the scoped token to verify: " + scoped.reason)
    expect(scoped.payload.repos).toEqual(["acme/app"])
    expect(scoped.payload.expMs - scoped.payload.iatMs).toBe(5_000)
    const scopedToken = mintCitcToken(secret, "will", ["acme/app"], 5_000)
    expect(verifyAuthToken(hubSecret, scopedToken, Date.now() + 6_000)).toMatchObject({ ok: false, reason: "expired" })
  })
})

// 9
it("converts content digests between hex and bytes and names the first unusable byte", () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => (index * 37 + 250) % 256)
  const hex = bytesToHex(bytes)
  expect(hex).toBe(Buffer.from(bytes).toString("hex"))
  expect(hex).toHaveLength(64)
  expect(Array.from(hexToBytes(hex))).toEqual(Array.from(bytes))
  expect(bytesToHex(hexToBytes(hex.toUpperCase()))).toBe(hex)
  expect(bytesToHex(hexToBytes("0".repeat(64)))).toBe("0".repeat(64))
  expect(bytesToHex(hexToBytes("f".repeat(64)))).toBe("f".repeat(64))
  expect(bytesToHex(new Uint8Array(0))).toBe("")
  expect(bytesToHex(Uint8Array.from([0, 1, 15, 16, 255]))).toBe("00010f10ff")

  expect(() => hexToBytes(hex.slice(1))).toThrow("expected 64-char sha256 hex, got length 63")
  expect(() => hexToBytes(hex + "00")).toThrow("expected 64-char sha256 hex, got length 66")
  expect(() => hexToBytes("")).toThrow("expected 64-char sha256 hex, got length 0")
  expect(() => hexToBytes("00".repeat(5) + "zz" + "00".repeat(26))).toThrow("invalid hex byte at offset 10")
  expect(() => hexToBytes("00".repeat(31) + "xy")).toThrow("invalid hex byte at offset 62")
})

// 10
it("labels durations in milliseconds, tenths of a second and whole minutes at each boundary", () => {
  expect([0, 0.4, 12, 999, 999.4].map(duration)).toEqual(["0ms", "0ms", "12ms", "999ms", "999ms"])
  expect([1_000, 1_049, 1_549, 12_345, 59_949].map(duration)).toEqual(["1.0s", "1.0s", "1.5s", "12.3s", "59.9s"])
  expect([60_000, 60_999, 61_999, 119_999, 120_000, 3_599_999, 3_600_000, 5_025_000].map(duration))
    .toEqual(["1m 0s", "1m 0s", "1m 1s", "1m 59s", "2m 0s", "59m 59s", "60m 0s", "83m 45s"])
})

describe("session tokens", () => {
  const config: AuthConfig = { sessionSecret: secret, maintainerLogins: new Set(), allowDevLogin: false }
  const verify = (token: string, purpose?: "session") => Effect.runPromise(verifyUserToken(token, secret, purpose))

  // 11
  it("verifies independently signed tokens and reduces them to a known user shape", async () => {
    // The production signer writes exactly this format.
    const produced = await Effect.runPromise(signUserToken(ada, secret))
    const [body = "", signature = ""] = produced.split(".")
    expect(produced.split(".")).toHaveLength(2)
    expect(signature).toBe(createHmac("sha256", secret).update(body).digest("base64url"))
    expect(JSON.parse(Buffer.from(body, "base64url").toString("utf8"))).toMatchObject({ ...ada, purpose: "session" })

    // Unknown roles are users, extra claims are dropped and a token without an expiry does not expire.
    expect(await verify(handSignedJson(secret, { id: "gh:7", login: "ada", role: "owner" }))).toEqual(ada)
    expect(await verify(handSignedJson(secret, {
      id: "gh:8", login: "will", role: "maintainer", avatarUrl: "https://example.test/a.png", personId: "p-8", admin: true,
    }))).toEqual({ id: "gh:8", login: "will", role: "maintainer", avatarUrl: "https://example.test/a.png" })
    expect(await verify(handSignedJson(secret, { ...ada, exp: nowSeconds() + 60 }))).toEqual(ada)
    expect(await verify(handSignedJson(secret, { ...ada, exp: nowSeconds() - 60 }))).toBeNull()

    for (const incomplete of [{ login: "ada", role: "user" }, { id: "", login: "ada", role: "user" }, { id: "gh:7", role: "user" }, { id: "gh:7", login: "ada" }]) {
      expect(await verify(handSignedJson(secret, incomplete)), JSON.stringify(incomplete)).toBeNull()
    }
    expect(await verify(handSignedJson(secret, { ...ada }), "session")).toBeNull()
    expect(await verify(handSignedJson(secret, { ...ada, purpose: "delegated" }), "session")).toBeNull()
    expect(await verify(handSignedJson(secret, { ...ada, purpose: "session" }), "session")).toEqual(ada)

    const valid = handSignedJson(secret, { ...ada })
    expect(await verify(handSignedJson(secret + "x", { ...ada }))).toBeNull()
    expect(await verify(handSigned(secret, Buffer.from("not json").toString("base64url")))).toBeNull()
    expect(await verify("A" + valid)).toBeNull()
    expect(await verify(valid.replace(".", ""))).toBeNull()
    expect(await verify(valid.slice(valid.indexOf(".")))).toBeNull()
    expect(await verify("")).toBeNull()
  })

  // 12
  it("prefers a bearer token over cookies and reads the session cookie by exact name", async () => {
    const session = await Effect.runPromise(signUserToken(ada, secret))
    const delegated = await Effect.runPromise(signUserToken(ada, secret, 3600, "delegated"))
    const who = (headers: Record<string, string>) =>
      Effect.runPromise(authenticateRequest(new Request("https://sh.test/api/session", { headers }), config))

    expect(await who({ cookie: "theme=dark; smithers_sh_session=" + session + "; other=1" })).toEqual(ada)
    expect(await who({ cookie: "smithers_sh_session=" + session.replace(".", "%2E") })).toEqual(ada)
    expect(await who({ cookie: "xsmithers_sh_session=" + session })).toBeNull()
    expect(await who({ cookie: "smithers_sh_session_old=" + session })).toBeNull()
    expect(await who({ cookie: "smithers_sh_session=%E0%A4%A" })).toBeNull()
    // Only the first cookie of that name is considered.
    expect(await who({ cookie: "smithers_sh_session=garbage; smithers_sh_session=" + session })).toBeNull()
    expect(await who({})).toBeNull()

    // A delegated token works as a bearer credential but never as a browser session.
    expect(await who({ cookie: "smithers_sh_session=" + delegated })).toBeNull()
    expect(await who({ authorization: "Bearer " + delegated })).toEqual(ada)
    expect(await who({ authorization: "bearer   " + session + " " })).toEqual(ada)
    // A presented bearer token is the only credential considered.
    expect(await who({ authorization: "Bearer " + session.slice(0, -4), cookie: "smithers_sh_session=" + session })).toBeNull()
    expect(await who({ authorization: "Basic " + session, cookie: "smithers_sh_session=" + session })).toEqual(ada)
  })

  // 18
  it("accepts OAuth state only with its nonce and a numeric unexpired expiry", async () => {
    const check = (state: string, nonce: string, key = secret) => Effect.runPromise(verifyOAuthState(state, nonce, key))
    const live = nowSeconds() + 60

    const produced = await Effect.runPromise(signOAuthState("nonce-1", "/pricing", secret))
    expect(await check(produced, "nonce-1")).toEqual({ returnTo: "/pricing" })
    const claims = JSON.parse(Buffer.from(produced.split(".")[0] ?? "", "base64url").toString("utf8")) as { exp: number }
    expect(claims.exp - nowSeconds()).toBeGreaterThanOrEqual(598)
    expect(claims.exp - nowSeconds()).toBeLessThanOrEqual(600)

    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: live }), "n")).toEqual({ returnTo: "/ci" })
    // A destination that is not text falls back to the application.
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: 5, exp: live }), "n")).toEqual({ returnTo: "/app" })
    expect(await check(handSignedJson(secret, { nonce: "n", exp: live }), "n")).toEqual({ returnTo: "/app" })

    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: live }), "m")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: live }), "n ")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: "", returnTo: "/ci", exp: live }), "")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: 7, returnTo: "/ci", exp: live }), "7")).toBeNull()
    // Unlike a session token, state without a numeric expiry is refused.
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci" }), "n")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: String(live) }), "n")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: nowSeconds() - 60 }), "n")).toBeNull()
    expect(await check(handSignedJson(secret, { nonce: "n", returnTo: "/ci", exp: live }), "n", secret + "x")).toBeNull()
    expect(await check("no-dot", "n")).toBeNull()
  })

  // 20
  it("issues host-only, script-hidden cookies that are Secure only over HTTPS and scoped by scheme", () => {
    expect(sessionCookieHeader("a.b", false)).toBe("smithers_sh_session=a.b; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000")
    expect(sessionCookieHeader("a b;c", true)).toBe("smithers_sh_session=a%20b%3Bc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure")
    expect(sessionCookieHeader("t", false, 60)).toBe("smithers_sh_session=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60")
    expect(clearSessionCookieHeader(false)).toBe("smithers_sh_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
    expect(clearSessionCookieHeader(true)).toBe("smithers_sh_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure")

    expect([oauthStateCookieName(false), oauthStateCookieName(true)]).toEqual(["sh_oauth_state", "__Host-sh_oauth_state"])
    expect(oauthStateCookieHeader("n 1", false)).toBe("sh_oauth_state=n%201; Path=/; HttpOnly; SameSite=Lax; Max-Age=600")
    expect(oauthStateCookieHeader("n1", true)).toBe("__Host-sh_oauth_state=n1; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure")
    expect(clearOAuthStateCookieHeader(false)).toBe("sh_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
    expect(clearOAuthStateCookieHeader(true)).toBe("__Host-sh_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure")
    // No header carries a Domain attribute, which a __Host- cookie forbids.
    for (const header of [sessionCookieHeader("t", true), oauthStateCookieHeader("n", true), clearOAuthStateCookieHeader(true)]) {
      expect(header).not.toMatch(/domain=/i)
    }

    const request = (cookie: string) => new Request("https://sh.test/auth/callback", { headers: { cookie } })
    expect(readOAuthStateCookie(request("sh_oauth_state=n%201"), false)).toBe("n 1")
    expect(readOAuthStateCookie(request("sh_oauth_state=n1"), true)).toBeNull()
    expect(readOAuthStateCookie(request("__Host-sh_oauth_state=n2"), true)).toBe("n2")
    expect(readOAuthStateCookie(request("__Host-sh_oauth_state=n2"), false)).toBeNull()
  })
})

describe("public source arguments", () => {
  let requests = 0
  const offline = HttpClient.make(() => {
    requests += 1
    return Effect.die(new Error("A unit test reached the network"))
  })
  const build = (policy?: PublicSource.PublicSourcePolicy) =>
    Effect.runPromise(Effect.result(PublicSource.make(policy).pipe(Effect.provideService(HttpClient.HttpClient, offline))))
  const refusal = async <A>(effect: Effect.Effect<A, PublicSource.PublicSourceError>) => {
    const outcome = await Effect.runPromise(Effect.result(effect))
    return Result.isFailure(outcome) ? outcome.failure.code : "accepted"
  }
  beforeEach(() => { requests = 0 })

  // 13
  it("refuses an import policy with any field that is not a positive whole number", async () => {
    expect(Result.isSuccess(await build())).toBe(true)
    const fields = Object.keys(PublicSource.defaultPolicy) as ReadonlyArray<keyof PublicSource.PublicSourcePolicy>
    expect(fields).toHaveLength(7)
    const candidates = [
      ...fields.map(field => ({ ...PublicSource.defaultPolicy, [field]: 0 })),
      ...[-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(maxFiles => ({ ...PublicSource.defaultPolicy, maxFiles })),
    ]
    for (const policy of candidates) {
      const built = await build(policy)
      if (!Result.isFailure(built)) throw new Error("Expected the policy to be refused: " + JSON.stringify(policy))
      expect(built.failure).toBeInstanceOf(PublicSource.PublicSourceError)
      expect([built.failure.code, built.failure.retryable, built.failure.message])
        .toEqual(["invalid_policy", false, "Public repository source unavailable."])
    }
    expect(requests).toBe(0)
  })

  // 14
  it("refuses malformed repositories, pins and file entries before making any request", async () => {
    const built = await build()
    if (!Result.isSuccess(built)) throw new Error("Expected the default policy to build")
    const source = built.success
    const pin: PublicSource.SourcePin = { owner: "acme", repo: "app", defaultBranch: "main", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }
    const entry: PublicSource.SourceEntry = { path: "src/index.ts", sha: "c".repeat(40), mode: "100644", size: 12 }

    for (const [owner, repo] of [["-acme", "app"], ["a".repeat(40), "app"], ["acme", ".."], ["acme", "a/b"], ["", "app"], ["acme", ""]] as const) {
      expect(await refusal(source.resolve(owner, repo)), owner + "/" + repo).toBe("invalid_repository")
    }
    for (const broken of [{ ...pin, treeSha: "B".repeat(40) }, { ...pin, commitSha: "a".repeat(39) }, { ...pin, owner: "acme!" }, { ...pin, repo: "." }]) {
      expect(await refusal(source.enumerate(broken)), JSON.stringify(broken)).toBe("invalid_identity")
    }
    const badEntries: ReadonlyArray<PublicSource.SourceEntry> = [
      { ...entry, size: PublicSource.defaultPolicy.maxBlobBytes + 1 },
      { ...entry, size: -1 },
      { ...entry, size: 1.5 },
      { ...entry, sha: "z".repeat(40) },
      { ...entry, path: "src/../secret" },
      { ...entry, path: "src//index.ts" },
      { ...entry, path: "./index.ts" },
      { ...entry, path: "a\u0000b" },
      { ...entry, path: "\ud800" },
      { ...entry, path: "a".repeat(PublicSource.defaultPolicy.maxPathBytes + 1) },
      { ...entry, path: "é".repeat(PublicSource.defaultPolicy.maxPathBytes / 2 + 1) },
    ]
    for (const bad of badEntries) {
      expect(await refusal(source.readBlob(pin, bad)), JSON.stringify(bad).slice(0, 80)).toBe("blob_budget")
    }
    expect(await refusal(source.readBlob({ ...pin, treeSha: "short" }, entry))).toBe("blob_budget")
    expect(requests).toBe(0)
  })
})

// 15
it("routes reserved owner names under /app/repos and recognises every repository route", () => {
  const plain = repositoryRoute("acme", "app")
  const plainSandbox = repositoryRoute("acme", "app", "sb-1")
  expect([plain._tag, plainSandbox._tag]).toEqual(["Repo", "RepoSandbox"])
  expect(plain.params).toEqual({ org: "acme", repo: "app" })
  expect(plainSandbox.params).toEqual({ org: "acme", repo: "app", sandboxId: "sb-1" })

  for (const owner of ["api", "auth", "docs", "changelogs", "assets", "app", "API", "Docs"]) {
    const reserved = repositoryRoute(owner, "app")
    const reservedSandbox = repositoryRoute(owner, "app", "sb-1")
    expect([owner, reserved._tag, reservedSandbox._tag]).toEqual([owner, "ReservedRepo", "ReservedRepoSandbox"])
    expect(reservedSandbox.params).toEqual({ org: owner, repo: "app", sandboxId: "sb-1" })
    expect([isRepositoryRoute(reserved), isRepositorySandboxRoute(reserved)]).toEqual([true, false])
    expect([isRepositoryRoute(reservedSandbox), isRepositorySandboxRoute(reservedSandbox)]).toEqual([true, true])
  }
  // Names that merely contain a reserved word are ordinary owners.
  expect(["apis", "my-app", "docs2"].map(owner => repositoryRoute(owner, "app")._tag)).toEqual(["Repo", "Repo", "Repo"])

  expect([isRepositoryRoute(plain), isRepositorySandboxRoute(plain)]).toEqual([true, false])
  expect([isRepositoryRoute(plainSandbox), isRepositorySandboxRoute(plainSandbox)]).toEqual([true, true])
  for (const other of [AppRoute.App(), AppRoute.AppSandbox({ params: { sandboxId: "sb-1" } })]) {
    expect([other._tag, isRepositoryRoute(other), isRepositorySandboxRoute(other)]).toEqual([other._tag, false, false])
  }
})

// 16
it("treats only starting, ready and sleeping sandboxes as runnable and explains recovery by what can be restored", async () => {
  const scratch: Sandbox = {
    id: "sb-1", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
    ownerId: ada.id, ownerLogin: ada.login, status: "ready", headCommit: null, commits: [], lease: emptyLease(),
    createdAt: 1, updatedAt: 1,
  }
  const hosted: Sandbox = { ...scratch, id: "sb-2", kind: "repo", repo: { org: "acme", repo: "app", defaultBranch: "main" }, branch: "fork" }
  const statuses: ReadonlyArray<readonly [Sandbox["status"], boolean]> = [
    ["starting", true], ["ready", true], ["sleeping", true], ["stopping", false], ["stopped", false], ["recovery-required", false],
  ]
  for (const [status, runnable] of statuses) expect([status, sandboxIsRunnable({ status })]).toEqual([status, runnable])
  expect([sandboxIsRunnable(null), sandboxIsRunnable(undefined)]).toEqual([false, false])

  expect(recoveryMessage(scratch)).toBe("Recovery required. No container snapshot is available.")
  expect(recoveryMessage(hosted)).toBe("Recovery required. Only repository changes flushed to Hub can be restored.")
  for (const sandbox of [scratch, hosted]) {
    const refused = await Effect.runPromise(Effect.result(requireRunningSandbox({ ...sandbox, status: "recovery-required" })))
    if (!Result.isFailure(refused)) throw new Error("Expected a sandbox needing recovery to refuse execution")
    expect([refused.failure.code, refused.failure.status, refused.failure.message])
      .toEqual(["sandbox_recovery_required", 409, recoveryMessage(sandbox)])
  }

  expect(repoSlug(" Acme ", "App.git")).toBe("acme/app")
  // A name no host could serve still yields a stable lowercase key.
  expect(repoSlug(" My Org ", " Repo.GIT ")).toBe("my org/repo")
})

// 17
it("finds the UTC midnight at or before any instant, including before 1970", () => {
  const day = 86_400_000
  expect(utcDayStartMs(Date.UTC(2026, 11, 19, 23, 59, 59, 999))).toBe(Date.UTC(2026, 11, 19))
  expect(utcDayStartMs(Date.UTC(2026, 11, 19))).toBe(Date.UTC(2026, 11, 19))
  expect(utcDayStartMs(Date.UTC(2028, 1, 29, 12))).toBe(Date.UTC(2028, 1, 29))
  expect([0, 1, day - 1, day, day + 1].map(utcDayStartMs)).toEqual([0, 0, 0, day, day])
  expect([-1, -day, -day - 1].map(utcDayStartMs)).toEqual([-day, -day, -2 * day])
  for (const instant of [Date.UTC(1999, 11, 31, 23, 59, 59), Date.UTC(2024, 1, 29, 0, 0, 1), Date.UTC(2038, 0, 19, 3, 14, 8)]) {
    const start = utcDayStartMs(instant)
    expect(start).toBe(Date.parse(new Date(instant).toISOString().slice(0, 10) + "T00:00:00.000Z"))
    expect(utcDayStartMs(start)).toBe(start)
  }
})

// 19
it("removes known credentials exactly and token-shaped text only from the minimum credential length", () => {
  const hub = "sh1.abcdefgh.ABCDEFGH"
  const signed = "eyJ" + "a".repeat(16) + "." + "b".repeat(16)
  expect(REDACTED_CREDENTIAL).toBe("[redacted credential]")
  expect(redactCredentials("token=" + hub + " next")).toBe("token=[redacted credential] next")
  expect(redactCredentials(signed + "\n" + hub)).toBe("[redacted credential]\n[redacted credential]")
  // The whole run of token characters goes, not just the minimum.
  expect(redactCredentials(hub + "_-xyz!")).toBe("[redacted credential]!")

  for (const short of ["sh1.abcdefg.ABCDEFGH", "sh1.abcdefgh.ABCDEFG", "sh1.abcdefghABCDEFGH", "eyJ" + "a".repeat(15) + "." + "b".repeat(16), "eyJ" + "a".repeat(16) + "." + "b".repeat(15), "sh1", "eyJ", "ssh1.x y"]) {
    expect(redactCredentials(short), short).toBe(short)
  }

  // Known values are matched literally, wherever they occur, before any pattern.
  const password = "p@ss.w+rd(1)$&"
  expect(redactCredentials("a " + password + " b pXss.w+rd(1)$& " + password, [password]))
    .toBe("a [redacted credential] b pXss.w+rd(1)$& [redacted credential]")
  expect(redactCredentials("abc", [""])).toBe("abc")
  expect(redactCredentials("abc", ["", "b"])).toBe("a[redacted credential]c")
  expect(redactCredentials("plain output", ["absent"])).toBe("plain output")
  expect(redactCredentials("", [password])).toBe("")
})
