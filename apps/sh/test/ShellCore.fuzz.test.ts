import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { it } from "vitest"
import { canonicalSlug, hostingRepositorySlug } from "../src/protocol/Repository.ts"
import type { DriverPrincipal, Sandbox, TerminalServerMessage, User } from "../src/protocol/Schemas.ts"
import { TerminalInput, TerminalKey } from "../src/protocol/TerminalInput.ts"
import { money, quote } from "../src/ui/CloudPricing.ts"
import { computeGitTreeOid } from "../worker/citc/GitFormat.ts"
import {
  applyManifestDelta, canonicalizeTreeEntries, decodeSfs1Manifest, encodeSfs1Manifest, type ManifestDeltaEntry, type TreeEntry,
} from "../worker/citc/Manifest.ts"
import { threeWayMergeTrees } from "../worker/citc/Merge.ts"
import { claimDriver, emptyLease, joinLease, leaveLease, releaseDriver } from "../worker/DriverLease.ts"
import { createEdgeRateLimiter, normalizeClientIpPrefix } from "../worker/RateLimit.ts"
import { REDACTED_CREDENTIAL, TerminalRedactor } from "../worker/Redaction.ts"
import { safeReturnPath } from "../worker/Router.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"

const seed = Number(process.env.EFFECT_FUZZ_SEED ?? 20261218)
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
const hex = (draw: Draw, length: number) => list(length, () => pick(draw, [..."0123456789abcdef"])).join("")
const shuffle = <T>(draw: Draw, items: ReadonlyArray<T>): T[] => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = draw(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
// Random boundaries between items, as a read loop would deliver them.
const reads = (draw: Draw, items: ReadonlyArray<string>): string[] => {
  const chunks = [""]
  for (const item of items) {
    chunks.push((draw(3) === 0 ? "" : chunks.pop() ?? "") + item)
  }
  return chunks
}
const byPath = (a: { readonly path: string }, b: { readonly path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
const zero = "0".repeat(64)

// --- Line editor ---

const keys = Object.values(TerminalKey)
property("line editor commands and screen output do not depend on where reads split the input", draw => {
  const glyphs = ["a", "b", " ", "é", "😀", "\t", "x", "1"]
  const breaks = ["\r", "\n", "\r\n", "\x1b", "\x1b[", "\x1bO", "\x1b[1;5C", "\x07"]
  const stream = list(20 + draw(80), () => {
    const kind = draw(10)
    return kind < 5 ? pick(draw, glyphs) : kind < 8 ? pick(draw, keys) : pick(draw, breaks)
  }).join("")
  const session = (chunks: ReadonlyArray<string>) => {
    const out: string[] = []
    const term = new TerminalInput({ prompt: "$ ", output: data => { out.push(data) } })
    return { commands: chunks.flatMap(chunk => term.write(chunk)), screen: out.join("") }
  }
  const points = Array.from(stream)
  const whole = session([stream])
  assert.deepEqual(session(reads(draw, points)), whole)
  assert.deepEqual(session(points), whole)
})

property("the line a terminal displays at Enter is exactly the command that runs", draw => {
  // A one-row VT: carriage return, line feed, erase-line and cursor-left are all the editor emits.
  const prompt = "» "
  let row: string[] = []
  let col = 0
  let prompted = false
  const paint = (data: string) => {
    if (data.includes("\x1b[2K") || data.startsWith("^C")) prompted = true
    const points = Array.from(data)
    for (let i = 0; i < points.length; i++) {
      const point = points[i]!
      if (point === "\r") col = 0
      else if (point === "\n") row = []
      else if (point === "\x1b") {
        const sequence = /^\x1b\[(\d+)([KD])/.exec(points.slice(i).join(""))
        assert(sequence, "unexpected control sequence")
        if (sequence[2] === "K") {
          assert.equal(sequence[1], "2")
          row = []
        } else col -= Number(sequence[1])
        assert(col >= 0, "cursor left of the line")
        i += sequence[0].length - 1
      } else {
        assert(col <= row.length, "cursor beyond the line")
        row[col++] = point
      }
    }
  }
  const term = new TerminalInput({ prompt, output: paint })
  const cells = ["a", "b", "c", " ", "é", "😀", "7", "-"]
  for (let stroke = 40 + draw(120); stroke > 0; stroke--) {
    const kind = draw(20)
    if (kind < 2) {
      const shown = row.join("")
      const commands = term.write("\r")
      assert.equal(commands.length, 1)
      assert.equal(shown, (prompted ? prompt : "") + commands[0])
      prompted = false
      assert.deepEqual([row, col], [[], 0])
    } else if (kind === 2) {
      assert.deepEqual(term.write(TerminalKey.interrupt), [])
      assert.deepEqual([row.join(""), col], [prompt, 2])
    } else {
      assert.deepEqual(term.write(kind < 9 ? pick(draw, keys.filter(key => key !== TerminalKey.interrupt)) : pick(draw, cells)), [])
    }
    assert(col <= row.length)
  }
})

property("history keys address stored commands oldest to newest with the unsent draft after the newest", draw => {
  const term = new TerminalInput({ prompt: "", output: () => {} })
  const stored: string[] = []
  const record = (command: string) => {
    if (command.trim() === "" || command === stored.at(-1)) return
    stored.push(command)
    if (stored.length > 100) stored.shift()
  }
  const words = ["ls", "pwd", "  ", "", "make", "git status", "echo 1"]
  for (let round = 0; round < 5; round++) {
    for (let count = draw(4) === 0 ? 90 + draw(40) : draw(8); count > 0; count--) {
      const command = draw(3) ? pick(draw, words) : "job " + draw(1000)
      assert.deepEqual(term.write(command + "\r"), [command])
      record(command)
    }
    // Walk a pointer over [...stored, draft]; presses beyond either end are ignored.
    const draft = pick(draw, ["", "dra", "half typed"])
    const slots = [...stored, draft]
    let at = stored.length
    let pressed = ""
    for (let presses = draw(stored.length + 6); presses > 0; presses--) {
      const up = draw(3) > 0
      pressed += up ? TerminalKey.up : TerminalKey.down
      if (up ? at > 0 : at < stored.length) at += up ? -1 : 1
    }
    const expected = slots[at]!
    assert.deepEqual(term.write(draft + pressed + "\r"), [expected])
    record(expected)
  }
})

// --- Credential masking ---

// Secrets use an alphabet nothing else in the stream does, so any run of eight is a leak.
function credentialStream(draw: Draw) {
  const secret = (length: number) => list(length, () => pick(draw, [..."QWXZKMNP"])).join("")
  const plain = (length: number) => list(length, () => pick(draw, [..."abc123"])).join("")
  return list(4 + draw(20), () => {
    switch (draw(9)) {
      case 0: return "sh1." + secret(8 + draw(12)) + (flip(draw) ? "." + secret(8 + draw(8)) : "")
      case 1: return "eyJ" + secret(16 + draw(12)) + (flip(draw) ? "." + secret(16 + draw(8)) : "")
      case 2: return "sh1." + plain(draw(8))
      case 3: return "eyJ" + plain(draw(16))
      case 4: return pick(draw, ["s", "sh", "sh1", "e", "ey", "eyJ", ".", "-", "_"])
      default: return pick(draw, [" ", "\r\n", "$ ", "echo ", "ls -la", "=", "/", ":", "\x1b[0m", "hey", "ssh ", "λ"])
    }
  }).join("") + "\n"
}
const redact = (chunks: ReadonlyArray<string>) => {
  const stream = new TerminalRedactor()
  return chunks.map(chunk => stream.write(chunk)).join("")
}

property("credential masking of terminal output does not depend on read boundaries", draw => {
  const text = credentialStream(draw)
  const whole = redact([text])
  assert.equal(redact(reads(draw, [...text])), whole)
  assert.equal(redact([...text]), whole)
})

property("credential masking hides every token-shaped run through its delimiter and nothing else", draw => {
  const text = credentialStream(draw)
  const shape = /(sh1)\.[A-Za-z0-9_-]{8}[A-Za-z0-9_.-]*|(ey)J[A-Za-z0-9_-]{16}[A-Za-z0-9_.-]*/g
  const expected = text.replace(shape, (_run, hub: string | undefined, signed: string | undefined) => (hub ?? signed ?? "") + REDACTED_CREDENTIAL)
  const masked = redact(reads(draw, [...text]))
  assert.equal(masked, expected)
  assert(!/[QWXZKMNP]{8}/.test(masked), "secret material reached the terminal")
})

// --- Driver lease ---

const cast: ReadonlyArray<DriverPrincipal> = [
  { type: "human", id: "a", label: "a" }, { type: "human", id: "b", label: "b" }, { type: "human", id: "c", label: "c" },
  { type: "agent", id: "a", label: "agent a" }, { type: "agent", id: "z", label: "agent z" },
]
const keyOf = (principal: DriverPrincipal | null) => (principal === null ? null : principal.type + ":" + principal.id)

property("a lease lists each attached principal once, as the driver or a viewer, under any operations", draw => {
  let lease = emptyLease()
  const present = new Set<string | null>()
  for (let now = 1; now <= 80; now++) {
    const who = pick(draw, cast)
    switch (draw(4)) {
      case 0:
        lease = joinLease(lease, who, flip(draw), now)
        present.add(keyOf(who))
        break
      case 1: {
        const claim = claimDriver(lease, who, flip(draw), now, flip(draw) ? { force: flip(draw) } : undefined)
        if (claim.granted) present.add(keyOf(who))
        lease = claim.lease
        break
      }
      case 2:
        lease = releaseDriver(lease, who)
        break
      default:
        lease = leaveLease(lease, who)
        present.delete(keyOf(who))
    }
    const viewers = lease.viewers.map(keyOf)
    assert.equal(new Set(viewers).size, viewers.length)
    assert(!viewers.includes(keyOf(lease.driver)))
    assert.equal(lease.driver === null, lease.acquiredAt === null)
    assert.deepEqual(new Set(lease.driver ? [...viewers, keyOf(lease.driver)] : viewers), present)
  }
})

property("the driver seat changes hands only by vacancy, force or its holder leaving", draw => {
  let lease = emptyLease()
  let seat: string | null = null
  let since: number | null = null
  for (let now = 1; now <= 80; now++) {
    const who = pick(draw, cast)
    const id = keyOf(who)
    const can = flip(draw)
    const op = draw(4)
    if (op === 0) {
      lease = joinLease(lease, who, can, now)
      if (seat === null && can) [seat, since] = [id, now]
    } else if (op === 1) {
      const force = flip(draw)
      const displaced = lease.driver
      const claim = claimDriver(lease, who, can, now, { force })
      const granted: boolean = can && (seat === null || seat === id || force)
      assert.equal(claim.granted, granted)
      if (!granted || seat === id) assert.equal(claim.lease, lease)
      else {
        if (displaced) assert.deepEqual(claim.lease.viewers.at(-1), displaced)
        ;[seat, since] = [id, now]
      }
      lease = claim.lease
    } else {
      const next = op === 2 ? releaseDriver(lease, who) : leaveLease(lease, who)
      if (seat === id) {
        ;[seat, since] = [null, null]
        if (op === 2) assert.deepEqual(next.viewers.at(-1), who)
      } else if (op === 2) assert.equal(next, lease)
      lease = next
    }
    assert.equal(keyOf(lease.driver), seat)
    assert.equal(lease.acquiredAt, since)
  }
})

property("in a shared session only the current driver's keystrokes and sizes reach the terminal", draw => {
  const user = (login: string, role: User["role"] = "user"): User => ({ id: "gh:" + login, login, avatarUrl: "", role })
  const [owner, maintainer, stranger] = [user("owner"), user("maintainer", "maintainer"), user("stranger")]
  const sandbox: Sandbox = {
    id: "sb-fuzz", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null, ownerId: owner.id,
    ownerLogin: owner.login, status: "ready", headCommit: null, commits: [], lease: emptyLease(), createdAt: 1, updatedAt: 1,
  }
  const writes: string[] = []
  const sizes: Array<readonly [number, number]> = []
  const coordinator = new SandboxSessionCoordinator({
    write: data => { writes.push(data) },
    resize: (cols, rows) => { sizes.push([cols, rows]) },
    replay: () => ({ data: "", cols: 80, rows: 24 }),
  })
  const clients = new Map<string, { readonly user: User; readonly frames: TerminalServerMessage[] }>()
  const clamp = (value: number, low: number, high: number) => (Math.floor(value) < low ? low : Math.floor(value) > high ? high : Math.floor(value))
  for (let step = 1; step <= 60; step++) {
    const ids = [...clients.keys()]
    const op = ids.length === 0 ? 0 : draw(7)
    if (op === 0 && ids.length < 10) {
      const joined = { user: pick(draw, [owner, maintainer, stranger]), frames: [] as TerminalServerMessage[] }
      clients.set("c" + step, joined)
      coordinator.attach("c" + step, {
        socket: { send: raw => { joined.frames.push(JSON.parse(raw) as TerminalServerMessage) }, close: () => {} },
        user: joined.user, principal: { type: "human", id: joined.user.id, label: joined.user.login },
      }, sandbox, step)
      assert.equal(joined.frames[0]?.type, "replay")
    } else {
      const id = pick(draw, ids)
      const client = clients.get(id)!
      const before = coordinator.lease
      const seat = before.driver?.id ?? null
      const driving = seat === client.user.id
      const allowed = client.user !== stranger
      const refusal = () => {
        const frame = client.frames.at(-1)
        return frame?.type === "error" ? frame.code : undefined
      }
      if (op === 1) {
        coordinator.detach(id)
        clients.delete(id)
        const remains = [...clients.values()].some(other => other.user === client.user)
        assert.equal(coordinator.lease.driver?.id ?? null, driving && !remains ? null : seat)
      } else if (op === 2) {
        coordinator.handleClientMessage(id, { type: "claim_driver" }, step)
        if (allowed && (seat === null || driving || client.user === maintainer)) assert.equal(coordinator.lease.driver?.id, client.user.id)
        else {
          assert.equal(coordinator.lease, before)
          assert.equal(refusal(), allowed ? "driver_busy" : "read_only")
        }
      } else if (op === 3) {
        coordinator.handleClientMessage(id, { type: "release_driver" }, step)
        assert.equal(coordinator.lease.driver?.id ?? null, driving ? null : seat)
      } else if (op === 4) {
        const [cols, rows] = [pick(draw, [-5, 0, 9.9, 10, 80.7, 400, 400.9, 401, 1e6]), pick(draw, [-1, 3.99, 4, 24.5, 200, 201, 1e9])]
        const count = sizes.length
        coordinator.handleClientMessage(id, { type: "resize", cols, rows }, step)
        assert.deepEqual(sizes.slice(count), driving ? [[clamp(cols, 10, 400), clamp(rows, 4, 200)]] : [])
      } else {
        const count = writes.length
        coordinator.handleClientMessage(id, { type: "input", data: "key " + step }, step)
        assert.deepEqual(writes.slice(count), driving ? ["key " + step] : [])
        if (!driving) assert.equal(refusal(), "not_driver")
      }
    }
    // Everyone connected holds the same current lease, knows whether they drive, and nobody else is listed.
    const lease = coordinator.lease
    const members = [...lease.viewers.map(viewer => viewer.id), ...(lease.driver ? [lease.driver.id] : [])]
    assert.deepEqual([...members].sort(), [...new Set([...clients.values()].map(client => client.user.id))].sort())
    assert(lease.driver?.id !== stranger.id)
    for (const client of clients.values()) {
      const latest = [...client.frames].reverse().find(frame => frame.type === "lease")
      assert.deepEqual(latest, { type: "lease", lease, youAreDriver: lease.driver?.id === client.user.id, canDrive: client.user !== stranger })
    }
  }
})

// --- Edge rate limiting ---

property("a rate-limit trace admits exactly the first `limit` requests of each window and reports a tight wait", async draw => {
  let now = 1_000_000 + draw(1000)
  const limit = 1 + draw(4)
  const windowSeconds = 1 + draw(5)
  const limiter = createEdgeRateLimiter({
    rules: { auth: { limit, windowSeconds }, blob_io: { limit: limit + 1, windowSeconds } }, now: () => now,
  })
  const windows = new Map<string, { readonly end: number; admitted: number }>()
  for (let step = 0; step < 60; step++) {
    now += pick(draw, [0, 0, 1, 250, 999, 1000, 1001, windowSeconds * 1000 - 1, windowSeconds * 1000])
    const route = flip(draw) ? "auth" as const : "blob_io" as const
    const key = "k" + draw(3)
    let open = windows.get(route + key)
    if (!open || now >= open.end) {
      open = { end: now + windowSeconds * 1000, admitted: 0 }
      windows.set(route + key, open)
    }
    const verdict = await limiter.check(route, key)
    if (open.admitted < (route === "auth" ? limit : limit + 1)) {
      open.admitted += 1
      assert.deepEqual(verdict, { allowed: true })
    } else {
      const wait = verdict.retryAfterSeconds
      assert(!verdict.allowed && wait !== undefined && Number.isInteger(wait) && wait >= 1 && wait <= windowSeconds)
      assert(now + wait * 1000 >= open.end, "waiting the advertised time would still be refused")
      assert(wait === 1 || now + (wait - 1) * 1000 < open.end, "a whole second shorter would already be admitted")
    }
  }
})

property("every spelling of an IPv6 address is keyed by its zero-padded /64 prefix", draw => {
  const groups = list(8, () => (draw(3) === 0 ? 0 : draw(0x10000)))
  const spell = (address: ReadonlyArray<number>) => {
    const words = address.map(group => {
      const digits = group.toString(16)
      const padded = digits.padStart(digits.length + draw(5 - digits.length), "0")
      return flip(draw) ? padded.toUpperCase() : padded
    })
    const start = draw(8)
    let end = start
    while (end < 8 && address[end] === 0 && (end === start || flip(draw))) end++
    const text = end > start && flip(draw) ? words.slice(0, start).join(":") + "::" + words.slice(end).join(":") : words.join(":")
    return pick(draw, ["", " ", "\t"]) + text + pick(draw, ["", "", "%eth" + draw(9)]) + pick(draw, ["", " "])
  }
  const expected = groups.slice(0, 4).map(group => group.toString(16).padStart(4, "0")).join(":") + "/64"
  assert.equal(normalizeClientIpPrefix(spell(groups)), expected)
  const neighbour = groups.map((group, i) => (i >= 4 ? draw(0x10000) : group))
  assert.equal(normalizeClientIpPrefix(spell(neighbour)), expected)
  const elsewhere = groups.map((group, i) => (i === draw(4) ? group ^ (1 + draw(0xffff)) : group))
  assert.equal(normalizeClientIpPrefix(spell(elsewhere)) === expected, elsewhere.every((group, i) => i >= 4 || group === groups[i]))
})

// --- SFS1 manifests ---

const dir = (path: string): TreeEntry => ({ path, kind: "dir", mode: 0o040755, size: 0, sha256: zero })
const link = (path: string, target: string): TreeEntry =>
  ({ path, kind: "symlink", mode: 0o120777, size: Buffer.byteLength(target), sha256: zero, target })

// A directory tree in canonical form plus the unordered, noisy entries a client might send for it.
function tree(draw: Draw) {
  const leaves = new Map<string, TreeEntry>()
  const folders = new Set<string>()
  const sent = new Set<string>()
  for (let n = 1 + draw(12); n > 0; n--) {
    const parents = list(draw(4), () => pick(draw, ["d", "e", "d-e", "ü"]))
    parents.forEach((_, i) => folders.add(parents.slice(0, i + 1).join("/")))
    const kind = draw(5)
    if (kind === 0 && parents.length > 0) {
      sent.add(parents.join("/"))
      continue
    }
    const path = [...parents, pick(draw, ["f", "g.txt", "f-g", "😀", "h i", "F"])].join("/")
    leaves.set(path, kind === 1
      ? link(path, pick(draw, ["x", "../é", "a b/😀"]) + draw(100))
      : { path, kind: "file", mode: pick(draw, [0o100644, 0o100755, 0o100600]), size: draw(2 ** 30), sha256: hex(draw, 64) })
  }
  const canonical = [...leaves.values(), ...[...folders].map(dir)].sort(byPath)
  const noisy = shuffle(draw, canonical.filter(entry => entry.kind !== "dir" || sent.has(entry.path) || flip(draw))).map((entry): TreeEntry => ({
    ...entry,
    path: pick(draw, ["", "/", "//"]) + entry.path + pick(draw, ["", "/"]),
    ...(entry.kind === "file" ? { sha256: flip(draw) ? entry.sha256.toUpperCase() : entry.sha256 } : { size: draw(99), sha256: hex(draw, 64) }),
  }))
  return { canonical, noisy }
}

property("an SFS1 manifest round-trips any directory tree to its canonical listing at the documented size", draw => {
  const { canonical, noisy } = tree(draw)
  const bytes = encodeSfs1Manifest(noisy)
  assert.deepEqual(decodeSfs1Manifest(bytes), canonical)
  const size = canonical.reduce((sum, entry) => sum + 49 + Buffer.byteLength(entry.path) + Buffer.byteLength(entry.target ?? ""), 16)
  assert.equal(bytes.byteLength, size)
  assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true), canonical.length)
  assert.deepEqual(encodeSfs1Manifest(canonical), bytes)
})

property("a cut or extended SFS1 manifest is refused whole, never decoded in part", draw => {
  const bytes = encodeSfs1Manifest(tree(draw).noisy)
  assert.throws(() => decodeSfs1Manifest(bytes.subarray(0, draw(bytes.byteLength))))
  assert.throws(() => decodeSfs1Manifest(Uint8Array.from([...bytes, ...list(1 + draw(5), () => draw(256))])), /trailing bytes/)
  const overcounted = Uint8Array.from(bytes)
  new DataView(overcounted.buffer).setUint32(8, new DataView(overcounted.buffer).getUint32(8, true) + 1 + draw(3), true)
  assert.throws(() => decodeSfs1Manifest(overcounted), /truncated SFS1 entry/)
})

property("manifest deltas edit a tree the way a nested directory model does", draw => {
  // The model nests directories; production scans a flat path map. A folder is listed when it was
  // made explicitly or still has content, and a file or link with content beneath it is refused.
  interface Slot { entry?: Omit<TreeEntry, "path">; readonly children: Map<string, Slot> }
  const slotAt = (root: Slot, parts: ReadonlyArray<string>) => {
    let at = root
    for (const part of parts) {
      let next = at.children.get(part)
      if (!next) at.children.set(part, next = { children: new Map() })
      at = next
    }
    return at
  }
  const flatten = (root: Slot): TreeEntry[] | undefined => {
    const out: TreeEntry[] = []
    let valid = true
    const visit = (slot: Slot, prefix: string): boolean => {
      let content = false
      for (const [name, child] of slot.children) {
        const below = visit(child, prefix + name + "/")
        if (child.entry) {
          if (below && child.entry.kind !== "dir") valid = false
          out.push({ path: prefix + name, ...child.entry })
        } else if (below) out.push(dir(prefix + name))
        content ||= below || child.entry !== undefined
      }
      return content
    }
    visit(root, "")
    return valid ? out.sort(byPath) : undefined
  }
  let base: ReadonlyArray<TreeEntry> = []
  for (let stage = 0; stage < 2; stage++) {
    const root: Slot = { children: new Map() }
    for (const { path, ...entry } of base) slotAt(root, path.split("/")).entry = entry
    const delta = list(1 + draw(14), (): ManifestDeltaEntry => {
      const path = pick(draw, ["", "/"]) + list(1 + draw(3), () => pick(draw, ["a", "b", "c"])).join("/")
      switch (draw(8)) {
        case 0: case 1: return { path, op: "tombstone" }
        case 2: return { path, op: "mkdir" }
        case 3: return { path, op: "symlink", target: "t" + draw(9) }
        default: return {
          path, op: "put", sha256: flip(draw) ? hex(draw, 64).toUpperCase() : hex(draw, 64),
          ...(flip(draw) ? { size: draw(1000) } : {}), ...(flip(draw) ? { mode: 0o100755 } : {}),
        }
      }
    })
    for (const change of delta) {
      const parts = change.path.split("/").filter(part => part !== "")
      if (change.op === "tombstone") {
        slotAt(root, parts.slice(0, -1)).children.delete(parts.at(-1)!)
        continue
      }
      const slot = slotAt(root, parts)
      if (change.op !== "mkdir" && slot.entry?.kind === "dir") slot.children.clear()
      const { path: _path, ...entry } = change.op === "mkdir" ? dir("") : change.op === "symlink" ? link("", change.target ?? "")
        : { path: "", kind: "file" as const, mode: change.mode ?? 0o100644, size: change.size ?? 0, sha256: (change.sha256 ?? "").toLowerCase() }
      slot.entry = entry
    }
    const expected = flatten(root)
    if (expected === undefined) {
      assert.throws(() => applyManifestDelta(base, delta), /non-directory/)
      return
    }
    base = applyManifestDelta(base, delta)
    assert.deepEqual(base, expected)
  }
})

// --- Three-way merge ---

// Version 0 is absence; odd versions are files, even ones links, so versions also differ in kind.
const version = (path: string, id: number): TreeEntry | undefined => (id === 0 ? undefined : id % 2 === 1
  ? { path, kind: "file", mode: 0o100644, size: id, sha256: id.toString(16).padStart(64, "0") }
  : link(path, "t" + id))

property("a three-way merge takes the side that changed and names each conflict by what the sides did", draw => {
  const sides: { base: TreeEntry[]; ours: TreeEntry[]; theirs: TreeEntry[]; merged: TreeEntry[] } = { base: [], ours: [], theirs: [], merged: [] }
  const conflicts: Array<readonly [string, string]> = []
  for (const path of list(12, i => "p" + i).sort()) {
    const base = draw(3) ? 1 + draw(6) : 0
    const edit = () => pick(draw, [base, base, 0, 1 + draw(6)])
    const ours = edit()
    const theirs = draw(4) === 0 ? ours : edit()
    for (const [side, id] of [["base", base], ["ours", ours], ["theirs", theirs]] as const) {
      const entry = version(path, id)
      if (entry) sides[side].push(entry)
    }
    const winner = ours === theirs || theirs === base ? ours : ours === base ? theirs : undefined
    const kept = winner === undefined ? undefined : version(path, winner)
    if (kept) sides.merged.push(kept)
    if (winner === undefined) {
      conflicts.push([path, base === 0 ? "add-add" : ours === 0 || theirs === 0 ? "modify-delete" : ours % 2 !== theirs % 2 ? "type-conflict" : "modify-modify"])
    }
  }
  const result = threeWayMergeTrees(shuffle(draw, sides.base), shuffle(draw, sides.ours), shuffle(draw, sides.theirs))
  assert.equal(result.ok, conflicts.length === 0)
  assert.deepEqual(result.conflicts.map(conflict => [conflict.path, conflict.reason]), conflicts)
  assert.deepEqual(result.merged, conflicts.length === 0 ? sides.merged : [])
  for (const conflict of result.conflicts) {
    assert.deepEqual(conflict.ours, sides.ours.find(entry => entry.path === conflict.path))
    assert.deepEqual(conflict.theirs, sides.theirs.find(entry => entry.path === conflict.path))
  }
})

property("three-way merge is symmetric, keeps a one-sided change whole and absorbs its own result", draw => {
  const grow = (from: ReadonlyMap<string, number>) => {
    const next = new Map(from)
    for (let edits = draw(8); edits > 0; edits--) {
      const path = [...list(draw(3), () => pick(draw, ["d", "e"])), pick(draw, ["f", "g", "h"])].join("/")
      const id = draw(7)
      if (id === 0) next.delete(path)
      else next.set(path, id)
    }
    return next
  }
  const canon = (files: ReadonlyMap<string, number>) =>
    canonicalizeTreeEntries([...files].flatMap(([path, id]) => version(path, id) ?? []))
  const origin = grow(new Map())
  const [base, ours, theirs] = [canon(origin), canon(grow(origin)), canon(grow(origin))]
  assert.deepEqual(threeWayMergeTrees(base, ours, ours), { ok: true, merged: ours, conflicts: [] })
  assert.deepEqual(threeWayMergeTrees(base, base, theirs), { ok: true, merged: theirs, conflicts: [] })
  assert.deepEqual(threeWayMergeTrees(base, ours, base), { ok: true, merged: ours, conflicts: [] })
  const forward = threeWayMergeTrees(base, ours, theirs)
  const mirrored = threeWayMergeTrees(base, theirs, ours)
  assert.deepEqual(mirrored.merged, forward.merged)
  assert.deepEqual(mirrored.conflicts, forward.conflicts.map(conflict => ({ ...conflict, ours: conflict.theirs, theirs: conflict.ours })))
  if (forward.ok) {
    assert.deepEqual(threeWayMergeTrees(base, forward.merged, theirs).merged, forward.merged)
    assert.deepEqual(threeWayMergeTrees(base, ours, forward.merged).merged, forward.merged)
  } else {
    assert(forward.conflicts.length > 0 && forward.merged.length === 0)
  }
})

// --- Git, repositories, prices, sign-in ---

property("the Git tree ID equals an independently assembled tree object for any directory layout", draw => {
  const object = (type: string, payload: Uint8Array) => createHash("sha1").update(type + " " + payload.byteLength + "\0").update(payload).digest("hex")
  const entries: TreeEntry[] = []
  const blobs = new Map<string, string>()
  // Rows are keyed by name with a slash appended to directories and ordered by raw bytes.
  const build = (prefix: string, depth: number): string => {
    const rows = new Map<string, { readonly mode: string; readonly oid: string }>()
    for (const name of shuffle(draw, ["a", "a-", "a.", "a0", "ab", "b", "é", "～", "😀", "A", "_"]).slice(0, 1 + draw(5))) {
      const path = prefix + name
      const kind = draw(6)
      if (kind === 0 && depth < 3) {
        if (flip(draw)) entries.push(dir(path))
        rows.set(name + "/", { mode: "40000", oid: build(path + "/", depth + 1) })
      } else if (kind === 1) {
        const target = "../" + draw(1000)
        entries.push(link(path, target))
        rows.set(name, { mode: "120000", oid: object("blob", Buffer.from(target)) })
      } else {
        const oid = object("blob", Buffer.from("content " + draw(1e6)))
        const executable = flip(draw)
        entries.push({ path, kind: "file", mode: executable ? pick(draw, [0o100755, 0o100700, 0o100711]) : pick(draw, [0o100644, 0o100600]), size: 0, sha256: zero })
        blobs.set(path, oid)
        rows.set(name, { mode: executable ? "100755" : "100644", oid })
      }
    }
    const sorted = [...rows].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    return object("tree", Buffer.concat(sorted.flatMap(([name, row]) => [Buffer.from(row.mode + " " + name.replace(/\/$/, "") + "\0"), Buffer.from(row.oid, "hex")])))
  }
  const expected = build("", 0)
  assert.equal(computeGitTreeOid(shuffle(draw, entries), blobs), expected)
})

property("every accepted spelling of a GitHub repository selects one lower-case slug and near misses select none", draw => {
  const alnum = [..."abcxyz019"]
  const owner = pick(draw, alnum) + list(flip(draw) ? draw(6) : 38, () => pick(draw, [...alnum, "-"])).join("")
  let name = list(1 + (flip(draw) ? draw(12) : 99), () => pick(draw, [...alnum, ".", "_", "-"])).join("")
  if (name === "." || name === ".." || name.endsWith(".git")) name = name.slice(0, -1) + "x"
  const slug = owner + "/" + name
  const mixed = (text: string) => [...text].map(char => (flip(draw) ? char.toUpperCase() : char)).join("")
  const path = mixed(owner) + "/" + mixed(name) + pick(draw, ["", "", ".git", ".GIT"])
  const spelled = pick(draw, [
    path, path + "/", "  " + path + "\n", "https://github.com/" + path, "HTTPS://GitHub.com:443/" + path + "/",
    "https://github.com/" + path + "?tab=readme#top", "https://github.com/" + path + "/#readme",
  ])
  assert.equal(hostingRepositorySlug(spelled), slug)
  assert.equal(canonicalSlug(" " + mixed(owner) + "\t", mixed(name) + ".git "), slug)
  const miss = pick(draw, [
    "http://github.com/" + path, "https://gitlab.com/" + path, "https://github.com:8443/" + path, "https://github.com.evil.test/" + path,
    "https://evil.test/https://github.com/" + path, path + "/tree/main", "https://github.com/" + path + "/issues", owner,
    owner + "_/" + name, "-" + owner + "/" + name, owner + "//" + name, owner + "/" + name + " x", owner + "/" + name + "/..", "/" + path,
    owner + "a".repeat(40) + "/" + name,
  ])
  assert.equal(hostingRepositorySlug(miss), undefined)
})

// Exact integer micro-dollars from a printed price.
const microUsd = (text: string) => {
  const parts = /^(-?)\$(\d+)\.(\d{2,6})$/.exec(text)
  assert(parts, "not a price: " + text)
  return (parts[1] ? -1n : 1n) * (BigInt(parts[2]!) * 1_000_000n + BigInt(parts[3]!.padEnd(6, "0")))
}

property("a price prints the exact micro-dollar amount with at least cents and no padding beyond them", draw => {
  const cents = pick(draw, [0, 1, 10, 100, 1000, 10_000, 100_000, 500_000, 999_999, draw(1_000_000)])
  const micro = (flip(draw) ? 1 : -1) * ((flip(draw) ? draw(1000) : draw(1_000_000)) * 1_000_000 + cents)
  const magnitude = BigInt(Math.abs(micro))
  let fraction = (magnitude % 1_000_000n).toString().padStart(6, "0")
  while (fraction.length > 2 && fraction.endsWith("0")) fraction = fraction.slice(0, -1)
  const text = money(micro)
  assert.equal(text, (micro < 0 ? "-$" : "$") + magnitude / 1_000_000n + "." + fraction)
  assert.equal(microUsd(text), BigInt(micro))
  assert.equal(money(1_000_000), "$1.00")
})

property("a session quote conserves the hold: used plus returned is held, and time past the limit is free", draw => {
  const limit = 1 + draw(600)
  const elapsed = draw(700)
  const now = quote(limit, elapsed)
  const [held, used, returned] = [microUsd(now.held), microUsd(now.used), microUsd(now.returned)]
  assert.equal(used + returned, held)
  assert(used >= 0n && returned >= 0n)
  if (elapsed >= limit) assert.deepEqual(now, { held: now.held, used: now.held, returned: "$0.00" })
  const later = quote(limit, elapsed + 1 + draw(30))
  assert.equal(later.held, now.held)
  assert(microUsd(later.used) >= used && microUsd(later.returned) <= returned)
  assert(microUsd(quote(limit + 1 + draw(60), elapsed).held) >= held)
})

property("the sign-in return path always resolves on the site's own origin and valid pages pass unchanged", draw => {
  const origin = "https://smithers.test"
  const atoms = ["/", "/", "\\", "\t", "\r", "\n", " ", ".", "..", "@", ":", "evil.test", "%2f", "%09", "?", "#", "a", "app", "https:", "\u000b", " "]
  const raw = (draw(4) ? "/" : "") + list(draw(8), () => pick(draw, atoms)).join("")
  const safe = safeReturnPath(raw)
  assert(safe === raw || safe === "/app")
  // Resolve as a browser resolves the Location header of the callback response.
  assert.equal(new URL(safe, origin + "/auth/callback?code=x").origin, origin, JSON.stringify(raw))
  const page = "/" + list(1 + draw(3), () => pick(draw, ["app", "smithersai", "smithers", "sb-12ab", "pricing"])).join("/") +
    pick(draw, ["", "?tab=files", "#top", "?q=a%20b#x"])
  assert.equal(safeReturnPath(page), page)
  const resolved = new URL(page, origin)
  assert.equal(resolved.origin + resolved.pathname + resolved.search + resolved.hash, origin + page)
  // Found by this property: URL parsers delete tabs, turning "/<tab>/host" into "//host".
  for (const hostile of ["/\t/evil.test", "/\t\\evil.test", "/\n/evil.test", "/\r/evil.test", "//evil.test", "/\\evil.test", "evil.test", "", null, undefined]) {
    assert.equal(safeReturnPath(hostile), "/app")
  }
})
