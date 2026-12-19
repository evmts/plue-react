import assert from "node:assert/strict"
import { createHash, createHmac } from "node:crypto"
import { Effect, Result } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import { it } from "vitest"
import { detectProxyErrorPage } from "../src/canary/runner.ts"
import type { Sandbox, User } from "../src/protocol/Schemas.ts"
import { openLocalStorage } from "../src/server/LocalStorage.ts"
import { duration } from "../src/ui/CiLayout.ts"
import {
  type AuthConfig,
  authenticatePersonMergeRequest,
  authenticateRequest,
  authenticateSessionRequest,
  oauthStateCookieHeader,
  readOAuthStateCookie,
  signOAuthState,
  signUserToken,
  verifyOAuthState,
  verifyUserToken,
} from "../worker/Auth.ts"
import { deriveCitcHubSecret, mintCitcToken, normalizeCitcActor } from "../worker/CitcBridge.ts"
import type { SandboxTerminalBridge } from "../worker/CodeModeMcp.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore, utcDayStartMs } from "../worker/HubCore.ts"
import * as PublicSource from "../worker/PublicSource.ts"
import { REDACTED_CREDENTIAL, redactCredentials } from "../worker/Redaction.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { handleRequest } from "../worker/Router.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import { forwardWaitlistJoin } from "../worker/WaitlistProxy.ts"
import { verifyAuthToken } from "../worker/citc/Auth.ts"
import { bytesToHex, hexToBytes } from "../worker/citc/Manifest.ts"
import { ciViews } from "../worker/cloud/CiView.ts"

// Every property replays from one integer. A failure names the seed of the failing case.
const seed = Number(process.env.EFFECT_FUZZ_SEED ?? 20261219)
const runs = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? 100)
assert(Number.isSafeInteger(seed) && Number.isSafeInteger(runs) && runs > 0)

