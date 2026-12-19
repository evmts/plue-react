import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { it } from "vitest"
import { decodeSfs1Manifest, MetadataStore, MetadataStoreMemory, type RepoRole } from "../worker/citc/index.ts"
import { actor, bytes, files, fresh, list, owner, publish, puts, repo, repoId, run, source, store, sync } from "./RepositoryFixture.ts"

type Draw = (limit: number) => number
const seed = Number(process.env.EFFECT_FUZZ_SEED ?? 20261219)
const runs = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? 100)
assert(Number.isSafeInteger(seed) && Number.isSafeInteger(runs) && runs > 0)
function property(name: string, check: (draw: Draw) => Promise<void>) {
  it(name, async () => {
    for (let i = 0; i < runs; i++) {
      let state = Math.imul(seed + i, 0x9e3779b1) >>> 0
      try {
        await check(n => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0
          return Math.floor(state / 2 ** 32 * n)
        })
      } catch (cause) {
        throw new Error("Replay with EFFECT_FUZZ_SEED=" + (seed + i) + " EFFECT_FUZZ_EXECUTIONS=1", { cause })
      }
    }
  })
}
const coin = (d: Draw) => d(2) === 1
const subset = <T>(d: Draw, xs: T[]) => xs.filter(() => coin(d))
const metadata = () => run(Effect.provide(Effect.gen(function* () { return yield* MetadataStore }), MetadataStoreMemory))
const roles: RepoRole[] = ["viewer", "contributor", "maintainer"]

property("an atomic write set changes every namespace together or leaves all values untouched", async d => {
  const m = await metadata()
  const writes = list(2 + d(8), i => ({ namespace: "n" + i, key: "head", valueJson: String(d(100)) }))
  const prior = writes.map(() => coin(d) ? String(d(100)) : undefined)
  for (const [i, w] of writes.entries()) if (prior[i] !== undefined) await run(m.put(w.namespace, w.key, prior[i]!))
  const bad = d(writes.length + 2)
  const checks = writes.map((w, i) => ({ ...w, expectedJson: i === bad ? "wrong" : prior[i] }))
  const accepted = bad >= writes.length
  assert.equal(await run(m.atomic({ checks, writes })), accepted)
  for (const [i, w] of writes.entries()) assert.equal(await run(m.get(w.namespace, w.key)), accepted ? w.valueJson : prior[i])
})

property("delete, insert and conditional updates follow one slot even across repeated deletion", async d => {
  const m = await metadata()
  let value: string | undefined
  for (let i = 0; i < 24; i++) {
    const next = String(i)
    const expected = coin(d) ? value : String(d(i + 1))
    switch (d(3)) {
      case 0:
        await run(m.del("ns", "ref"))
        value = undefined
        break
      case 1:
        assert.equal(await run(m.createIfAbsent("ns", "ref", next)), value === undefined)
        value ??= next
        break
      default:
        assert.equal(await run(m.compareAndSwap("ns", "ref", expected, next)), expected === value)
        if (expected === value) value = next
    }
    assert.equal(await run(m.get("ns", "ref")), value)
  }
})

property("prefix listings keep the latest value for every matching key in code unit order", async d => {
  const m = await metadata()
  const model = new Map<string, string>()
  const prefixes = ["lib/", "lib/a", "library/", "lib/雪"]
  for (let i = 0; i < 30; i++) {
    const key = prefixes[d(4)]! + d(6)
    await run(m.put("repo", key, String(i)))
    model.set(key, String(i))
  }
  const prefix = prefixes[d(4)]!
  assert.deepEqual(await run(m.list("repo", prefix)), [...model.keys()].sort().filter(k => k.startsWith(prefix)).map(k => model.get(k)))
})

property("inventory intersects explicit roles and public visibility with the requested scope", async d => {
  const h = await fresh()
  const ids = list(5, i => "org/r" + i)
  const scope = subset(d, ids)
  const expected = []
  for (const [i, id] of ids.entries()) {
    const visible = coin(d)
    const member = coin(d)
    await run(h.createRepo({ actor, org: "org", name: "r" + i, visibility: visible ? "public" : "private" }))
    if (member) await run(h.grantRole({ actor, repoId: id, targetActor: "bob", role: roles[d(3)]! }))
    if ((visible || member) && scope.includes(id)) expected.push(id)
  }
  assert.deepEqual((await run(h.listRepos("bob", scope))).map(r => r.id).sort(), expected)
})

