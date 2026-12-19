// Real loopback clients, production router, SQLite and disk objects. Each journey
// starts with a separately provisioned repository, including when run shuffled.
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { signUserToken } from "../worker/Auth.ts"
import { decodeSfs1Manifest, type CommitRecord, type SandboxRecord, type StackRecord, type TreeEntry } from "../worker/citc/index.ts"

let server: Awaited<ReturnType<typeof startLocalServer>>
let root: string
let owner: string
let reader: string
let next = 0
let repoId: string
let repo: string
let initial: string
const names = Array.from({ length: 21 }, (_, i) => "team/project" + i)
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sh-history-"))
  const sessionSecret = "repository-journey-local-synthetic-" + process.pid
  server = await startLocalServer({
    host: "127.0.0.1", port: 0, dataDir: root, publicApprovedRepositories: names.join(","),
    repositoryProvisioners: "will", auth: { sessionSecret, allowDevLogin: true, maintainerLogins: new Set(["will"]) },
  })
  const cookie = async (login: string, role: "maintainer" | "user") =>
    "smithers_sh_session=" + await Effect.runPromise(signUserToken({ id: "gh:" + login, login, role, avatarUrl: "" }, sessionSecret))
  owner = await cookie("will", "maintainer")
  reader = await cookie("sam", "user")
})
afterAll(async () => {
  await server?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

function request(path: string, body?: unknown, cookie = owner) {
  const raw = typeof body === "string"
  return fetch(server.url + "/api/hub/v1/" + path, {
    method: body === undefined ? "GET" : raw || path.endsWith("/overlay") ? "PUT" : "POST",
    headers: { cookie, origin: server.url, "content-type": raw ? "application/octet-stream" : "application/json" },
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  })
}
async function json<T>(response: Promise<Response>, status = 200): Promise<T> {
  const res = await response
  const text = await res.text()
  expect(res.status, text.slice(0, 240)).toBe(status)
  return JSON.parse(text)
}
const head = async (ref = "trunk") => (await json<{ commitId: string }>(request(repo + "refs/" + ref))).commitId
const tree = async (id: string) => (await json<{ entries: TreeEntry[] }>(request(repo + "commits/" + id + "/tree.json", undefined, reader))).entries
const file = async (path: string, content: string) => ({
  op: "put", path, sha256: (await json<{ sha256: string }>(request("blobs/auto", content), 201)).sha256,
})
const commit = (targetRef: string, delta: unknown[], options = {}) =>
  json<CommitRecord>(request(repo + "commits", { targetRef, delta, message: "publish " + targetRef, ...options }), 201)
const stack = (baseRef = "trunk") => json<StackRecord>(request(repo + "stacks", { baseRef, name: "review" }), 201)
const action = (s: StackRecord, op: "land" | "rebase") => request(repo + "stacks/" + s.stackId + "/" + op, {})
const box = (mounts = [{ repoId }], cookie = owner) => json<SandboxRecord>(request("sandboxes", { mounts }, cookie), 201)
const read = (id: string) => json<SandboxRecord>(request("sandboxes/" + id))
const save = (b: SandboxRecord, overlay: unknown[], extra = {}) =>
  request("sandboxes/" + b.sandboxId + "/overlay", { overlay, expectedGeneration: b.generation, ...extra })
const main = () => read("main-" + repoId.replace("/", "-"))
const provision = (name: string, defaultBranch = "trunk") => json<{ defaultBranch: string }>(
  request("repos", { org: "team", name, defaultBranch }), 201,
)
beforeEach(async () => {
  repoId = names[++next]!
  repo = "repos/" + repoId + "/"
  await provision("project" + next)
  initial = await head()
})

it("reopening provisioning preserves a renamed default branch and the published shared workspace", async () => {
  const change = await commit("trunk", [await file("notes", "public")])
  expect((await provision("project" + next, "main")).defaultBranch).toBe("trunk")
  expect((await main()).mounts).toMatchObject([{ ref: "trunk", writable: false, baseCommitId: change.commitId }])
  expect(await head()).toBe(change.commitId)
})

it("two editors publish from one head and only the winner reaches the shared mount", async () => {
  const race = await Promise.all(["red", "blue"].map(async name => request(repo + "commits", {
    message: name, targetRef: "trunk", expectedHeadCommitId: initial, delta: [await file(name, name)],
  })))
  expect(race.map(r => r.status).sort()).toEqual([201, 409])
  const winner: CommitRecord = await race.find(r => r.ok)!.json()
  expect(await head()).toBe(winner.commitId)
  expect((await main()).mounts[0]?.baseCommitId).toBe(winner.commitId)
  expect((await tree(winner.commitId)).map(e => e.path)).toEqual([winner.message])
})

it("a client refreshes its stale base and retries without erasing a teammate's work", async () => {
  const first = await commit("trunk", [await file("first", "1")])
  const delta = [await file("next", "2")]
  await json(request(repo + "commits", { baseCommitId: initial, delta, targetRef: "trunk", message: "stale" }), 409)
  const retry = await commit("trunk", delta, { baseCommitId: await head() })
  expect(retry.parentIds).toEqual([first.commitId])
  expect((await tree(retry.commitId)).map(e => e.path)).toEqual(["first", "next"])
})

it("a release branch cut from history restores the earlier bytes after a directory deletion", async () => {
  const old = await commit("trunk", [await file("src/original", "old")])
  const tip = await commit("trunk", [{ op: "tombstone", path: "src" }])
  const branch = await commit("release/v1", [await file("VERSION", "v1")], { baseCommitId: old.commitId })
  expect(await head("release%2Fv1")).toBe(branch.commitId)
  expect((await tree(branch.commitId)).map(e => e.path).sort()).toEqual(["VERSION", "src", "src/original"])
  expect(await tree(tip.commitId)).toEqual([])
})

it("a reader checks out an executable and a relative link from the binary tree and verifies the payload", async () => {
  const script = await file("bin/工具", "#!sh\necho ✓")
  const c = await commit("trunk", [{ ...script, size: 1, mode: 0o100755 }, { op: "symlink", path: "start", target: script.path }])
  const bytes = await request(repo + "commits/" + c.commitId + "/tree.sfs1", undefined, reader)
  const entries = decodeSfs1Manifest(new Uint8Array(await bytes.arrayBuffer()))
  expect(entries).toEqual(await tree(c.commitId))
  expect(entries[1]).toMatchObject({ mode: 0o100755, size: Buffer.byteLength("#!sh\necho ✓") })
  expect(entries[2]?.target).toBe(script.path)
  expect(await (await request("blobs/" + entries[1]!.sha256, undefined, reader)).text()).toBe("#!sh\necho ✓")
})

it("a verified import rejects a stale checkout then accepts precisely the reviewed tree", async () => {
  const delta = [await file("README", "reviewed")]
  const candidate = await commit("preview", delta, { baseCommitId: initial })
  const publish = (expectedGitTreeOid: string) => request(repo + "commits/verified-tree", {
    targetRef: "trunk", expectedHeadCommitId: initial, message: "import", expectedGitTreeOid, delta,
  })
  const failure = await json<{ code: string }>(publish("0".repeat(40)), 400)
  expect(failure.code).toBe("verified_tree_candidate_rejected")
  expect(await head()).toBe(initial)
  const done = await json<CommitRecord>(publish(candidate.gitTreeOid), 201)
  expect(done.gitTreeOid).toBe(candidate.gitTreeOid)
  expect((await main()).mounts[0]?.baseCommitId).toBe(done.commitId)
})

it("a sibling prefetch keeps duplicate requests and empty content in the requested wire order", async () => {
  const data = ["Ω", "", "last"]
  const files = await Promise.all(data.map((s, i) => file(String(i), s)))
  await commit("trunk", files)
  const order = [2, 1, 0, 2]
  const reply = await request("blobs/batch", { sha256s: order.map(i => files[i]!.sha256) }, reader)
  const buf = Buffer.from(await reply.arrayBuffer())
  expect(buf.subarray(0, 4).toString()).toBe("BCH1")
  expect(buf.readUInt32LE(4)).toBe(order.length)
  let at = 8
  for (const i of order) {
    expect(buf.subarray(at, at + 64).toString()).toBe(files[i]!.sha256)
    const len = buf.readUInt32LE(at + 64)
    at += 68
    expect(buf.subarray(at, at + len).toString()).toBe(data[i])
    at += len
  }
  expect(at).toBe(buf.length)
})

it("an interrupted upload can be retried under its promised address before publication", async () => {
  const good = { path: "copy", op: "put", sha256: createHash("sha256").update("complete").digest("hex") }
  const path = "blobs/" + good.sha256
  await json(request(path, "comple"), 500)
  await json(request(path, "complete"), 201)
  await commit("trunk", [good])
  expect(await (await request(path, undefined, reader)).text()).toBe("complete")
})

it("a stack cannot land over a moving base and can still be reviewed after refusal", async () => {
  const s = await stack()
  const work = await commit(s.headRef, [await file("draft", "draft")])
  const other = await commit("trunk", [await file("urgent", "hotfix")])
  expect((await json<{ error: string }>(action(s, "land"), 409)).error).toContain("rebase")
  expect(await head()).toBe(other.commitId)
  expect(await head(s.headRef)).toBe(work.commitId)
})

it("a failed rebase identifies the conflicting file and leaves both versions retrievable", async () => {
  await commit("trunk", [await file("shared", "v1")])
  const s = await stack()
  const left = await commit(s.headRef, [await file("shared", "v2")])
  const right = await commit("trunk", [await file("shared", "v3")])
  const error = await json<{ error: string }>(action(s, "rebase"), 409)
  expect(error.error).toContain("shared")
  expect([await head(s.headRef), await head()]).toEqual([left.commitId, right.commitId])
})

it("a reviewer can refresh a multi-commit stack without creating a synthetic rebase", async () => {
  const s = await stack()
  const a = await commit(s.headRef, [await file("a", "1")])
  const b = await commit(s.headRef, [await file("b", "2")])
  const same = await json<StackRecord>(action(s, "rebase"))
  expect(same.commitIds).toEqual([a.commitId, b.commitId])
  expect(await head(s.headRef)).toBe(b.commitId)
  expect((await json<CommitRecord>(request(repo + "commits/" + b.commitId))).parentIds).toEqual([a.commitId])
})

it("landing a child review updates the parent branch alone until the parent is approved", async () => {
  const parent = await stack()
  await commit(parent.headRef, [await file("parent", "base")])
  const child = await stack(parent.headRef)
  await commit(child.headRef, [await file("child", "addition")])
  const first = await json<CommitRecord>(action(child, "land"))
  expect(await head(parent.headRef)).toBe(first.commitId)
  expect(await head()).toBe(initial)
  const done = await json<CommitRecord>(action(parent, "land"))
  expect((await tree(done.commitId)).map(e => e.path)).toEqual(["child", "parent"])
  expect(done.parentIds).toEqual([initial])
})

it("a lost landing reply cannot cause a second publication or reopen a closed stack", async () => {
  const s = await stack()
  await commit(s.headRef, [await file("once", "once")])
  await json(action(s, "land"))
  const published = await main()
  await json(action(s, "land"), 409)
  await json(action(s, "rebase"), 409)
  expect(await main()).toEqual(published)
  expect(await head()).toBe(published.mounts[0]?.baseCommitId)
})

it("a reader mounts a read-only release then edits an independent fork from its pinned revision", async () => {
  const b = await box([{ repoId }], reader)
  expect(b.mounts[0]?.writable).toBe(false)
  const newer = await commit("trunk", [await file("new", "later")])
  const fork = await json<SandboxRecord>(request("sandboxes/" + b.sandboxId + "/fork", {}, reader), 201)
  const mount = fork.mounts[0]!
  expect(mount).toMatchObject({ writable: true, baseCommitId: initial })
  const edit = await json<CommitRecord>(request(repo + "commits", {
    targetRef: mount.ref, delta: [{ op: "mkdir", path: "draft" }], message: "from release",
  }, reader), 201)
  expect(edit.parentIds).toEqual([initial])
  expect(await head()).toBe(newer.commitId)
})

it("overlapping autosaves leave one complete overlay and the loser can refresh and append", async () => {
  const b = await box()
  const edits = ["left", "right"].map(path => ({ repoId, path, op: "mkdir" }))
  const replies = await Promise.all(edits.map(edit => save(b, [edit])))
  expect(replies.map(r => r.status).sort()).toEqual([200, 409])
  const winner = await read(b.sandboxId)
  expect(winner.overlay).toEqual([edits[replies.findIndex(r => r.ok)]])
  await json(save(winner, edits))
  expect(await read(b.sandboxId)).toMatchObject({ generation: 3, overlay: edits })
})

it("reconnecting a client recovers canonical paths and actual uploaded sizes across mixed edits", async () => {
  const b = await box()
  const f = await file("/é/", "雪")
  await json(save(b, [
    { ...f, repoId, sha256: f.sha256.toUpperCase(), size: 900 },
    { repoId, op: "symlink", path: "current", target: "é" },
    { repoId, op: "tombstone", path: "gone" },
  ]))
  expect((await read(b.sandboxId)).overlay).toEqual([
    { ...f, repoId, path: "é", size: 3 },
    { repoId, op: "symlink", path: "current", target: "é" },
    { repoId, op: "tombstone", path: "gone" },
  ])
})

it("a bad trailing path rolls back a whole save and permits retry with the original generation", async () => {
  const b = await box()
  const edit = { repoId, path: "good", op: "mkdir" }
  await json(save(b, [edit, { ...edit, path: "a//b" }]), 400)
  expect(await read(b.sandboxId)).toEqual(b)
  await json(save(b, [edit]))
  expect((await read(b.sandboxId)).overlay).toEqual([edit])
})

it("a two-repository workspace must clear pending edits before removing their mount", async () => {
  await provision("project0")
  const other = names[0]!
  const b = await box([{ repoId }, { repoId: other }])
  const edits = [repoId, other].map(repoId => ({ repoId, op: "mkdir", path: "src" }))
  const saved = await json<SandboxRecord>(save(b, edits))
  const single = { mounts: b.mounts.slice(0, 1) }
  await json(save(saved, edits, single), 400)
  expect(await read(b.sandboxId)).toEqual(saved)
  await json(save(saved, edits.slice(0, 1), single))
  expect(await read(b.sandboxId)).toMatchObject({ ...single, overlay: [edits[0]] })
})

it("a workspace fork retains its own copy of the draft when the parent discards it", async () => {
  const b = await box()
  const saved = await json<SandboxRecord>(save(b, [{ repoId, op: "mkdir", path: "scratch" }]))
  const fork = await json<SandboxRecord>(request("sandboxes/" + b.sandboxId + "/fork", {}), 201)
  expect(fork).toMatchObject({ parentSandboxId: b.sandboxId, generation: 1, overlay: saved.overlay })
  await json(save(saved, []))
  expect((await read(fork.sandboxId)).overlay).toEqual(saved.overlay)
})

it("two clients claiming one workspace name cannot replace a saved draft on retry", async () => {
  const b = await box()
  const edited = await json<SandboxRecord>(save(b, [{ repoId, path: "draft", op: "mkdir" }]))
  await json(request("sandboxes", { sandboxId: b.sandboxId, mounts: [] }), 409)
  expect(await read(b.sandboxId)).toEqual(edited)
})