type Draw = (limit: number) => number
function property(name: string, check: (draw: Draw) => void | Promise<void>) {
  it(name, async () => {
    for (let i = 0; i < runs; i++) {
      let state = Math.imul(seed + i, 0x9e3779b1) >>> 0
      try {
        await check(limit => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0
          return Math.floor(state / 2 ** 32 * limit)
        })
      } catch (cause) {
        throw new Error("Replay with EFFECT_FUZZ_SEED=" + (seed + i) + " EFFECT_FUZZ_EXECUTIONS=1", { cause })
      }
    }
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const pick = <T>(draw: Draw, items: ReadonlyArray<T>): T => items[draw(items.length)]!
const flip = (draw: Draw) => draw(2) === 1
const text = (draw: Draw, alphabet: ReadonlyArray<string>, min: number, max: number) =>
  list(min + draw(max - min + 1), () => pick(draw, alphabet)).join("")
const shuffle = <T>(draw: Draw, items: ReadonlyArray<T>): T[] => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = draw(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

const ascii = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~!*"]
const base64url = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"]
// Whole code points only, so every string is well-formed UTF-16.
const unicode = [..."abzAZ059 ._@:-/\\\"'<>&=;,%+\t"].concat(["é", "ß", "漢", "😀", " ", "\n"])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const config = (sessionSecret: string): AuthConfig => ({ sessionSecret, maintainerLogins: new Set(), allowDevLogin: false })
const person = (draw: Draw, role: User["role"] = pick(draw, ["user", "maintainer"] as const)): User =>
  ({ id: "gh:" + draw(1_000_000), login: text(draw, unicode, 1, 24), avatarUrl: flip(draw) ? "" : "https://example.test/" + draw(99) + ".png", role })
const handSigned = (key: string, payload: Record<string, unknown>) => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return body + "." + createHmac("sha256", key).update(body).digest("base64url")
}

// An actor name written out character by character from the documented alphabet.
const actorAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._@:-"
const expectedActor = (login: string) => {
  let start = 0
  let end = login.length
  while (start < end && /\s/.test(login[start]!)) start++
  while (end > start && /\s/.test(login[end - 1]!)) end--
  let actor = ""
  for (let i = start; i < end && actor.length < 128; i++) actor += actorAlphabet.includes(login[i]!) ? login[i] : "-"
  return actor === "" ? "smithers" : actor
}

// Repositories as a person might type them: any case, stray spaces, an optional .git.
const owners = ["acme", "Smithers-AI", "a1", "x-y"] as const
const names = ["app", "Repo.js", "tools_1", "a.b-c"] as const
const pairs = owners.flatMap(owner => names.map(name => ({ owner, name, slug: (owner + "/" + name).toLowerCase() })))
const recase = (draw: Draw, value: string) => [...value].map(ch => flip(draw) ? ch.toUpperCase() : ch.toLowerCase()).join("")
const pad = (draw: Draw, value: string) => pick(draw, ["", " ", "  "]) + value + pick(draw, ["", " "])

// 1
property("a duration label parses back to within its unit's rounding and never runs backwards", draw => {
  const parse = (label: string): number => {
    const ms = /^(\d+)ms$/.exec(label)
    if (ms) return Number(ms[1])
    const tenths = /^(\d+)\.(\d)s$/.exec(label)
    if (tenths) return Number(tenths[1]) * 1000 + Number(tenths[2]) * 100
    const long = /^(\d+)m (\d+)s$/.exec(label)
    assert(long, "Unreadable duration " + JSON.stringify(label))
    assert(Number(long[2]) < 60, label)
    return Number(long[1]) * 60_000 + Number(long[2]) * 1000
  }
  const sample = () => pick(draw, [draw(1000), 1000 + draw(59_000), 60_000 + draw(10_000_000)]) + (flip(draw) ? 0 : draw(1000) / 1000)
  const [a, b] = [sample(), sample()].sort((x, y) => x - y) as [number, number]
  for (const ms of [a, b]) {
    const shown = parse(duration(ms))
    if (ms < 1000) assert(duration(ms).endsWith("ms") && Math.abs(shown - ms) <= 0.5, ms + " -> " + duration(ms))
    else if (ms < 60_000) assert(duration(ms).endsWith("s") && !duration(ms).includes("m") && Math.abs(shown - ms) <= 50.000001, ms + " -> " + duration(ms))
    else assert(shown <= ms && ms < shown + 1000 && shown >= 60_000, ms + " -> " + duration(ms))
  }
  assert(parse(duration(a)) <= parse(duration(b)), a + " then " + b)
})

// 2
property("the UTC day start agrees with the calendar date of any instant from year 1000 to 9999", draw => {
  const day = 86_400_000
  const instant = Date.UTC(1000, 0, 1) + draw(3_287_000) * day + draw(day)
  const start = utcDayStartMs(instant)
  assert.equal(start, Date.parse(new Date(instant).toISOString().slice(0, 10) + "T00:00:00.000Z"))
  assert(start <= instant && instant - start < day && Number.isInteger(start / day))
  assert.equal(utcDayStartMs(start), start)
  assert.equal(utcDayStartMs(start - 1), start - day)
  assert.equal(utcDayStartMs(start + day - 1), start)
})

// 3
property("any login becomes a storage actor from the documented alphabet, character for character", draw => {
  const login = text(draw, unicode, 0, 12) + (draw(8) === 0 ? "x".repeat(120 + draw(20)) : "") + text(draw, unicode, 0, 6)
  const actor = normalizeCitcActor(login)
  assert.equal(actor, expectedActor(login), JSON.stringify(login))
  assert.match(actor, /^[A-Za-z0-9._@:-]{1,128}$/)
  assert.equal(normalizeCitcActor(actor), actor)
})

// 4
property("digest bytes and hex convert both ways in either case and a bad byte is reported at its own offset", draw => {
  const bytes = Uint8Array.from(list(32, () => draw(256)))
  const hex = Buffer.from(bytes).toString("hex")
  assert.equal(bytesToHex(bytes), hex)
  assert.deepEqual(Array.from(hexToBytes(recase(draw, hex))), Array.from(bytes))
  const partial = bytes.subarray(draw(16), 16 + draw(17))
  assert.equal(bytesToHex(partial), Buffer.from(partial).toString("hex"))

  const at = draw(32)
  const broken = hex.slice(0, at * 2) + pick(draw, [..."ghijklmnopqrstuvwxyzGXZ"]) + hex.slice(at * 2 + 1)
  assert.throws(() => hexToBytes(broken), { message: "invalid hex byte at offset " + at * 2 })
  const wrong = pick(draw, [hex.slice(0, draw(64)), hex + text(draw, [..."0123456789abcdef"], 1, 8)])
  assert.throws(() => hexToBytes(wrong), { message: "expected 64-char sha256 hex, got length " + wrong.length })
})

// 5
property("a signed session token carries exactly its user and stops verifying after any one-character change", async draw => {
  const key = text(draw, ascii, 16, 48)
  const user = person(draw)
  const token = await run(signUserToken(user, key, 60 + draw(100_000), pick(draw, ["session", "delegated"] as const)))
  const dot = token.indexOf(".")
  assert.equal(token.slice(dot + 1), createHmac("sha256", key).update(token.slice(0, dot)).digest("base64url"))
  assert.deepEqual(await run(verifyUserToken(token, key)), user)
  assert.equal(await run(verifyUserToken(token, key + "x")), null)

  // A token signed outside the production signer is reduced to the same four fields.
  const role = pick(draw, ["maintainer", "user", "admin", "owner", ""])
  const foreign = handSigned(key, { id: user.id, login: user.login, role, extra: draw(9), ...(flip(draw) ? { avatarUrl: user.avatarUrl } : {}) })
  const reduced = await run(verifyUserToken(foreign, key))
  if (role === "") assert.equal(reduced, null)
  else assert.deepEqual({ ...reduced, avatarUrl: "" }, { id: user.id, login: user.login, avatarUrl: "", role: role === "maintainer" ? "maintainer" : "user" })

  // The final signature character carries padding bits, so it is left alone.
  let at = draw(token.length - 1)
  if (at === dot) at = 0
  const changed = token.slice(0, at) + pick(draw, base64url.filter(ch => ch !== token[at])) + token.slice(at + 1)
  assert.equal(await run(verifyUserToken(changed, key)), null, "changed character " + at)
})

// 6
property("the first cookie named exactly smithers_sh_session decides a browser session, whatever surrounds it", async draw => {
  const key = text(draw, ascii, 16, 32)
  const user = person(draw)
  const session = await run(signUserToken(user, key))
  const delegated = await run(signUserToken(user, key, 3600, "delegated"))
  const values = [["valid", session], ["delegated", delegated], ["garbage", "garbage"], ["empty", ""], ["encoding", "%zz"]] as const
  const decoys = ["theme", "smithers_sh_session2", "xsmithers_sh_session", "SMITHERS_SH_SESSION", "smithers_sh_sessio"]
  let verdict: string | undefined
  const parts = list(1 + draw(6), () => {
    const kind = draw(5)
    if (kind === 0) return pick(draw, ["flag", "=orphan", " "])
    const [label, value] = pick(draw, values)
    const name = kind === 1 ? "smithers_sh_session" : pick(draw, decoys)
    if (name === "smithers_sh_session") verdict ??= label
    return pad(draw, name) + "=" + pad(draw, value)
  })
  const request = new Request("https://sh.test/api/session", { headers: { cookie: parts.join(";") } })
  assert.deepEqual(await run(authenticateRequest(request, config(key))), verdict === "valid" ? user : null, JSON.stringify(parts.map(part => part.slice(0, 40))))
})

// 7
property("local storage behaves as a keyed object store beside a table whose transactions are all or nothing", async draw => {
  const storage = openLocalStorage(":memory:")
  try {
    storage.sql.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL)")
    const objects = new Map<string, number[]>()
    let table = new Map<string, number>()
    const keys = ["a", "a/b", "A", "b", "é", ""]
    for (let step = 0; step < 30; step++) {
      const key = pick(draw, keys)
      const op = draw(5)
      if (op === 0) {
        const bytes = list(1 + draw(8), () => draw(256))
        await storage.objects.put(key, Uint8Array.from(bytes))
        objects.set(key, bytes)
      } else if (op === 1) {
        const stored = await storage.objects.get(key)
        assert.deepEqual(stored === null ? undefined : { size: stored.size, bytes: Array.from(new Uint8Array(await stored.arrayBuffer())) },
          objects.has(key) ? { size: objects.get(key)!.length, bytes: objects.get(key) } : undefined)
        assert.equal(await storage.objects.head(key) !== null, objects.has(key))
      } else {
        const next = new Map(table)
        const abort = draw(3) === 0
        const body = () => {
          for (let write = 0; write < 1 + draw(3); write++) {
            const k = pick(draw, keys)
            if (flip(draw)) {
              const v = draw(1000)
              storage.sql.exec("INSERT INTO kv VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v)
              next.set(k, v)
            } else {
              const removed = storage.sql.exec("DELETE FROM kv WHERE k = ?", k)
              assert.equal("rowsWritten" in removed ? removed.rowsWritten : undefined, next.delete(k) ? 1 : 0)
            }
          }
          if (abort) throw new Error("abort")
          return step
        }
        if (abort) assert.throws(() => storage.transactionSync(body), { message: "abort" })
        else {
          assert.equal(storage.transactionSync(body), step)
          table = next
        }
      }
      assert.deepEqual(storage.sql.exec("SELECT k, v FROM kv ORDER BY k").toArray().map(row => [row["k"], row["v"]]),
        [...table].sort(([x], [y]) => Buffer.compare(Buffer.from(x), Buffer.from(y))), "step " + step)
    }
  } finally { storage.close() }
})

// 8
property("an approval list admits exactly its well-formed entries plus additions by a current provisioner", draw => {
  const listed = pairs.filter(() => draw(3) === 0)
  const junk = ["", "solo", "a/b/c", "bad org/x", "/x", "x/", "acme/..", "-acme/app"].filter(() => flip(draw))
  const entries = shuffle(draw, [...listed.map(pair => pad(draw, recase(draw, pair.owner) + "/" + recase(draw, pair.name) + (flip(draw) ? ".git" : ""))), ...junk])
  const provisioners = ["will", "root"].filter(() => flip(draw))
  const added = new Map(pairs.filter(() => draw(3) === 0).map(pair => [pair.slug, pick(draw, ["Will", "mallory", "ROOT"])]))
  const admission = repositoryAdmission(entries.join(","), new Set(provisioners.map(login => recase(draw, login))), slug => added.get(slug))

  for (const pair of pairs) {
    const operator = added.get(pair.slug)?.toLowerCase()
    const expected = listed.includes(pair) || (operator !== undefined && provisioners.includes(operator))
    assert.equal(admission.isApproved(pad(draw, recase(draw, pair.owner)), pad(draw, recase(draw, pair.name) + (flip(draw) ? ".git" : ""))), expected, pair.slug)
  }
  for (const [owner, name] of [["solo", "solo"], ["a", "b"], ["bad org", "x"], ["x", ""], ["acme", ".."], ["acme", "app/extra"]] as const) {
    assert.equal(admission.isApproved(owner, name), false, owner + "/" + name)
  }
  for (const login of ["will", "root", "mallory"]) assert.equal(admission.canProvision(recase(draw, login)), provisioners.includes(login))
})

// 9
property("known secrets vanish exactly where they were printed, in any order of the known list", draw => {
  const words = ["build", "ok", "deploying", "to", "production", "exit", "status", "token", "sh", "ey"]
  const symbols = [..."ABCDEFGHJKLMNPQRSTUVWXYZ0123456789$^*+?()[]{}|\\./"]
  const secrets = [...new Set(list(1 + draw(4), () => text(draw, symbols, 8, 8)))]
  const items = list(1 + draw(20), () => draw(3) === 0 ? { secret: pick(draw, secrets) } : { word: pick(draw, words) })
  const printed = items.map(item => "secret" in item ? item.secret : item.word).join(" ")
  const known = shuffle(draw, [...secrets, ...(flip(draw) ? [""] : []), ...(flip(draw) ? ["ABSENT-" + draw(99)] : [])])
  const shown = redactCredentials(printed, known)
  assert.equal(shown, items.map(item => "secret" in item ? REDACTED_CREDENTIAL : item.word).join(" "))
  assert.equal(redactCredentials(shown, known), shown)
  assert.equal(redactCredentials(printed, []), printed)
})

// 10
property("connection caps close the oldest eligible connection, refuse a newcomer only when everyone is driving, and keep the lease exact", draw => {
  const perSandbox = 1 + draw(5)
  const perUser = 1 + draw(3)
  const coordinator = new SandboxSessionCoordinator(
    { write: () => {}, resize: () => {}, replay: () => ({ data: "", cols: 80, rows: 24 }) },
    undefined,
    { maxClientsPerSandbox: perSandbox, maxClientsPerUser: perUser },
  )
  const users = list(4, (i): User => ({ id: "gh:" + i, login: "user-" + i, avatarUrl: "", role: "maintainer" }))
  const sandbox: Sandbox = {
    id: "sb-caps", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
    ownerId: "gh:0", ownerLogin: "user-0", status: "ready", headCommit: null, commits: [], lease: emptyLease(), createdAt: 1, updatedAt: 1,
  }
  interface Client { readonly id: string; readonly user: User; readonly closed: Array<readonly [number | undefined, string | undefined]> }
  const everyone: Client[] = []
  const attached: Client[] = []
  const closures = new Map<string, string>()
  const viewers = new Set<string>()
  let driver: string | null = null
  const drop = (victim: Client) => {
    attached.splice(attached.indexOf(victim), 1)
    if (attached.some(client => client.user.id === victim.user.id)) return
    if (driver === victim.user.id) driver = null
    viewers.delete(victim.user.id)
  }

  for (let step = 0; step < 40; step++) {
    const op = attached.length === 0 ? 0 : draw(10)
    if (op < 6) {
      const user = pick(draw, users)
      const client: Client = { id: "client-" + step, user, closed: [] }
      everyone.push(client)
      for (;;) {
        const mine = attached.filter(other => other.user.id === user.id)
        const oldest = mine[0]
        if (mine.length < perUser || oldest === undefined) break
        closures.set(oldest.id, "Too many terminal connections for user")
        drop(oldest)
      }
      let refused = false
      while (attached.length >= perSandbox) {
        const victim = attached.find(other => other.user.id !== driver)
        if (victim === undefined) {
          refused = true
          break
        }
        closures.set(victim.id, "Sandbox viewer capacity reached")
        drop(victim)
      }
      if (refused) closures.set(client.id, "Sandbox viewer capacity reached")
      else {
        attached.push(client)
        if (driver === null) driver = user.id
        if (driver === user.id) viewers.delete(user.id)
        else viewers.add(user.id)
      }
      coordinator.attach(client.id, {
        socket: { send: () => {}, close: (code?: number, reason?: string) => { client.closed.push([code, reason]) } },
        user,
        principal: { type: "human", id: user.id, label: user.login },
      }, sandbox)
    } else {
      const client = pick(draw, attached)
      const who = client.user.id
      if (op < 8) {
        coordinator.detach(client.id)
        drop(client)
      } else if (op === 8) {
        coordinator.handleClientMessage(client.id, { type: "claim_driver" })
        if (driver !== who) {
          viewers.delete(who)
          if (driver !== null) viewers.add(driver)
          driver = who
        }
      } else {
        coordinator.handleClientMessage(client.id, { type: "release_driver" })
        if (driver === who) {
          driver = null
          viewers.add(who)
        }
      }
    }

    const at = "step " + step + " caps " + perSandbox + "/" + perUser
    assert.equal(coordinator.clientCount, attached.length, at)
    assert(attached.length <= perSandbox && users.every(user => attached.filter(client => client.user.id === user.id).length <= perUser), at)
    assert.equal(coordinator.lease.driver?.id ?? null, driver, at)
    assert.deepEqual(coordinator.lease.viewers.map(viewer => viewer.id).sort(), [...viewers].sort(), at)
    for (const client of everyone) {
      const reason = closures.get(client.id)
      assert.deepEqual(client.closed, reason === undefined ? [] : [[1008, reason]], at + " " + client.id)
    }
  }
})

// 11
property("the viewer reads the newest unexpired run, or the one it names, with a verdict from the receipt or the clock", async draw => {
  const storage = openLocalStorage(":memory:")
  try {
    storage.sql.exec(`CREATE TABLE sh_ci_runs (
      run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
      deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
    let now = 1_000_000
    const views = ciViews(storage.sql, () => now)
    const records = list(1 + draw(5), i => {
      const box = pick(draw, ["cloud-a", "cloud-b"])
      const requestId = draw(2) === 0 ? "Req-" + i + "-" + text(draw, [..."ABCDEFabcdef0123"], 4, 8) : null
      now += draw(1000)
      const started = now
      const deadline = started + draw(600_000)
      const receipt = draw(3) === 0 ? null : { exitCode: pick(draw, [0, 1, 2, 137]), ...(flip(draw) ? { durationMs: draw(100_000) } : {}) }
      const rows = flip(draw) ? [{ label: "//pkg:check-" + i, status: "ran" }] : null
      const record = {
        run: requestId === null ? "run-" + i : sha256(JSON.stringify([box, requestId.toLowerCase()])),
        box, requestId, started, deadline, expires: deadline + draw(600_000), receipt, rows,
      }
      storage.sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,?)", record.run, box, "funding", 1, deadline, record.expires, 1,
        receipt === null ? null : JSON.stringify(receipt))
      views.start(record.run)
      if (rows !== null) storage.sql.exec("UPDATE sh_ci_views SET rows=? WHERE run=?", JSON.stringify(rows), record.run)
      return record
    })
    const origin = now
    for (let query = 0; query < 6; query++) {
      now = origin + draw(1_300_000)
      const box = pick(draw, ["cloud-a", "cloud-b"])
      const named = draw(3) === 0 ? pick(draw, [...records.flatMap(record => record.requestId === null ? [] : [record.requestId]), "Req-missing"]) : null
      const key = named === null ? null : sha256(JSON.stringify([box, named.toLowerCase()]))
      const chosen = records.filter(record => record.box === box && record.expires > now && (key === null || record.run === key)).at(-1)
      const response = views.read(box, named === null ? null : recase(draw, named))
      if (chosen === undefined) {
        assert.equal(response.status, 404, "query " + query)
        continue
      }
      const exit = chosen.receipt?.exitCode
      const status = exit === 0 ? "passed" : exit === 1 ? "failed" : chosen.receipt !== null || now > chosen.deadline ? "interrupted" : "running"
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("cache-control"), "private, no-store")
      assert.deepEqual(await response.json(), {
        id: chosen.run,
        title: "Workspace checks",
        status,
        durationMs: chosen.receipt?.durationMs ?? Math.max(0, Math.min(now, chosen.deadline) - chosen.started),
        results: chosen.rows !== null && status !== "interrupted" ? chosen.rows : [],
      }, "query " + query)
    }
  } finally { storage.close() }
})

// 12
property("a page is called a proxy error exactly for a challenge header, a known title or marker, or a Cloudflare code on a failing status", draw => {
  const titles = ["502 bad gateway", "502 server error", "503 service unavailable", "504 gateway timeout", "attention required! | cloudflare", "just a moment..."]
  const markers = ["cf-error-details", "cf-error-code", "cloudflare ray id:"]
  const words = ["healthy", "content", "smithers", "status", "error", "gateway", "cloudflare", "1020", "521", "title", "<p>", "</p>"]
  const body = list(draw(30), () => pick(draw, words))
  const insert = (fragment: string) => { body.splice(draw(body.length + 1), 0, fragment) }

  const status = pick(draw, [200, 204, 302, 399, 400, 403, 404, 500, 502, 503])
  const mitigated = pick(draw, [null, null, "challenge", "CHALLENGE", "Challenge", "block", ""])
  const title = draw(4) === 0 ? pick(draw, titles) : null
  const marker = draw(4) === 0 ? pick(draw, markers) : null
  const code = draw(4) === 0 ? "Error " + pick(draw, ["10" + draw(10) + draw(10), "52" + draw(10)]) : null
  const nearMiss = draw(4) === 0 ? pick(draw, ["error 1020", "Error 1120", "Error 530", "Error 10200", "Error1020", "ERROR 521"]) : null
  if (title !== null) insert(recase(draw, "<title>" + title + "</title>"))
  if (marker !== null) insert(recase(draw, marker))
  if (code !== null) insert(code)
  if (nearMiss !== null) insert(nearMiss)

  const expected = mitigated?.toLowerCase() === "challenge" ? "Blocked by Cloudflare challenge (cf-mitigated: challenge)"
    : title !== null ? "Origin/proxy error page detected (" + title + ")"
    : marker !== null ? "Cloudflare error marker detected (" + marker + ")"
    : code !== null && status >= 400 ? "Cloudflare error page detected (" + code + ")"
    : null
  const headers = new Headers(mitigated === null ? {} : { "cf-mitigated": mitigated })
  assert.equal(detectProxyErrorPage(status, headers, body.join(" ")), expected, JSON.stringify({ status, mitigated, body: body.join(" ") }))
})

// 13
property("any OAuth nonce survives its cookie and is readable only under the scheme that set it", draw => {
  const nonce = text(draw, unicode, 0, 40)
  const secure = flip(draw)
  const maxAge = draw(100_000)
  const header = oauthStateCookieHeader(nonce, secure, maxAge)
  const [pair = "", ...attributes] = header.split("; ")
  assert.deepEqual(attributes, ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + maxAge, ...(secure ? ["Secure"] : [])])
  assert.match(pair, /^(__Host-)?sh_oauth_state=[A-Za-z0-9\-_.!~*'()%]*$/)
  assert.equal(pair.startsWith("__Host-"), secure)

  const jar = shuffle(draw, [pair, "theme=dark", "sh_oauth_state_old=stale", ...(flip(draw) ? ["flag"] : [])]).join("; ")
  const request = new Request("https://sh.test/auth/callback", { headers: { cookie: jar } })
  assert.equal(readOAuthStateCookie(request, secure), nonce)
  assert.equal(readOAuthStateCookie(request, !secure), null)
})

// 14
property("OAuth state returns its destination only to the nonce and secret that signed it, while it is unexpired", async draw => {
  const key = text(draw, ascii, 16, 48)
  const nonce = text(draw, unicode, 0, 24)
  const returnTo = "/" + text(draw, unicode, 0, 30)
  const state = await run(signOAuthState(nonce, returnTo, key, 60 + draw(600)))
  assert.deepEqual(await run(verifyOAuthState(state, nonce, key)), nonce === "" ? null : { returnTo })
  assert.equal(await run(verifyOAuthState(state, nonce + pick(draw, unicode), key)), null)
  assert.equal(await run(verifyOAuthState(state, nonce.slice(1), key)), null)
  assert.equal(await run(verifyOAuthState(state, nonce, key + "x")), null)

  const expired = await run(signOAuthState(nonce, returnTo, key, -(2 + draw(600))))
  assert.equal(await run(verifyOAuthState(expired, nonce, key)), null)

  const dot = state.indexOf(".")
  const at = draw(dot)
  const changed = state.slice(0, at) + pick(draw, base64url.filter(ch => ch !== state[at])) + state.slice(at + 1)
  assert.equal(await run(verifyOAuthState(changed, nonce, key)), null)
})

// 15
property("a minted storage token names the normalized actor and scope and verifies through its last millisecond only", draw => {
  const key = text(draw, ascii, 32, 64)
  const login = text(draw, unicode, 0, 20)
  const ttl = 1 + draw(10_000_000)
  const repos = pick(draw, [undefined, [], ["acme/app"], ["acme/app", "smithers-ai/repo.js"]])
  const hubSecret = deriveCitcHubSecret(key)
  assert.equal(hubSecret, sha256("smithers-citc-hub-v1:" + key))

  const before = Date.now()
  const token = mintCitcToken(key, login, repos, ttl)
  const minted = verifyAuthToken(hubSecret, token, before)
  assert(minted.ok, "minted token must verify")
  assert.equal(minted.payload.actor, expectedActor(login))
  assert.deepEqual(minted.payload.repos, repos === undefined || repos.length === 0 ? undefined : repos)
  assert(minted.payload.iatMs >= before && minted.payload.iatMs <= Date.now())
  assert.equal(minted.payload.expMs - minted.payload.iatMs, ttl)

  const offset = pick(draw, [0, ttl, ttl + 1, draw(2 * ttl + 1)])
  const later = verifyAuthToken(hubSecret, token, minted.payload.iatMs + offset)
  assert.equal(later.ok, offset <= ttl, "offset " + offset + " of " + ttl)
  if (!later.ok) assert.equal(later.reason, "expired")
  assert.equal(verifyAuthToken(deriveCitcHubSecret(key + "x"), token, before).ok, false)
  assert.equal(verifyAuthToken(key, token, before).ok, false)
})

// 16
let offlineRequests = 0
const offlineSource = Effect.runPromise(PublicSource.make().pipe(Effect.provideService(HttpClient.HttpClient, HttpClient.make(() => {
  offlineRequests += 1
  return Effect.die(new Error("A property test reached the network"))
}))))
property("a file entry or pin with any defect is refused before a request is made", async draw => {
  const source = await offlineSource
  const policy = PublicSource.defaultPolicy
  let pin: PublicSource.SourcePin = { owner: "acme", repo: "app", defaultBranch: "main", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }
  const segments = list(1 + draw(4), () => pick(draw, ["src", "lib", "a.ts", "README.md", "é", "x-1"]))
  let entry: PublicSource.SourceEntry = { path: segments.join("/"), sha: text(draw, [..."0123456789abcdef"], 40, 40), mode: pick(draw, ["100644", "100755", "120000"] as const), size: draw(policy.maxBlobBytes + 1) }
  const badSha = () => pick(draw, [entry.sha.toUpperCase().replace(/^\d*$/, "A".repeat(40)), entry.sha.slice(1), entry.sha + "0", "g" + entry.sha.slice(1), ""])
  const defects: ReadonlyArray<() => void> = [
    () => { entry = { ...entry, size: policy.maxBlobBytes + 1 + draw(1000) } },
    () => { entry = { ...entry, size: -1 - draw(1000) } },
    () => { entry = { ...entry, size: draw(1000) + 0.5 } },
    () => { entry = { ...entry, sha: badSha() } },
    () => {
      const broken = [...entry.path.split("/")]
      broken.splice(draw(broken.length + 1), 0, pick(draw, ["", ".", "..", "a\u0000b", "\ud83d"]))
      entry = { ...entry, path: broken.join("/") }
    },
    () => { entry = { ...entry, path: entry.path + "/" + "p".repeat(policy.maxPathBytes) } },
    () => { pin = { ...pin, owner: pick(draw, ["bad!", "-acme", "", "a".repeat(40)]) } },
    () => { pin = { ...pin, repo: pick(draw, ["..", ".", "", "a/b"]) } },
    () => { pin = { ...pin, commitSha: "A".repeat(40) } },
    () => { pin = { ...pin, treeSha: "b".repeat(39) } },
  ]
  for (const defect of shuffle(draw, defects).slice(0, 1 + draw(3))) defect()
  const before = offlineRequests
  const outcome = await Effect.runPromise(Effect.result(source.readBlob(pin, entry)))
  assert(Result.isFailure(outcome), "a defective entry must be refused")
  assert.deepEqual([outcome.failure.code, outcome.failure.retryable], ["blob_budget", false], JSON.stringify({ pin, entry }).slice(0, 300))
  assert.equal(offlineRequests, before)
})

// 17
property("the waitlist proxy relays any upstream answer unchanged, reports an outage as 503 and never forwards a sandbox", async draw => {
  const incoming = pick(draw, [crypto.randomUUID(), crypto.randomUUID().toUpperCase(), "", "not-a-uuid", "12345678-1234-1234-1234-1234567890ab"])
  const status = pick(draw, [200, 201, 202, 204, 304, 400, 401, 403, 404, 409, 429, 500, 502, 503])
  const answer = status === 204 || status === 304 ? null : JSON.stringify({ position: draw(1000) })
  const tag = "upstream-" + draw(1000)
  const mode = pick(draw, ["forward", "forward", "forward", "absent", "down", "sandbox"] as const)
  const sent = JSON.stringify({ repository: "acme/app-" + draw(100) })
  const seen: Array<{ readonly method: string; readonly id: string | null; readonly cookie: string | null; readonly body: string }> = []
  const upstream = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const forwarded = new Request(input, init)
      seen.push({ method: forwarded.method, id: forwarded.headers.get("x-smithers-request-id"), cookie: forwarded.headers.get("cookie"), body: await forwarded.text() })
      if (mode === "down") throw new Error("upstream is down")
      return new Response(answer, { status, headers: { "x-upstream": tag, "content-type": "application/json" } })
    },
  }
  const request = new Request("https://smithers.sh/api/waitlist/join", {
    method: "POST", body: sent,
    headers: { "content-type": "application/json", cookie: "session=abc", "x-smithers-request-id": incoming },
  })
  const response = await run(forwardWaitlistJoin(request, mode === "absent" ? undefined : upstream, mode === "sandbox" ? "sandbox" : "site"))

  const id = response.headers.get("x-smithers-request-id") ?? ""
  assert.match(id, uuid)
  if (uuid.test(incoming)) assert.equal(id, incoming)
  if (mode === "sandbox") {
    assert.deepEqual([response.status, await response.text(), response.headers.get("cache-control"), seen], [403, "", "no-store", []])
  } else if (mode === "forward") {
    assert.deepEqual([response.status, await response.text(), response.headers.get("x-upstream")], [status, answer ?? "", tag])
    assert.deepEqual(seen, [{ method: "POST", id, cookie: "session=abc", body: sent }])
  } else {
    assert.equal(response.status, 503)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), { error: "waitlist_unavailable", message: "Repository waitlist is unavailable.", requestId: id })
    assert.equal(seen.length, mode === "down" ? 1 : 0)
  }
})

// 18
const unusedTerminal: SandboxTerminalBridge = {
  exec: () => Effect.fail(new Error("unused")),
  screen: () => Effect.fail(new Error("unused")),
  send: () => Effect.fail(new Error("unused")),
}
property("the public admission answer discloses approval to anyone and the option to add only to a provisioner's own browser session", async draw => {
  const key = text(draw, ascii, 32, 48)
  const listed = pairs.filter(() => flip(draw))
  const admission = repositoryAdmission(listed.map(pair => pair.slug).join(","), new Set(["will"]))
  const deps = {
    hub: new HubCore({ store: makeMemoryHubStore(), admission }),
    auth: config(key),
    terminal: unusedTerminal,
    ws: { upgrade: () => Effect.succeed(new Response(null, { status: 426 })) },
  }
  const provisioner: User = { id: "gh:1", login: recase(draw, "will"), avatarUrl: "", role: "user" }
  const visitor: User = { id: "gh:2", login: "ada", avatarUrl: "", role: "maintainer" }
  const session = await run(signUserToken(provisioner, key))
  const credentials = [
    ["none", {}],
    ["provisioner session", { cookie: "smithers_sh_session=" + session }],
    ["visitor session", { cookie: "smithers_sh_session=" + await run(signUserToken(visitor, key)) }],
    ["delegated cookie", { cookie: "smithers_sh_session=" + await run(signUserToken(provisioner, key, 3600, "delegated")) }],
    ["bearer only", { authorization: "Bearer " + session }],
    ["garbage cookie", { cookie: "smithers_sh_session=garbage" }],
  ] as const

  for (let query = 0; query < 6; query++) {
    const [label, headers] = pick(draw, credentials)
    const pair = pick(draw, pairs)
    const shape = draw(5)
    const [owner, name, valid] = shape === 0 ? ["bad org", pair.name, false] as const
      : shape === 1 ? [pair.owner, "x".repeat(101), false] as const
      : shape === 2 ? ["-" + pair.owner, pair.name, false] as const
      : [recase(draw, pair.owner), recase(draw, pair.name) + (flip(draw) ? ".git" : ""), true] as const
    const path = shape === 3 ? "/api/repos/%zz/" + pair.name + "/admission"
      : "/api/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name) + "/admission"
    const response = await run(handleRequest(new Request("https://sh.test" + path, { headers }), deps))
    const approved = shape !== 3 && valid && listed.includes(pair)
    const canAdd = shape !== 3 && valid && !approved && label === "provisioner session"
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), canAdd ? { approved, canAdd: true } : { approved }, label + " " + path)
  }
})

// 19
property("a whole-file progress upload advances only for a longer valid journal outside the half-second cooldown", async draw => {
  const storage = openLocalStorage(":memory:")
  try {
    storage.sql.exec(`CREATE TABLE sh_ci_runs (
      run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
      deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
    let now = 50_000
    const views = ciViews(storage.sql, () => now)
    storage.sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,NULL)", "run-1", "cloud-1", "funding", 1, 10_000_000, 20_000_000, 1)
    views.start("run-1")
    const lines = list(8, i => JSON.stringify({ label: "//pkg:check-" + i, status: i % 3 === 0 ? "hit" : "ran", durationMs: i * 10 }) + "\n")
    let committedLines = 0
    let committedBytes = 0
    let updated = 0
    for (let step = 0; step < 25; step++) {
      now += pick(draw, [0, 100, 499, 500, 800])
      const count = draw(lines.length + 1)
      const kind = count === 0 ? "valid" : pick(draw, ["valid", "valid", "valid", "valid", "lying", "corrupt"] as const)
      const body = kind === "corrupt" ? lines.slice(0, count - 1).join("") + "{not json}\n" : lines.slice(0, count).join("")
      const declared = Buffer.byteLength(body) + (kind === "lying" ? 1 : 0)
      const expected = declared <= 0 ? 400 : declared <= committedBytes ? 204 : now - updated < 500 ? 429 : kind === "valid" ? 204 : 400
      if (expected === 204 && declared > committedBytes) {
        committedLines = count
        committedBytes = declared
        updated = now
      }
      const response = await views.upload("cloud-1", "run-1", new Request("https://hub/ci-progress", {
        method: "POST", headers: { "content-length": String(declared) }, body,
      }))
      assert.equal(response.status, expected, "step " + step + " " + kind + " " + declared + " bytes over " + committedBytes)
      const view = await views.read("cloud-1", null).json() as { readonly results: ReadonlyArray<{ readonly label: string }> }
      assert.deepEqual(view.results.map(row => row.label), list(committedLines, i => "//pkg:check-" + i), "step " + step)
    }
    // Another workspace can neither write to nor read this run.
    const foreign = await views.upload("cloud-2", "run-1", new Request("https://hub/ci-progress", {
      method: "POST", headers: { "content-length": String(Buffer.byteLength(lines.join(""))) }, body: lines.join(""),
    }))
    assert.deepEqual([foreign.status, views.read("cloud-2", null).status], [404, 404])
  } finally { storage.close() }
})

// 20
property("a person is recognised exactly for a same-origin cookie session, and an interactive session never by a delegated token", async draw => {
  const key = text(draw, ascii, 16, 48)
  const user = person(draw)
  const session = await run(signUserToken(user, key))
  const delegated = await run(signUserToken(user, key, 3600, "delegated"))
  for (let request = 0; request < 8; request++) {
    const origin = pick(draw, [undefined, "https://sh.test", "https://evil.test", "null", "http://sh.test"])
    const site = pick(draw, [undefined, "same-origin", "same-site", "none", "cross-site"])
    const authorization = pick(draw, [undefined, undefined, "Bearer " + session, "bearer " + delegated, "Basic " + session])
    const cookie = pick(draw, [undefined, session, session, delegated, "garbage"])
    const tokenInQuery = draw(4) === 0
    const headers: Record<string, string> = {}
    if (origin !== undefined) headers["origin"] = origin
    if (site !== undefined) headers["sec-fetch-site"] = site
    if (authorization !== undefined) headers["authorization"] = authorization
    if (cookie !== undefined) headers["cookie"] = "theme=dark; smithers_sh_session=" + cookie
    const make = () => new Request("https://sh.test/api/changesets/cs-1/merge" + (tokenInQuery ? "?token=" + session : ""), { method: "POST", headers })
    const at = JSON.stringify({ origin, site, authorization: authorization?.slice(0, 12), cookie: cookie?.slice(0, 8), tokenInQuery })

    const isPerson = authorization === undefined && !tokenInQuery && origin === "https://sh.test" && site !== "cross-site" && cookie === session
    assert.deepEqual(await run(authenticatePersonMergeRequest(make(), config(key))), isPerson ? user : null, "person " + at)

    const sameOrigin = site !== "cross-site" && (origin === undefined || origin === "https://sh.test")
    const bearer = authorization !== undefined && authorization.toLowerCase().startsWith("bearer ")
    const interactive = sameOrigin && (bearer ? authorization === "Bearer " + session : cookie === session)
    assert.deepEqual(await run(authenticateSessionRequest(make(), config(key))), interactive ? user : null, "session " + at)
  }
})