property("branch write predictions and actual publications agree with the role and stack namespace", async d => {
  const h = await repo()
  const role = roles[d(3)]!
  await run(h.grantRole({ ...owner, targetActor: "bob", role }))
  const ref = ["main", "refs/heads/main", "stacks/bob/" + d(50), "stacks/bobby/demo", "dev/" + d(50)][d(5)]!
  if (ref !== "main") await run(h.commit({ ...publish, delta: [], targetRef: ref }))
  const expected = role === "maintainer" || ref.startsWith("stacks/bob/") || (role === "contributor" && ref.startsWith("dev/"))
  assert.equal((await run(h.resolveRef("bob", repoId, ref))).writable, expected)
  const write = await run(Effect.result(h.commit({ ...publish, actor: "bob", targetRef: ref, delta: [] })))
  assert.equal(Result.isSuccess(write), expected)
  if (Result.isFailure(write)) assert.equal(write.failure._tag, "HubPermissionError")
})

property("a graph of branches answers ancestry by independent parent walks, not creation order", async d => {
  const h = await repo()
  const ids = [(await run(h.resolveRef(actor, repoId, "main"))).commitId]
  const parents = [-1]
  for (let i = 1; i <= 7; i++) {
    const p = d(i)
    parents.push(p)
    ids.push((await run(h.commit({ ...publish, baseCommitId: ids[p]!, targetRef: "r" + i, message: String(i), delta: [] }))).commitId)
  }
  const child = d(ids.length)
  const lineage = new Set<number>()
  for (let p = child; p >= 0; p = parents[p]!) lineage.add(p)
  for (const [i, id] of ids.entries()) assert.equal(await run(h.isAncestor(actor, repoId, id, ids[child]!)), lineage.has(i))
})

property("historical tree reads preserve earlier versions after arbitrary replacements and removals", async d => {
  const h = await repo()
  const byPath = new Map<string, string>()
  const history = []
  for (let i = 0; i < 7; i++) {
    const path = "p" + d(3)
    const sha256 = await run(h.putBlob(actor, bytes(String(i))))
    const remove = coin(d) && byPath.has(path)
    if (remove) byPath.delete(path)
    else byPath.set(path, sha256)
    const c = await run(h.commit({ ...publish, message: String(i), delta: [remove ? { op: "tombstone", path } : { op: "put", path, sha256 }] }))
    history.push({ id: c.commitId, expected: new Map(byPath) })
  }
  for (const { id, expected } of history) {
    assert.deepEqual(new Map((await run(h.getTree(actor, repoId, id))).map(e => [e.path, e.sha256])), expected)
  }
})

property("a stale head guard cannot make a failed candidate the next commit's parent", async d => {
  const h = await repo()
  let head = (await run(h.resolveRef(actor, repoId, "main"))).commitId
  const seen = [head]
  for (let i = 0; i < 6; i++) {
    const expected = seen[d(seen.length)]!
    const out = await run(Effect.result(h.commit({ ...publish, expectedHeadCommitId: expected, message: String(i), delta: [] })))
    if (expected === head) {
      assert(Result.isSuccess(out))
      assert.deepEqual(out.success.parentIds, [head])
      head = out.success.commitId
      seen.push(head)
    } else {
      assert(Result.isFailure(out) && out.failure._tag === "HubConflictError")
    }
    assert.equal((await run(h.resolveRef(actor, repoId, "main"))).commitId, head)
  }
})

property("a clean rebase squashes exactly the draft series over the newer base", async d => {
  const h = await repo()
  const s = await run(h.createStack(owner))
  const paths = list(1 + d(5), i => "draft" + i)
  for (const path of paths) await run(h.commit({ ...publish, targetRef: s.headRef, delta: [{ op: "mkdir", path }] }))
  const base = await run(h.commit({ ...publish, delta: [{ op: "mkdir", path: "upstream" + d(20) }] }))
  const updated = await run(h.rebaseStack({ ...owner, stackId: s.stackId }))
  assert.equal(updated.commitIds.length, 1)
  const c = await run(h.getCommit(actor, repoId, updated.commitIds[0]!))
  assert.deepEqual(c.parentIds, [base.commitId])
  assert.deepEqual((await run(h.getTree(actor, repoId, c.commitId))).map(e => e.path), [...paths, ...(await run(h.getTree(actor, repoId, base.commitId))).map(e => e.path)])
})

