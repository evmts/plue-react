import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { it } from "vitest"
import type { DriverPrincipal, Sandbox, User } from "../src/protocol/Schemas.ts"
import { TerminalInput, TerminalKey } from "../src/protocol/TerminalInput.ts"
import { computeGitCommitOid, computeGitTreeOid } from "../worker/citc/GitFormat.ts"
import {
  applyManifestDelta, canonicalizeTreeEntries, decodeSfs1Manifest, encodeSfs1Manifest, type ManifestDeltaEntry, type TreeEntry,
} from "../worker/citc/Manifest.ts"
import { threeWayMergeTrees } from "../worker/citc/Merge.ts"
import { claimDriver, emptyLease, joinLease, releaseDriver } from "../worker/DriverLease.ts"
import { classifyRouterRateRoute, createEdgeRateLimiter, normalizeClientIpPrefix } from "../worker/RateLimit.ts"
import { REDACTED_CREDENTIAL, redactCredentials, TerminalRedactor } from "../worker/Redaction.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"

// Build fixtures and expected outputs outside the measured loop. Check the output before
// timing and the last timed output after it. No timing threshold on shared hosts.
function workload<T>(name: string, run: () => T, verify: (result: T) => void | Promise<void>) {
  it(name, async ({ bench }) => {
    let result = run()
    await verify(result)
    const { latency } = await bench(name, () => { result = run() }).run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    await verify(result)
  })
}

