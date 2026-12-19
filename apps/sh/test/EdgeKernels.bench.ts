import assert from "node:assert/strict"
import { createHash, createHmac } from "node:crypto"
import { Effect, Result } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import { it } from "vitest"
import { sandboxIsRunnable, type Sandbox, type User } from "../src/protocol/Schemas.ts"
import { openLocalStorage } from "../src/server/LocalStorage.ts"
import { duration } from "../src/ui/CiLayout.ts"
import { quote } from "../src/ui/CloudPricing.ts"
import {
  type AuthConfig,
  authenticateRequest,
  oauthStateCookieHeader,
  readOAuthStateCookie,
  signOAuthState,
  signUserToken,
  verifyOAuthState,
  verifyUserToken,
} from "../worker/Auth.ts"
import { normalizeCitcActor } from "../worker/CitcBridge.ts"
import type { SandboxTerminalBridge } from "../worker/CodeModeMcp.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore, utcDayStartMs } from "../worker/HubCore.ts"
import { canDriveSandbox, requireDriveSandbox } from "../worker/Policy.ts"
import * as PublicSource from "../worker/PublicSource.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { handleRequest } from "../worker/Router.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import { validComputeAbsentReceipt, validStopOutcome, validStopReceipt } from "../worker/SandboxStop.ts"
import { bytesToHex, hexToBytes } from "../worker/citc/Manifest.ts"
import { ciViews } from "../worker/cloud/CiView.ts"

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
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const secret = "edge-bench-session-secret-0123456789abcdef"
const auth: AuthConfig = { sessionSecret: secret, maintainerLogins: new Set(), allowDevLogin: false }
const member = (i: number, role: User["role"] = "user"): User => ({ id: "gh:" + i, login: "dev-" + i, avatarUrl: "", role })

// --- 1. Duration labels ---
const elapsed = list(100_000, i => (i * 7919) % 7_200_000 + (i % 4) * 0.25)

// 1
workload("labels • format 100,000 durations from milliseconds to two hours", () => elapsed.map(duration), labels => {
  assert.equal(labels.length, elapsed.length)
  for (let i = 0; i < elapsed.length; i += 97) {
    const ms = elapsed[i]!
    if (ms < 1000) assert.equal(labels[i], Math.round(ms) + "ms")
    else if (ms < 60_000) assert.match(labels[i]!, /^\d+\.\ds$/)
    else assert.equal(labels[i], Math.trunc(ms / 60_000) + "m " + Math.trunc(ms % 60_000 / 1000) + "s")
  }
  assert.deepEqual([labels[0], labels[1], labels.at(-1)], ["0ms", "7.9s", "118m 12s"])
})

// --- 2. UTC day boundaries ---
const day = 86_400_000
const instants = list(200_000, i => -500_000_000_000 + (i * 104_729_011) % 1_000_000_000_000)
const expectedDayIndexSum = instants.reduce((sum, ms) => sum + (ms - ((ms % day) + day) % day) / day, 0)

// 2
workload("accrual • find the UTC day start of 200,000 instants on both sides of 1970", () => {
  let sum = 0
  for (const ms of instants) sum += utcDayStartMs(ms) / day
  return sum
}, sum => {
  assert.equal(sum, expectedDayIndexSum)
  assert.equal(utcDayStartMs(-1), -day)
})

// --- 3. Storage actor names ---
const logins = list(20_000, i => ["Will Cory ", "dev:bot@x.y/", "  spaced\t", "ünï", "a/b\\c", ""][i % 6]! + (i % 6 === 5 ? "" : String(i)))
const actorAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._@:-"
const expectedActors = logins.map(login => {
  const trimmed = login.trim()
  let actor = ""
  for (let i = 0; i < trimmed.length && i < 128; i++) actor += actorAlphabet.includes(trimmed[i]!) ? trimmed[i] : "-"
  return actor === "" ? "smithers" : actor
})

// 3
workload("identity • normalize 20,000 logins into storage actors", () => logins.map(normalizeCitcActor), actors => {
  assert.deepEqual(actors, expectedActors)
  assert.deepEqual([actors[0], actors[1], actors[5]], ["Will-Cory-0", "dev:bot@x.y-1", "smithers"])
})