property("registered build aliases advance independently by manager and platform", async d => {
  const h = await fresh()
  const model = new Map<string, string>()
  for (let i = 0; i < 7; i++) {
    const manager = coin(d) ? "pnpm" : "bun"
    const arch = coin(d) ? "arm64" : "x64"
    const key = "k" + i
    const entries = (await files(h, 1, key)).map(e => ({ ...e, path: key }))
    await run(h.registerPackageStore({ ...store, key, manager, arch, entries }))
    model.set(manager + ":linux-" + arch, key)
    model.set(manager + ":latest", key)
  }
  for (const [slot, key] of model) {
    const [manager, alias] = slot.split(":")
    const data = await run(h.getPackageStoreSfs1(manager === "bun" ? "bun" : "pnpm", alias))
    assert.equal(decodeSfs1Manifest(data)[0]?.path, key)
  }
})

property("duplicate publication of a package in any entry order preserves its immutable address", async d => {
  const h = await fresh()
  const entries = await files(h, 2 + d(8))
  const record = await run(h.registerPackageStore({ ...store, entries }))
  for (let i = entries.length - 1; i > 0; i--) {
    const j = d(i + 1)
    ;[entries[i], entries[j]] = [entries[j]!, entries[i]!]
  }
  const replay = await run(h.registerPackageStore({ ...store, entries }))
  assert.equal(replay.manifestSha256, record.manifestSha256)
  assert.equal(replay.entryCount, entries.length)
})

property("an incremental mirror requests only the complement of the local readable files", async d => {
  const { peer, entries } = await source(1 + d(7))
  const h = await fresh()
  const local = new Set(subset(d, entries))
  for (const e of local) await run(h.putBlob(actor, await run(peer.getBlob(actor, e.sha256))))
  const reads: string[] = []
  await run(h.syncFromPeer({ ...sync, peer: { ...peer, getBlob: (a, sha) => {
    reads.push(sha)
    return peer.getBlob(a, sha)
  } } }))
  assert.deepEqual(reads.sort(), entries.filter(e => !local.has(e)).map(e => e.sha256).sort())
})

property("mirror replacement drops removed paths and leaves the old revision readable", async d => {
  const { peer, entries, commit } = await source(2 + d(5))
  const h = await fresh()
  await run(h.syncFromPeer({ ...sync, peer }))
  const keep = subset(d, entries.slice(1))
  const delta = entries.filter(e => !keep.includes(e)).map(e => ({ op: "tombstone" as const, path: e.path }))
  const latest = await run(peer.commit({ ...publish, delta }))
  await run(h.syncFromPeer({ ...sync, peer, expectedHeadCommitId: commit.commitId }))
  assert.deepEqual(await run(h.getTree(actor, repoId, latest.commitId)), keep)
  assert.deepEqual(await run(h.getTree(actor, repoId, commit.commitId)), entries)
})

property("a public mirror serves original binary content after synchronization without a peer", async d => {
  const peer = await repo()
  const data = new Uint8Array(list(d(512), () => d(256)))
  const sha256 = await run(peer.putBlob(actor, data))
  await run(peer.commit({ ...publish, delta: [{ op: "put", path: "asset", sha256 }] }))
  const h = await fresh()
  await run(h.syncFromPeer({ ...sync, peer, visibility: "public" }))
  assert.deepEqual(await run(h.getBlob("bob", sha256, [repoId])), data)
})

property("shared data stays readable by a scoped client exactly when a publishing repository is visible", async d => {
  const h = await fresh()
  const entries = await files(h, 1)
  const allowed = []
  let visible = false
  for (let i = 0; i < 3; i++) {
    const id = "team/r" + i
    const readable = coin(d)
    const scoped = coin(d)
    const published = coin(d)
    if (scoped) allowed.push(id)
    await run(h.createRepo({ actor, org: "team", name: "r" + i, visibility: readable ? "public" : "private" }))
    if (published) await run(h.commit({ ...publish, repoId: id, delta: puts(entries) }))
    visible ||= readable && scoped && published
  }
  const got = await run(Effect.result(h.getBlob("bob", entries[0]!.sha256, allowed)))
  assert.equal(Result.isSuccess(got), visible)
  if (Result.isSuccess(got)) assert.deepEqual(got.success, bytes("data0"))
})