// For work that finishes asynchronously: each timed sample runs until the work has settled.
function asyncWorkload<T>(name: string, run: () => Promise<T>, verify: (result: T) => void | Promise<void>) {
  it(name, async ({ bench }) => {
    let result = await run()
    await verify(result)
    const { latency } = await bench(name, async () => { result = await run() }).run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    await verify(result)
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const pad = (n: number, width: number) => String(n).padStart(width, "0")
const count = (text: string, needle: string) => text.split(needle).length - 1

// --- Line editor ---

const script = list(1000, i => "printf '%s\\n' line-" + i + " # " + "x".repeat(40) + "\r\n").join("")
workload("editor • paste a 1000-line script", () => {
  let echoed = 0
  const term = new TerminalInput({ prompt: "$ ", output: data => { echoed += data.length } })
  return { commands: term.write(script), echoed }
}, ({ commands, echoed }) => {
  assert.equal(commands.length, 1000)
  assert.equal(commands[999], "printf '%s\\n' line-999 # " + "x".repeat(40))
  assert.equal(echoed, script.length)
})

const typed = list(1000, i => String.fromCharCode(97 + i % 26))
workload("editor • type 1000 characters in front of existing text", () => {
  let repaints = 0
  const term = new TerminalInput({ prompt: "$ ", output: data => { if (data.startsWith("\r\x1b[2K")) repaints += 1 } })
  term.write("tail" + TerminalKey.home)
  for (const key of typed) term.write(key)
  return { command: term.write("\r")[0], repaints }
}, ({ command, repaints }) => {
  assert.equal(command, typed.join("") + "tail")
  assert.equal(repaints, 1001)
})

const session = list(100, i => "command-" + i + "\r").join("")
const sweep = (TerminalKey.up.repeat(100) + TerminalKey.down.repeat(100)).repeat(50) + TerminalKey.up.repeat(37) + "\r"
workload("editor • sweep a full history 50 times and run a recalled command", () => {
  const term = new TerminalInput({ prompt: "", output: () => {} })
  term.write(session)
  return term.write(sweep)
}, commands => assert.deepEqual(commands, ["command-63"]))

const body = list(500, i => String.fromCharCode(65 + i % 26)).join("")
const travel = (TerminalKey.left.repeat(400) + TerminalKey.right.repeat(150) + TerminalKey.home + TerminalKey.right.repeat(10) +
  TerminalKey.end + TerminalKey.left.repeat(3)).repeat(10)
workload("editor • move the cursor 5650 times across a 500-character line", () => {
  let repaints = 0
  const term = new TerminalInput({ prompt: "$ ", output: data => { if (data.startsWith("\r\x1b[2K")) repaints += 1 } })
  term.write(body + travel + "#")
  return { command: term.write("\r")[0], repaints }
}, ({ command, repaints }) => {
  assert.equal(command, body.slice(0, 497) + "#" + body.slice(497))
  assert.equal(repaints, 5651)
})

// --- Credential masking ---

// About 1 KiB of directory listing followed by one exported credential.
const block = (i: number) => list(15, row =>
  "-rw-r--r--  1 dev  staff  " + pad(row * 37 + i, 6) + " Dec 18 09:00 src/module-" + pad(row, 2) + ".ts\r\n").join("") +
  "export SMITHERS_TOKEN=" + (i % 2 ? "sh1." + "Q".repeat(12) : "eyJ" + "Q".repeat(20)) + pad(i, 4) + "." + "W".repeat(24) + "\r\n"
const masked = (text: string) => text.replace(
  /(sh1)\.[A-Za-z0-9_-]{8}[A-Za-z0-9_.-]*|(ey)J[A-Za-z0-9_-]{16}[A-Za-z0-9_.-]*/g,
  (_run, hub: string | undefined, signed: string | undefined) => (hub ?? signed ?? "") + REDACTED_CREDENTIAL)
const stream = list(1024, block).join("")
assert(stream.length >= 2 ** 20)
const pages = list(Math.ceil(stream.length / 4096), i => stream.slice(i * 4096, (i + 1) * 4096))
const maskedStream = masked(stream)
assert.equal(count(maskedStream, REDACTED_CREDENTIAL), 1024)
workload("masking • 1 MiB of terminal output in 4 KiB reads", () => {
  const redactor = new TerminalRedactor()
  let out = ""
  for (const page of pages) out += redactor.write(page)
  return out
}, out => assert(out === maskedStream))

const trickle = [...list(32, block).join("")]
const maskedTrickle = masked(trickle.join(""))
workload("masking • 32 KiB arriving one character per read", () => {
  const redactor = new TerminalRedactor()
  let out = ""
  for (const key of trickle) out += redactor.write(key)
  return out
}, out => assert(out === maskedTrickle))

const known = ["correct-horse-battery-staple", "s3cr3t/with+symbols="]
const response = list(1024, i => block(i) + "DATABASE_URL=postgres://app:" + known[i % 2]! + "@db/app\r\n").join("")
workload("masking • a 1 MiB command response with two known secrets", () => redactCredentials(response, known), out => {
  assert.equal(count(out, REDACTED_CREDENTIAL), 2048)
  assert.equal(count(out, "\r\n"), count(response, "\r\n"))
  assert(!out.includes("QQQQ") && !out.includes("WWWW") && known.every(secret => !out.includes(secret)))
  assert.equal(count(out, "SMITHERS_TOKEN=" + REDACTED_CREDENTIAL + "\r\n"), 1024)
})

// --- Driver lease ---

const crew = list(8, (i): DriverPrincipal => ({ type: i % 2 ? "agent" : "human", id: "p" + i, label: "p" + i }))
workload("lease • 10000 forced handoffs among 8 principals with periodic release", () => {
  let lease = emptyLease()
  for (const member of crew) lease = joinLease(lease, member, true, 0)
  let grants = 0
  for (let i = 1; i <= 10_000; i++) {
    const who = crew[i % 8]!
    const claim = claimDriver(lease, who, true, i, { force: true })
    if (claim.granted) grants += 1
    lease = i % 5 === 0 ? releaseDriver(claim.lease, who) : claim.lease
  }
  return { lease, grants }
}, ({ lease, grants }) => {
  assert.equal(grants, 10_000)
  assert.deepEqual([lease.driver, lease.acquiredAt, lease.viewers.at(-1)], [null, null, crew[0]])
  assert.deepEqual(lease.viewers.map(viewer => viewer.id).sort(), crew.map(member => member.id))
})

const audience = list(64, (i): User => ({ id: "gh:" + i, login: "viewer-" + i, avatarUrl: "", role: "user" }))
const shared: Sandbox = {
  id: "sb-bench", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null, ownerId: "gh:0",
  ownerLogin: "viewer-0", status: "ready", headCommit: null, commits: [], lease: emptyLease(), createdAt: 1, updatedAt: 1,
}
const frames = list(500, i => pad(i, 6) + " " + "#".repeat(249))
workload("lease • fan 500 output frames out to 64 attached viewers", () => {
  const received = new Array<number>(64).fill(0)
  let outputBytes = 0
  const coordinator = new SandboxSessionCoordinator({ write: () => {}, resize: () => {}, replay: () => ({ data: "", cols: 120, rows: 36 }) })
  audience.forEach((user, i) => coordinator.attach("c" + i, {
    socket: {
      send: raw => {
        received[i] = (received[i] ?? 0) + 1
        if (raw.startsWith('{"type":"output"')) outputBytes += raw.length
      },
      close: () => {},
    },
    user, principal: { type: "human", id: user.id, label: user.login },
  }, shared, 1))
  for (const frame of frames) coordinator.broadcastOutput(frame)
  return { received, outputBytes, clients: coordinator.clientCount, driver: coordinator.lease.driver?.id }
}, ({ received, outputBytes, clients, driver }) => {
  // Each viewer gets its replay, one lease frame per attach from its own onward, then every output frame.
  assert.deepEqual(received, list(64, i => 1 + (64 - i) + 500))
  assert.equal(outputBytes, 64 * 500 * JSON.stringify({ type: "output", data: frames[0] }).length)
  assert.deepEqual([clients, driver], [64, "gh:0"])
})

// --- Edge rate limiting ---

const callers = list(1000, i => "u:" + i)
asyncWorkload("limiter • 100000 requests from 1000 callers through one window", async () => {
  let now = 0
  const limiter = createEdgeRateLimiter({ rules: { sandbox_write: { limit: 50, windowSeconds: 60 } }, now: () => now })
  const pending: Array<ReturnType<typeof limiter.check>> = []
  for (let round = 0; round < 100; round++) {
    now += 100
    for (const caller of callers) pending.push(limiter.check("sandbox_write", caller))
  }
  return await Promise.all(pending)
}, verdicts => {
  assert.equal(verdicts.filter(verdict => verdict.allowed).length, 50_000)
  assert.deepEqual(verdicts[49_999], { allowed: true })
  assert.deepEqual(verdicts[50_000], { allowed: false, retryAfterSeconds: 55 })
  assert.deepEqual(verdicts.at(-1), { allowed: false, retryAfterSeconds: 51 })
})

const arrivals = list(10_500, i => "ip:k" + i)
asyncWorkload("limiter • 500 new callers arriving at the 10000-bucket cap", async () => {
  const limiter = createEdgeRateLimiter({ rules: { blob_io: { limit: 1, windowSeconds: 60 } }, now: () => 0 })
  return await Promise.all([...arrivals, "ip:k0", "ip:k499", "ip:k10499"].map(caller => limiter.check("blob_io", caller)))
}, verdicts => {
  assert(verdicts.slice(0, 10_500).every(verdict => verdict.allowed))
  // The first 500 callers were displaced and start over; the newest is still inside its window.
  assert.deepEqual(verdicts.slice(10_500), [{ allowed: true }, { allowed: true }, { allowed: false, retryAfterSeconds: 60 }])
})

const routes = ["/api/sandboxes/open", "/api/sandboxes/sb-1a2b3c4d/exec", "/v1/blobs/9f2c", "/auth/logout", "/api/health"]
const addresses = ["2001:db8::1", "2001:DB8:0:0:ffff::2", "203.0.113.7", " 203.0.113.7 "]
const traffic = list(20_000, i => [routes[i % 5]!, addresses[i % 4]!] as const)
workload("limiter • classify and key 20000 requests", () => {
  const tally = new Map<string, number>()
  for (const [path, address] of traffic) {
    const bucket = (classifyRouterRateRoute("POST", path) ?? "unlimited") + " " + (normalizeClientIpPrefix(address) ?? "unknown")
    tally.set(bucket, (tally.get(bucket) ?? 0) + 1)
  }
  return tally
}, tally => assert.deepEqual([...tally].sort(), ["sandbox_create", "sandbox_write", "blob_io", "auth", "unlimited"]
  .flatMap(route => ["2001:0db8:0000:0000/64", "203.0.113.7/32"].map(prefix => [route + " " + prefix, 2000])).sort()))

// --- SFS1 manifests: 20,000 files in 400 directories ---

const version = (n: number) => n.toString(16).padStart(64, "0")
const file = (path: string, n: number): TreeEntry => ({ path, kind: "file", mode: 0o100644, size: n, sha256: version(n) })
const folder = (d: number) => "d" + pad(d, 3)
const source = (d: number, f: number) => folder(d) + "/f" + pad(f, 2) + ".ts"
const files = list(20_000, i => file(source(Math.floor(i / 50), i % 50), i + 1))
const repository = canonicalizeTreeEntries(files)
assert.equal(repository.length, 20_400)
const manifestBytes = 16 + repository.reduce((sum, entry) => sum + 49 + entry.path.length, 0)
const manifest = encodeSfs1Manifest(repository)

workload("manifest • encode a 20400-entry tree", () => encodeSfs1Manifest(repository), bytes => {
  assert.equal(bytes.byteLength, manifestBytes)
  assert.equal(Buffer.from(bytes.buffer, bytes.byteOffset, 16).toString("latin1", 0, 4), "SFS1")
  assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true), 20_400)
  assert.equal(Buffer.from(bytes).subarray(-13, -2).toString("utf8"), "d399/f49.ts")
})

workload("manifest • decode a 20400-entry tree", () => decodeSfs1Manifest(manifest), entries => {
  assert.equal(entries.length, 20_400)
  assert.deepEqual(entries[0], { path: "d000", kind: "dir", mode: 0o040755, size: 0, sha256: version(0) })
  assert.deepEqual(entries.at(-1), file("d399/f49.ts", 20_000))
})

const delta: ReadonlyArray<ManifestDeltaEntry> = [
  ...list(200, i => ({ path: source(Math.floor(i / 50), i % 50), op: "tombstone" as const })),
  { path: folder(10), op: "tombstone" }, { path: folder(11), op: "tombstone" },
  ...list(500, i => ({ path: folder(100 + Math.floor(i / 50)) + "/new-" + pad(i % 50, 2) + ".ts", op: "put" as const, size: i, sha256: version(90_000 + i) })),
  ...list(500, i => ({ path: source(200 + Math.floor(i / 50), i % 50), op: "put" as const, size: i, sha256: version(80_000 + i), mode: 0o100755 })),
  { path: folder(20), op: "symlink", target: "d021" }, { path: "empty/dir", op: "mkdir" },
]
workload("manifest • apply 1204 changes to a 20400-entry tree", () => applyManifestDelta(repository, delta), entries => {
  // 200 files and two whole folders go, one folder becomes a link, 500 files and a nested empty folder arrive.
  assert.equal(entries.length, 20_400 - 200 - 102 - 50 + 500 + 2)
  const at = new Map(entries.map(entry => [entry.path, entry]))
  assert.deepEqual([at.get("d000")?.kind, at.has("d000/f00.ts"), at.has("d010"), at.has("d011/f49.ts")], ["dir", false, false, false])
  assert.deepEqual(at.get("d020"), { path: "d020", kind: "symlink", mode: 0o120777, size: 4, sha256: version(0), target: "d021" })
  assert.deepEqual([at.has("d020/f00.ts"), at.get("empty")?.kind, at.get("empty/dir")?.kind], [false, "dir", "dir"])
  assert.deepEqual(at.get("d100/new-00.ts"), { path: "d100/new-00.ts", kind: "file", mode: 0o100644, size: 0, sha256: version(90_000) })
  assert.deepEqual(at.get("d209/f49.ts"), { path: "d209/f49.ts", kind: "file", mode: 0o100755, size: 499, sha256: version(80_499) })
})

// The same files as a client would send them: no folders, arbitrary order, absolute paths.
const unordered = list(20_000, i => {
  const entry = files[(i * 7919) % 20_000]!
  return { ...entry, path: "/" + entry.path, sha256: entry.sha256.toUpperCase() }
})
workload("manifest • canonicalize 20000 unordered files into a tree", () => canonicalizeTreeEntries(unordered),
  entries => assert.deepEqual(entries, repository))

// --- Three-way merge ---

const ours = canonicalizeTreeEntries([
  ...files.map((entry, i) => (i % 50 === 0 ? file(entry.path, 30_000 + i) : entry)),
  ...list(100, d => file(folder(d) + "/ours.ts", 40_000 + d)),
])
const theirs = canonicalizeTreeEntries([
  ...files.filter((_, i) => !(i >= 15_000 && i % 50 === 25)).map((entry, i) => (entry.path.endsWith("/f49.ts") ? file(entry.path, 50_000 + i) : entry)),
  ...list(100, d => file(folder(200 + d) + "/theirs.ts", 60_000 + d)),
])
workload("merge • combine two disjoint change sets over 20400 entries", () => threeWayMergeTrees(repository, ours, theirs), result => {
  assert.deepEqual([result.ok, result.conflicts.length, result.merged.length], [true, 0, 20_400 + 100 + 100 - 100])
  const at = new Map(result.merged.map(entry => [entry.path, entry]))
  assert.deepEqual(at.get("d000/f00.ts"), file("d000/f00.ts", 30_000))
  assert.deepEqual(at.get("d000/ours.ts"), file("d000/ours.ts", 40_000))
  assert.deepEqual(at.get("d299/theirs.ts"), file("d299/theirs.ts", 60_099))
  assert.equal(at.get("d000/f49.ts")?.sha256, theirs.find(entry => entry.path === "d000/f49.ts")?.sha256)
  assert.deepEqual([at.has("d300/f25.ts"), at.has("d299/f25.ts"), at.get("d300/f24.ts")], [false, true, file("d300/f24.ts", 15_025)])
})

// Every path conflicts, a quarter for each reason.
const contested = list(5000, i => "c" + pad(i, 4))
const contestedBase = contested.flatMap((path, i) => (i % 4 === 3 ? [] : [file(path, 1)]))
const contestedOurs = contested.map(path => file(path, 2))
const contestedTheirs = contested.flatMap((path, i): TreeEntry[] => (i % 4 === 1 ? [] : i % 4 === 2
  ? [{ path, kind: "symlink", mode: 0o120777, size: 1, sha256: version(0), target: "x" }] : [file(path, 3)]))
workload("merge • report 5000 conflicting paths", () => threeWayMergeTrees(contestedBase, contestedOurs, contestedTheirs), result => {
  assert.deepEqual([result.ok, result.merged.length, result.conflicts.length], [false, 0, 5000])
  assert.deepEqual(result.conflicts.slice(0, 4).map(conflict => [conflict.path, conflict.reason]),
    [["c0000", "modify-modify"], ["c0001", "modify-delete"], ["c0002", "type-conflict"], ["c0003", "add-add"]])
  for (const reason of ["modify-modify", "modify-delete", "type-conflict", "add-add"]) {
    assert.equal(result.conflicts.filter(conflict => conflict.reason === reason).length, 1250)
  }
})

// --- Git object identities ---

const hashObject = (type: string, payload: Uint8Array) => createHash("sha1").update(type + " " + payload.byteLength + "\0").update(payload).digest("hex")
const treeObject = (rows: ReadonlyArray<readonly [mode: string, name: string, oid: string]>) =>
  hashObject("tree", Buffer.concat(rows.flatMap(([mode, name, oid]) => [Buffer.from(mode + " " + name + "\0"), Buffer.from(oid, "hex")])))
// 100 packages of 100 zero-padded names, so name order is byte order and the expected ID needs no sorting.
const checkout: TreeEntry[] = []
const blobs = new Map<string, string>()
const expectedTree = treeObject(list(100, pkg => ["40000", "pkg-" + pad(pkg, 2), treeObject(list(100, n => {
  const name = "file-" + pad(n, 2) + ".ts"
  const path = "pkg-" + pad(pkg, 2) + "/" + name
  if (n % 25 === 24) {
    checkout.push({ path, kind: "symlink", mode: 0o120777, size: 9, sha256: version(0), target: "../README" })
    return ["120000", name, hashObject("blob", Buffer.from("../README"))] as const
  }
  const oid = hashObject("blob", Buffer.from("export const value = " + (pkg * 100 + n) + "\n"))
  checkout.push({ ...file(path, n), mode: n % 10 === 0 ? 0o100755 : 0o100644 })
  blobs.set(path, oid)
  return [n % 10 === 0 ? "100755" : "100644", name, oid] as const
}))] as const))
checkout.reverse()
workload("git • tree ID of a 10000-file checkout", () => computeGitTreeOid(checkout, blobs), oid => assert.equal(oid, expectedTree))

const identity = { author: "Bench Bot", email: "bench@example.test" }
let expectedHead = ""
for (let i = 0; i < 2000; i++) {
  const stamp = "Bench Bot <bench@example.test> " + (1_700_000_000 + i) + " +0000"
  expectedHead = hashObject("commit", Buffer.from("tree " + expectedTree + "\n" + (i ? "parent " + expectedHead + "\n" : "") +
    "author " + stamp + "\ncommitter " + stamp + "\n\ncommit " + i + "\n"))
}
workload("git • IDs for a 2000-commit linear history", () => {
  let head = ""
  for (let i = 0; i < 2000; i++) {
    head = computeGitCommitOid({ ...identity, treeOid: expectedTree, parentOids: i ? [head] : [], timestampSec: 1_700_000_000 + i, message: "commit " + i })
  }
  return head
}, head => assert.equal(head, expectedHead))