// --- 4. Digest encoding ---
const digests = list(5_000, i => sha256("blob-" + i))

// 4
workload("digests • decode and re-encode 5,000 SHA-256 digests", () => digests.map(hex => bytesToHex(hexToBytes(hex))), encoded => {
  assert.deepEqual(encoded, digests)
  assert.deepEqual(Array.from(hexToBytes(digests[4_999]!)), Array.from(Buffer.from(digests[4_999]!, "hex")))
})

// --- 5 & 6. Session tokens ---
const people = list(200, i => member(i, i % 5 === 0 ? "maintainer" : "user"))
const presented: string[] = []

// 5
asyncWorkload("session • sign 200 browser session tokens", async () => {
  const tokens: string[] = []
  for (const user of people) tokens.push(await Effect.runPromise(signUserToken(user, secret)))
  return tokens
}, async tokens => {
  assert.equal(tokens.length, 200)
  for (const index of [0, 199]) {
    const [body = "", signature = ""] = tokens[index]!.split(".")
    assert.equal(signature, createHmac("sha256", secret).update(body).digest("base64url"))
    assert.deepEqual(await Effect.runPromise(verifyUserToken(tokens[index]!, secret, "session")), people[index])
  }
})

// 6
asyncWorkload("session • verify 200 valid, expired and foreign session tokens", async () => {
  if (presented.length === 0) {
    for (const [index, user] of people.entries()) {
      presented.push(await Effect.runPromise(index < 140 ? signUserToken(user, secret) : index < 170 ? signUserToken(user, secret, -60) : signUserToken(user, secret + "-other")))
    }
  }
  let accepted = 0
  let maintainers = 0
  for (const token of presented) {
    const user = await Effect.runPromise(verifyUserToken(token, secret, "session"))
    if (user === null) continue
    accepted += 1
    if (user.role === "maintainer") maintainers += 1
  }
  return { accepted, maintainers, refused: presented.length - accepted }
}, outcome => assert.deepEqual(outcome, { accepted: 140, maintainers: 28, refused: 60 }))

// --- 7. OAuth state ---
// 7
asyncWorkload("oauth • sign and verify 200 state parameters against the right and the wrong nonce", async () => {
  let returned = 0
  let refused = 0
  for (let i = 0; i < 200; i++) {
    const state = await Effect.runPromise(signOAuthState("nonce-" + i, "/acme/app-" + i, secret))
    if ((await Effect.runPromise(verifyOAuthState(state, "nonce-" + i, secret)))?.returnTo === "/acme/app-" + i) returned += 1
    if (await Effect.runPromise(verifyOAuthState(state, "nonce-" + (i + 1), secret)) === null) refused += 1
  }
  return { returned, refused }
}, outcome => assert.deepEqual(outcome, { returned: 200, refused: 200 }))

// --- 8 & 9. Cookies ---
const jars: Request[] = []

// 8
asyncWorkload("cookies • authenticate 300 requests carrying 20-cookie jars", async () => {
  if (jars.length === 0) {
    const session = await Effect.runPromise(signUserToken(member(1), secret))
    for (let i = 0; i < 300; i++) {
      const cookies = list(20, j => "pref" + j + "=value-" + i + "-" + j)
      cookies[i % 20] = "smithers_sh_session=" + session
      // Every third jar leads with a stale cookie of the same name, which wins.
      if (i % 3 === 0) cookies.unshift("smithers_sh_session=stale")
      jars.push(new Request("https://sh.test/api/session", { headers: { cookie: cookies.join("; ") } }))
    }
  }
  let signedIn = 0
  for (const request of jars) if (await Effect.runPromise(authenticateRequest(request, auth)) !== null) signedIn += 1
  return signedIn
}, signedIn => assert.equal(signedIn, 200))

const nonces = list(5_000, i => "nonce " + i + "; é=" + sha256(String(i)).slice(0, 24))

// 9
workload("cookies • carry 5,000 OAuth nonces through Set-Cookie and Cookie headers", () => {
  let intact = 0
  let leaked = 0
  for (const [i, nonce] of nonces.entries()) {
    const secure = i % 2 === 0
    const pair = oauthStateCookieHeader(nonce, secure).split("; ")[0] ?? ""
    const request = new Request("https://sh.test/auth/callback", { headers: { cookie: "theme=dark; " + pair } })
    if (readOAuthStateCookie(request, secure) === nonce) intact += 1
    if (readOAuthStateCookie(request, !secure) !== null) leaked += 1
  }
  return { intact, leaked }
}, outcome => assert.deepEqual(outcome, { intact: 5_000, leaked: 0 }))