property("a prefetched blob remains immutable when callers edit both upload and response buffers", async d => {
  const h = await fresh()
  const data = new Uint8Array(list(1 + d(300), () => d(256)))
  const expected = data.slice()
  const sha = await run(h.putBlob(actor, data))
  data[0] = data[0]! ^ 1
  const batch = await run(h.getBlobsBatch(actor, [sha, sha]))
  batch[0]!.bytes.fill(0)
  assert.deepEqual(batch[1]!.bytes, expected)
  assert.deepEqual(await run(h.getBlob(actor, sha)), expected)
})

property("mount visibility requires scope for every mounted repository even for the owner", async d => {
  const h = await fresh()
  const ids = list(1 + d(4), i => "team/r" + i)
  for (const [i] of ids.entries()) await run(h.createRepo({ actor, org: "team", name: "r" + i }))
  const b = await run(h.createSandbox({ actor, mounts: ids.map(repoId => ({ repoId })) }))
  const allowed = coin(d) ? [...ids].reverse() : subset(d, ids)
  const got = await run(Effect.result(h.getSandbox(actor, b.sandboxId, allowed)))
  assert.equal(Result.isSuccess(got), ids.every(id => allowed.includes(id)))
  if (Result.isFailure(got)) assert.equal(got.failure._tag, "HubPermissionError")
})

property("a generation journal tracks exactly the last accepted complete overlay after delayed autosaves", async d => {
  const h = await repo()
  const { sandboxId } = await run(h.createSandbox({ actor, mounts: [{ repoId }] }))
  let generation = 1
  let paths: string[] = []
  for (let i = 0; i < 7; i++) {
    const expectedGeneration = coin(d) ? generation : d(generation + 2)
    const next = list(d(5), j => "v" + i + "-" + j)
    const out = await run(Effect.result(h.saveOverlay({ actor, sandboxId, expectedGeneration,
      overlay: next.map(path => ({ repoId, op: "mkdir", path })) })))
    assert.equal(Result.isSuccess(out), expectedGeneration === generation)
    if (expectedGeneration === generation) {
      paths = next
      generation++
    }
    const b = await run(h.getSandbox(actor, sandboxId))
    assert.equal(b.generation, generation)
    assert.deepEqual(b.overlay.map(e => e.path), paths)
  }
})

property("independent clean forks follow the latest revision while the parent mount stays pinned", async d => {
  const h = await repo()
  const b = await run(h.createSandbox({ actor, mounts: [{ repoId }] }))
  const ids = []
  for (let i = 0, n = 1 + d(4); i < n; i++) ids.push((await run(h.commit({ ...publish, message: String(i), delta: [] }))).commitId)
  const child = await run(h.forkSandbox({ actor, sourceSandboxId: b.sandboxId, independentRef: true }))
  assert.equal(child.mounts[0]!.baseCommitId, ids.at(-1))
  assert.equal((await run(h.resolveRef(actor, repoId, child.mounts[0]!.ref))).commitId, ids.at(-1))
  assert.deepEqual(await run(h.getSandbox(actor, b.sandboxId)), b)
})

property("an independent dirty fork copies exactly the saved paths and survives later parent writes", async d => {
  const h = await repo()
  const { sandboxId } = await run(h.createSandbox({ actor, mounts: [{ repoId }] }))
  const ops = ["mkdir", "symlink", "tombstone"] as const
  const overlay = list(1 + d(8), i => {
    const op = ops[d(3)]!
    return { op, path: "p" + i, repoId, ...(op === "symlink" ? { target: "doc" + d(9) } : {}) }
  })
  const saved = await run(h.saveOverlay({ actor, sandboxId, overlay }))
  const child = await run(h.forkSandbox({ actor, sourceSandboxId: sandboxId, includeDirty: true,
    independentRef: true, expectedGeneration: saved.generation }))
  await run(h.saveOverlay({ actor, sandboxId, overlay: [] }))
  const read = await run(h.getSandbox(actor, child.sandboxId))
  assert.deepEqual(read.overlay, overlay)
  assert.equal(read.generation, 1)
  assert.notEqual(read.mounts[0]?.ref, saved.mounts[0]?.ref)
})
