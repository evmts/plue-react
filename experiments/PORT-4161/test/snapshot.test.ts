import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { gunzipSync, gzipSync } from "node:zlib"
import { connect } from "../bench/host.ts"
import { git, gitGrep, type Provider, startProvider } from "../bench/provider.ts"
import { type Remote, Snapshot } from "../src/snapshot.ts"

// Real git builds the repositories, serves them, and is the reference for every answer. The snapshot reaches it
// through the package's real GitProxy. Temporary repositories are left for the system to clear.
let repo: string
let first: string
let second: string
let unrelated: string
let provider: Provider
let remote: Remote
let through: (request: Request, branch?: string) => Promise<Response>

const run = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
    }
  }).toString().trim()

const long = Array.from({ length: 3000 }, (_, i) => `const value${i} = compute(${i * 31 % 977})`)

before(async () => {
  repo = mkdtempSync(join(tmpdir(), "snapshot-"))
  run(repo, "init", "--quiet", "--initial-branch=main")
  const put = (path: string, text: string | Uint8Array) => writeFileSync(join(repo, path), text)
  mkdirSync(join(repo, "src/deep/er"), { recursive: true })
  put("README.md", "# Widgets\n\nneedle at the top\n")
  put("src/long.ts", `${long.join("\n")}\n`)
  put("src/deep/er/no-newline.txt", "first\nneedle without a newline")
  put("src/crlf.txt", "one\r\nneedle crlf\r\n")
  put("src/ünï côdé.md", "naïve needle — ünïcode\nNEEDLE É\n")
  put("src/bom.txt", "\ufeffneedle after a mark\n")
  put("src-a.txt", "needle sorts beside a folder\n")
  put("binary.dat", new Uint8Array([110, 0, 101, 101, 100, 108, 101]))
  put("empty", "")
  put("tool.sh", "echo needle needle\n")
  chmodSync(join(repo, "tool.sh"), 0o755)
  symlinkSync("README.md", join(repo, "link-needle"))
  put("gone.txt", "needle soon deleted\n")
  run(repo, "add", "-A")
  run(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},module`)
  run(repo, "commit", "--quiet", "-m", "first")
  first = run(repo, "rev-parse", "HEAD")
  put("src/long.ts", `${long.with(1500, "const needle = 1").join("\n")}\n`)
  renameSync(join(repo, "tool.sh"), join(repo, "moved.sh"))
  unlinkSync(join(repo, "gone.txt"))
  put("new.txt", "a new needle\n")
  put("big.txt", `needle in a big file\n${"x".repeat(5000)}\n`)
  run(repo, "add", "-A")
  run(repo, "commit", "--quiet", "-m", "second")
  second = run(repo, "rev-parse", "HEAD")
  run(repo, "checkout", "--quiet", "--orphan", "other")
  put("only.txt", "another history, needle\n")
  run(repo, "add", "-A")
  run(repo, "commit", "--quiet", "-m", "unrelated")
  unrelated = run(repo, "rev-parse", "HEAD")
  // Real servers hold packs with deltas in them.
  run(repo, "gc", "--quiet")
  provider = await startProvider(join(repo, ".git"))
  const host = await connect(provider.origin)
  remote = host.remote
  through = host.proxy
})
after(() => provider.close())

const same = (snapshot: Snapshot, commit: string) => {
  assert.equal(snapshot.commit, commit)
  const rows = git(repo, "ls-tree", "-r", "-z", commit).toString().split("\0").slice(0, -1)
    .filter((row) => !row.startsWith("160000"))
  assert.deepEqual(snapshot.files.map(({ id, mode, path }) => `${mode} blob ${id}\t${path}`), rows)
  for (const { id, path } of snapshot.files) {
    assert.ok(git(repo, "cat-file", "blob", id).equals(snapshot.read(path)!), path)
  }
  for (
    const [query, flags] of [
      [{ pattern: "needle" }, ["-F"]],
      [{ pattern: "needle", ignoreCase: true }, ["-F", "-i"]],
      [{ pattern: "ünï" }, ["-F"]],
      [{ pattern: "value1[0-9]+ = \\w+\\(1" , regex: true }, ["-P"]],
      [{ pattern: "^needle", regex: true }, ["-P"]],
      [{ pattern: "(a+)[*" }, ["-F"]],
      [{ pattern: "absent" }, ["-F"]]
    ] as const
  ) assert.deepEqual(snapshot.search(query).matches, gitGrep(repo, commit, query.pattern, flags), query.pattern)
}

test("a snapshot has git's files, bytes and search results", async () => {
  same(await Snapshot.clone(remote, first), first)
  same(await Snapshot.clone(remote, second), second)
})

test("an update equals a fresh clone and transfers less", async () => {
  const old = await Snapshot.clone(remote, first)
  const moved = await old.update(remote, second)
  same(moved, second)
  same(old, first)
  const whole = await Snapshot.clone(remote, second)
  assert.ok(moved.packBytes * 5 < whole.packBytes, `${moved.packBytes} against ${whole.packBytes}`)
  same(await moved.update(remote, first), first)
  assert.equal(await moved.update(remote, second), moved)
})

test("a history the server rewrote still updates", async () => {
  const old = await Snapshot.clone(remote, first)
  same(await old.update(remote, unrelated), unrelated)
  // This server has never heard of the held commit.
  const elsewhere = mkdtempSync(join(tmpdir(), "snapshot-"))
  run(elsewhere, "init", "--quiet", "--bare")
  run(elsewhere, "fetch", "--quiet", "--depth=1", repo, "other")
  const other = await startProvider(elsewhere)
  try {
    same(await old.update((await connect(other.origin)).remote, unrelated), unrelated)
  } finally {
    other.close()
  }
})

test("a limit keeps the first matches and says there were more", async () => {
  const snapshot = await Snapshot.clone(remote, second)
  const all = snapshot.search({ pattern: "needle" })
  assert.equal(all.truncated, false)
  for (let maxMatches = 1; maxMatches <= all.matches.length; maxMatches++) {
    const some = snapshot.search({ pattern: "needle", maxMatches })
    assert.deepEqual(some.matches, all.matches.slice(0, maxMatches))
    assert.equal(some.truncated, maxMatches < all.matches.length)
  }
})

test("files over the limit are named, never silently unsearched", async () => {
  const snapshot = await Snapshot.clone(remote, second, { blobLimit: 4000 })
  assert.deepEqual(snapshot.omitted, ["big.txt", "src/long.ts"])
  assert.deepEqual(snapshot.search({ pattern: "in a big file" }), {
    matches: [],
    truncated: false,
    unsearched: ["big.txt", "src/long.ts"]
  })
  assert.throws(() => snapshot.read("big.txt"), { code: "too_large" })
  assert.equal(snapshot.read("nowhere"), undefined)
  const loaded = await Snapshot.load(await snapshot.save())
  assert.deepEqual(loaded.omitted, snapshot.omitted)
  const back = await snapshot.update(remote, first, { blobLimit: 4000 })
  assert.deepEqual(back.omitted, ["src/long.ts"])
  assert.ok(back.search({ pattern: "soon deleted" }).matches.length === 1)
})

test("a saved snapshot reads back, and a damaged one fails", async () => {
  const snapshot = await Snapshot.clone(remote, second)
  const saved = await snapshot.save()
  same(await Snapshot.load(saved), second)
  for (let i = 0; i < 40; i++) {
    const damaged = saved.slice()
    damaged[Math.floor(saved.length * i / 40) + 10]! ^= 64
    await assert.rejects(Snapshot.load(damaged), { code: "corrupt" }, `byte ${i}`)
  }
  await assert.rejects(Snapshot.load(saved.subarray(0, 100)), { code: "corrupt" })
  // Past gzip's own checksum, the object ids still catch a changed file.
  const plain = gunzipSync(saved)
  const at = plain.indexOf("needle at the top")
  assert.ok(at > 0)
  plain[at] = 78
  await assert.rejects(Snapshot.load(gzipSync(plain)), { code: "corrupt" })
})

/** The remote with its pack response rewritten. */
const altering = (change: (body: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>): Remote => ({
  url: remote.url,
  fetch: async (url, init) => {
    const response = await through(new Request(url, init))
    if (init.method !== "POST") return response
    return new Response(change(new Uint8Array(await response.arrayBuffer())), { status: response.status })
  }
})

test("an altered or cut answer never becomes a wrong snapshot", async () => {
  let size = 0
  await Snapshot.clone(altering((body) => (size = body.length, body)), second)
  let failed = 0
  const tries = 300
  for (let i = 0; i < tries; i++) {
    const at = Math.floor(size * i / tries)
    const damaged = altering((body) => {
      body[at]! ^= 1 << (i % 8)
      return body
    })
    try {
      same(await Snapshot.clone(damaged, second), second)
    } catch (error) {
      assert.equal((error as Error).name, "SnapshotError", `byte ${at}: ${error}`)
      failed++
    }
  }
  // Bytes outside the pack, such as progress text, may change harmlessly.
  assert.ok(failed > tries * 0.9, `${failed} of ${tries} failed`)
  for (const part of [0, 0.01, 0.5, 0.99]) {
    const cut = altering((body) => body.slice(0, Math.floor(body.length * part)))
    await assert.rejects(Snapshot.clone(cut, second), { name: "SnapshotError" })
  }
})

test("a valid pack of another commit is refused", async () => {
  const swapped: Remote = {
    url: remote.url,
    fetch: (url, init) =>
      remote.fetch(url, {
        ...init,
        ...(typeof init.body === "string" ? { body: init.body.replace(second, first) } : {})
      })
  }
  await assert.rejects(Snapshot.clone(swapped, second), { code: "corrupt" })
})

test("failures are typed, and a failed update keeps the old snapshot", async () => {
  const held = await Snapshot.clone(remote, first)
  provider.refuse(503)
  await assert.rejects(held.update(remote, second), { code: "refused", status: 503 })
  await assert.rejects(Snapshot.clone(remote, second), { code: "refused", status: 503 })
  provider.refuse(undefined)
  same(held, first)
  await assert.rejects(Snapshot.clone(remote, "2".repeat(40)), { name: "SnapshotError" })
  await assert.rejects(Snapshot.clone(remote, "main"), { code: "invalid_argument" })
  await assert.rejects(Snapshot.clone(remote, second, { maxPackBytes: 1000 }), { code: "too_large" })
  await assert.rejects(Snapshot.clone(remote, second, { maxTotalBytes: 10_000 }), { code: "too_large" })
  const answering = (response: () => Response): Remote => ({ url: remote.url, fetch: async () => response() })
  await assert.rejects(Snapshot.clone(answering(() => new Response("<html>")), second), { code: "invalid_response" })
  await assert.rejects(
    Snapshot.clone(answering(() => new Response("0000")), second),
    { code: "unsupported" }
  )
  await assert.rejects(
    Snapshot.clone(answering(() => new Response(null, { status: 302, headers: { location: "/" } })), second),
    { code: "refused", status: 302 }
  )
  for (const pattern of ["", "two\nlines"]) {
    assert.throws(() => held.search({ pattern }), { code: "invalid_argument" })
  }
  assert.throws(() => held.search({ pattern: "(", regex: true }), { code: "invalid_argument" })
})

test("today's one-branch proxy cannot serve a snapshot", async () => {
  // Recorded as a limit: a scoped (ephemeral branch) remote needs a change in GitProxy first.
  const scoped: Remote = { url: remote.url, fetch: (url, init) => through(new Request(url, init), "main") }
  const discovery = await scoped.fetch(`${remote.url}/info/refs?service=git-upload-pack`, {})
  assert.equal(discovery.status, 200)
  await assert.rejects(Snapshot.clone(scoped, second), { code: "unsupported" })
  const held = await Snapshot.clone(remote, first)
  await assert.rejects(held.update(scoped, second), { code: "refused", status: 403 })
})