// --- 10 & 11. Local storage ---
const objectStore = openLocalStorage(":memory:")
const payloads = list(1_000, i => Uint8Array.from(list(256, j => (i * 31 + j) % 256)))

// 10
asyncWorkload("local storage • write and read back 1,000 content objects of 256 bytes", async () => {
  for (const [i, payload] of payloads.entries()) await objectStore.objects.put("bench/" + i, payload)
  let bytes = 0
  let checksum = 0
  for (let i = 0; i < payloads.length; i++) {
    const object = await objectStore.objects.get("bench/" + i)
    if (object === null) continue
    const size = object.size
    // An object stored without a size adds nothing, so the byte total below fails.
    if (size === undefined) continue
    const data = new Uint8Array(await object.arrayBuffer())
    bytes += size
    checksum = (checksum + data[0]! * 3 + data[255]!) % 1_000_003
  }
  return { bytes, checksum, missing: await objectStore.objects.get("bench/1000") }
}, outcome => assert.deepEqual(outcome, {
  bytes: 256_000,
  checksum: payloads.reduce((sum, payload) => (sum + payload[0]! * 3 + payload[255]!) % 1_000_003, 0),
  missing: null,
}))

const ledger = openLocalStorage(":memory:")
ledger.sql.exec("CREATE TABLE ledger (k INTEGER PRIMARY KEY, v INTEGER NOT NULL)")
const expectedLedger = new Map<number, number>()
for (let tx = 0; tx < 200; tx++) {
  if (tx % 10 === 9) continue
  for (let write = 0; write < 10; write++) expectedLedger.set((tx * 10 + write) % 500, tx)
}

// 11
workload("local storage • commit 180 and roll back 20 ten-row transactions", () => {
  ledger.sql.exec("DELETE FROM ledger")
  let rolledBack = 0
  for (let tx = 0; tx < 200; tx++) {
    try {
      ledger.transactionSync(() => {
        for (let write = 0; write < 10; write++) {
          ledger.sql.exec("INSERT INTO ledger VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", (tx * 10 + write) % 500, tx)
        }
        if (tx % 10 === 9) throw new Error("rollback")
      })
    } catch {
      rolledBack += 1
    }
  }
  return { rolledBack, rows: ledger.sql.exec("SELECT k, v FROM ledger ORDER BY k").toArray() }
}, ({ rolledBack, rows }) => {
  assert.equal(rolledBack, 20)
  assert.deepEqual(rows.map(row => [row["k"], row["v"]]), [...expectedLedger].sort(([a], [b]) => a - b))
})

// --- 12. Repository admission ---
const approvalList = list(2_200, i => i % 11 === 10 ? "not a slug " + i : " Org-" + (i % 50) + "/Repo-" + i + (i % 2 === 0 ? ".git" : "") + " ").join(",")
const approvedSlugs = new Set(list(2_200, i => i).filter(i => i % 11 !== 10).map(i => "org-" + (i % 50) + "/repo-" + i))
const expectedApprovals = list(10_000, q => approvedSlugs.has("org-" + (q % 60) + "/repo-" + (q % 3_000))).filter(Boolean).length

// 12
workload("admission • parse a 2,200-entry approval list and answer 10,000 lookups", () => {
  const admission = repositoryAdmission(approvalList, new Set(["will"]))
  let approved = 0
  for (let q = 0; q < 10_000; q++) {
    if (admission.isApproved("ORG-" + (q % 60), "repo-" + (q % 3_000) + (q % 2 === 0 ? ".git" : ""))) approved += 1
  }
  return approved
}, approved => {
  assert(expectedApprovals > 0)
  assert.equal(approved, expectedApprovals)
})

// --- 13. Terminal connection cap ---
const scratch: Sandbox = {
  id: "sb-bench", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
  ownerId: "gh:0", ownerLogin: "dev-0", status: "ready", headCommit: null, commits: [], lease: emptyLease(), createdAt: 1, updatedAt: 1,
}
const audience = list(40, i => member(i, "maintainer"))

// 13
workload("terminal • admit 1,000 connections from 40 people through the 64-connection sandbox cap", () => {
  const coordinator = new SandboxSessionCoordinator({ write: () => {}, resize: () => {}, replay: () => ({ data: "", cols: 120, rows: 36 }) })
  const closures: Array<number | undefined> = []
  let frames = 0
  for (let i = 0; i < 1_000; i++) {
    const user = audience[i % 40]!
    coordinator.attach("client-" + i, {
      socket: { send: () => { frames += 1 }, close: code => { closures.push(code) } },
      user,
      principal: { type: "human", id: user.id, label: user.login },
    }, scratch, i)
  }
  return { connected: coordinator.clientCount, closures, frames, driver: coordinator.lease.driver?.id, viewers: coordinator.lease.viewers.length }
}, ({ connected, closures, frames, driver, viewers }) => {
  assert.equal(connected, 64)
  assert.equal(closures.length, 936)
  assert(closures.every(code => code === 1008))
  assert.equal(driver, "gh:0")
  assert.equal(viewers, 39)
  assert(frames >= 2_000)
})

// --- 14. CI run projection ---
const projection = openLocalStorage(":memory:")
projection.sql.exec(`CREATE TABLE sh_ci_runs (
  run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
  deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
let projectionNow = 0
const projected = ciViews(projection.sql, () => projectionNow)
const runFixtures = list(200, i => {
  const box = "cloud-" + (i % 10)
  const receipt = i % 4 === 0 ? { exitCode: 0, durationMs: i } : i % 4 === 1 ? { exitCode: 1 } : i % 4 === 2 ? { exitCode: 7 } : null
  const record = { box, request: "req-" + i, run: sha256(JSON.stringify([box, "req-" + i])), deadline: 5_000 + (i % 7) * 1_000, receipt }
  projectionNow = 1_000 + i
  projection.sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,?)", record.run, box, "funding", 1, record.deadline, 100_000, 1,
    receipt === null ? null : JSON.stringify(receipt))
  projected.start(record.run)
  projection.sql.exec("UPDATE sh_ci_views SET rows=? WHERE run=?", JSON.stringify([{ label: "//bench:check-" + i, status: "ran" }]), record.run)
  return record
})
projectionNow = 8_000
const expectedVerdicts = { passed: 0, failed: 0, interrupted: 0, running: 0, rows: 0 }
for (let q = 0; q < 500; q++) {
  const fixture = runFixtures[q % 200]!
  const verdict = fixture.receipt?.exitCode === 0 ? "passed" : fixture.receipt?.exitCode === 1 ? "failed"
    : fixture.receipt !== null || projectionNow > fixture.deadline ? "interrupted" : "running"
  expectedVerdicts[verdict] += 1
  if (verdict !== "interrupted") expectedVerdicts.rows += 1
}

// 14
asyncWorkload("ci view • read 500 named runs with verdicts from receipts and deadlines", async () => {
  const verdicts = { passed: 0, failed: 0, interrupted: 0, running: 0, rows: 0 }
  for (let q = 0; q < 500; q++) {
    const fixture = runFixtures[q % 200]!
    const view = await projected.read(fixture.box, fixture.request.toUpperCase()).json() as {
      readonly status: "passed" | "failed" | "interrupted" | "running"
      readonly results: ReadonlyArray<unknown>
    }
    verdicts[view.status] += 1
    verdicts.rows += view.results.length
  }
  return verdicts
}, verdicts => {
  assert.deepEqual(verdicts, expectedVerdicts)
  assert(expectedVerdicts.running > 0 && expectedVerdicts.interrupted > 0)
})

// --- 15. Public source argument checks ---
let sourceRequests = 0
const offlineSource = Effect.runPromise(PublicSource.make().pipe(Effect.provideService(HttpClient.HttpClient, HttpClient.make(() => {
  sourceRequests += 1
  return Effect.die(new Error("A benchmark reached the network"))
}))))
const pin: PublicSource.SourcePin = { owner: "acme", repo: "app", defaultBranch: "main", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }
const badEntries: ReadonlyArray<PublicSource.SourceEntry> = list(2_000, i => {
  const entry: PublicSource.SourceEntry = { path: "src/file-" + i + ".ts", sha: sha256(String(i)).slice(0, 40), mode: "100644", size: i }
  return i % 4 === 0 ? { ...entry, size: PublicSource.defaultPolicy.maxBlobBytes + 1 + i }
    : i % 4 === 1 ? { ...entry, path: "src/../file-" + i }
    : i % 4 === 2 ? { ...entry, sha: entry.sha.slice(1) }
    : { ...entry, path: "p".repeat(PublicSource.defaultPolicy.maxPathBytes + 1) }
})

// 15
asyncWorkload("source import • refuse 2,000 malformed file entries and 500 malformed pins without a request", async () => {
  const source = await offlineSource
  const refusals: Record<string, number> = {}
  const attempt = async <A>(effect: Effect.Effect<A, PublicSource.PublicSourceError>) => {
    const outcome = await Effect.runPromise(Effect.result(effect))
    const code = Result.isFailure(outcome) ? outcome.failure.code : "accepted"
    refusals[code] = (refusals[code] ?? 0) + 1
  }
  for (const entry of badEntries) await attempt(source.readBlob(pin, entry))
  for (let i = 0; i < 500; i++) await attempt(source.enumerate({ ...pin, treeSha: "tree-" + i }))
  return refusals
}, refusals => {
  assert.deepEqual(refusals, { blob_budget: 2_000, invalid_identity: 500 })
  assert.equal(sourceRequests, 0)
})

// --- 16 & 17. Router ---
const unusedTerminal: SandboxTerminalBridge = {
  exec: () => Effect.fail(new Error("unused")),
  screen: () => Effect.fail(new Error("unused")),
  send: () => Effect.fail(new Error("unused")),
}
const routerAdmission = repositoryAdmission(list(100, i => "acme/repo-" + i * 2).join(","), new Set(["will"]))
const deps = {
  hub: new HubCore({ store: makeMemoryHubStore(), admission: routerAdmission }),
  auth,
  terminal: unusedTerminal,
  ws: { upgrade: () => Effect.succeed(new Response(null, { status: 426 })) },
}
const admissionRequests = list(500, i => new Request("https://sh.test/api/repos/" + (i % 5 === 4 ? "bad%20org" : "ACME") + "/Repo-" + (i % 250) + ".git/admission"))
const expectedAdmitted = list(500, i => i % 5 !== 4 && (i % 250) % 2 === 0 && (i % 250) < 200).filter(Boolean).length

// 16
asyncWorkload("router • answer 500 public repository admission lookups", async () => {
  let approved = 0
  let disclosed = 0
  for (const request of admissionRequests) {
    const answer = await (await Effect.runPromise(handleRequest(request, deps))).json() as { readonly approved: boolean; readonly canAdd?: boolean }
    if (answer.approved) approved += 1
    if (answer.canAdd !== undefined) disclosed += 1
  }
  return { approved, disclosed }
}, outcome => assert.deepEqual(outcome, { approved: expectedAdmitted, disclosed: 0 }))

const routed: Request[] = []

// 17
asyncWorkload("router • serve 600 health, unauthorized, unknown and listing requests", async () => {
  if (routed.length === 0) {
    const bearer = { authorization: "Bearer " + await Effect.runPromise(signUserToken(member(7), secret)) }
    for (let i = 0; i < 600; i++) {
      routed.push(i % 4 === 0 ? new Request("https://sh.test/api/health")
        : i % 4 === 1 ? new Request("https://sh.test/api/sandboxes")
        : i % 4 === 2 ? new Request("https://sh.test/api/unknown-" + i, { headers: bearer })
        : new Request("https://sh.test/api/sandboxes?kind=empty", { headers: bearer }))
    }
  }
  const statuses: Record<number, number> = {}
  let listed = 0
  for (const [i, request] of routed.entries()) {
    const response = await Effect.runPromise(handleRequest(request, deps))
    statuses[response.status] = (statuses[response.status] ?? 0) + 1
    if (i % 4 === 3) listed += (await response.json() as { readonly sandboxes: ReadonlyArray<unknown> }).sandboxes.length
  }
  return { statuses, listed }
}, outcome => assert.deepEqual(outcome, { statuses: { 200: 300, 401: 150, 404: 150 }, listed: 0 }))

// --- 18. Drive and run permission ---
const statuses: ReadonlyArray<Sandbox["status"]> = ["starting", "ready", "sleeping", "stopping", "stopped", "recovery-required"]
const actors = [member(0), member(1), member(2, "maintainer")]
const boxes = list(12, i => ({ ...scratch, id: "sb-" + i, isMain: i >= 6, status: statuses[i % 6]! }))

// 18
workload("policy • decide drive and run permission for 60,000 person and sandbox pairs", () => {
  let drivable = 0
  let runnable = 0
  let refusedMain = 0
  for (let i = 0; i < 60_000; i++) {
    const user = actors[i % 3]!
    const sandbox = boxes[i % 12]!
    if (canDriveSandbox(user, sandbox)) drivable += 1
    if (sandboxIsRunnable(sandbox)) runnable += 1
    if (i < 3_000) {
      const verdict = Effect.runSync(Effect.result(requireDriveSandbox(user, sandbox)))
      if (Result.isFailure(verdict) && verdict.failure.code === "main_maintainer_only") refusedMain += 1
    }
  }
  return { drivable, runnable, refusedMain }
}, outcome => {
  // The owner (gh:0) and the maintainer drive a fork; only the maintainer drives main.
  let drivable = 0
  let refusedMain = 0
  for (let i = 0; i < 60_000; i++) {
    const main = i % 12 >= 6
    const allowed = i % 3 === 2 || (!main && i % 3 === 0)
    if (allowed) drivable += 1
    if (i < 3_000 && main && !allowed) refusedMain += 1
  }
  assert.deepEqual(outcome, { drivable, runnable: 30_000, refusedMain })
  assert(drivable > 0 && refusedMain > 0)
})

// --- 19. Pricing ---
const dollars = (price: string) => Math.round(Number(price.replace("$", "")) * 1_000_000)

// 19
workload("pricing • quote 10,000 sessions against the 15 and 60 minute caps", () =>
  list(10_000, i => quote(i % 2 === 0 ? 15 : 60, i % 90)),
quotes => {
  assert.equal(quotes.length, 10_000)
  for (const [i, { held, used, returned }] of quotes.entries()) {
    const limit = i % 2 === 0 ? 15 : 60
    assert.equal(dollars(held), dollars(used) + dollars(returned), "quote " + i)
    assert.equal(held, quotes[i % 2]!.held)
    if (i % 90 >= limit) assert.equal(returned, "$0.00")
    else assert(dollars(returned) >= 0 && dollars(used) <= dollars(held), "quote " + i)
  }
})

// --- 20. Stop receipts ---
const stopCandidates: ReadonlyArray<Record<string, unknown>> = list(50_000, i => {
  const stopped = { sandboxId: "sb-1", operationId: "op-1", checkpointKind: "pristine", checkpointId: "checkpoint-" + i, computeStopped: true }
  const absent = { sandboxId: "sb-1", operationId: "op-1", outcome: "compute-absent", computeStopped: true, absenceVerified: true, checkpointAvailable: false }
  switch (i % 8) {
    case 0: return stopped
    case 1: return { ...stopped, checkpointKind: "snapshot", checkpointImage: "image-" + i, checkpointSize: i }
    case 2: return { ...stopped, checkpointKind: "snapshot" }
    case 3: return absent
    case 4: return { ...absent, checkpointKind: "sfs" }
    case 5: return { ...stopped, sandboxId: "sb-2" }
    case 6: return { ...stopped, checkpointId: "" }
    default: return { ...stopped, checkpointId: "x".repeat(513) }
  }
})

// 20
workload("stop • classify 50,000 stop and compute-absent receipts", () => {
  let stopped = 0
  let absent = 0
  let outcomes = 0
  for (const candidate of stopCandidates) {
    if (validStopReceipt(candidate, "sb-1", "op-1")) stopped += 1
    if (validComputeAbsentReceipt(candidate, "sb-1", "op-1")) absent += 1
    if (validStopOutcome(candidate, "sb-1", "op-1")) outcomes += 1
  }
  return { stopped, absent, outcomes }
}, outcome => assert.deepEqual(outcome, { stopped: 12_500, absent: 6_250, outcomes: 18_750 }))
