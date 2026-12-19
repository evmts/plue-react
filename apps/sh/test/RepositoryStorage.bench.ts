import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { it } from "vitest"
import { decodeSfs1Manifest, MetadataStore, MetadataStoreMemory } from "../worker/citc/index.ts"
import { actor, bytes, files, fresh, list, owner, publish, puts, repo, repoId, run, source, store, sync } from "./RepositoryFixture.ts"

// Reset growing stores inside the workload so
// iterations cannot inherit earlier commits or closed reviews. The warm
 // replica workload deliberately reuses a fully populated mirror.
function workload<F, R>(name: string, setup: () => Promise<F>, execute: (fixture: F) => Promise<R>,
  check: (result: R, fixture: F) => void | Promise<void>) {
  it(name, async ({ bench }) => {
    const fixture = await setup()
    let result = await execute(fixture)
    await check(result, fixture)
    const { latency } = await bench(name, async () => { result = await execute(fixture) })
      .run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    await check(result, fixture)
  })
}
const empty = async () => undefined
const revision = () => source(120)
const parallel = <T>(n: number, op: (i: number) => Promise<T>) => Promise.all(list(n, op))

workload("replica • cold materialization of 120 remote files", revision, async ({ peer }) => {
  const h = await fresh()
  const record = await run(h.syncFromPeer({ ...sync, peer }))
  return { h, record }
}, async ({ h, record }, { commit, entries }) => {
  assert.deepEqual(record, commit)
  assert.deepEqual((await run(h.getTree(actor, repoId, commit.commitId))).map(e => e.sha256).sort(), entries.map(e => e.sha256).sort())
  assert.deepEqual(await run(h.getBlob(actor, entries[110]!.sha256)), bytes("data110"))
})

workload("replica • revalidate a fully cached tree without transferring data", async () => {
  const { peer, commit } = await revision()
  const h = await fresh()
  await run(h.syncFromPeer({ ...sync, peer }))
  return { h, commit, peer: { ...peer, getBlob: () => Effect.die("unexpected download") } }
}, ({ h, peer, commit }) => run(h.syncFromPeer({ ...sync, peer, expectedHeadCommitId: commit.commitId })),
(record, { commit }) => assert.deepEqual(record, commit))

workload("prefetch • a full 128-object window in reverse order", () => source(128),
({ peer, entries }) => run(peer.getBlobsBatch("bob", entries.map(e => e.sha256).reverse())),
batch => {
  assert.equal(batch.length, 128)
  batch.forEach((item, i) => assert.deepEqual(item.bytes, bytes("data" + (127 - i))))
})

workload("content • admit a 1 MiB binary upload and record Git metadata", async () => {
  const data = new Uint8Array(1024 * 1024).fill(77)
  return data
}, async data => {
  const h = await fresh()
  return { h, sha: await run(h.putBlob(actor, data)) }
}, async ({ h, sha }, data) => assert.deepEqual(await run(h.getBlob(actor, sha)), data))

workload("content • coalesce 100 uploaders on a common object", empty, async () => {
  const h = await fresh()
  const ids = await parallel(100, i => run(h.putBlob("dev" + i, bytes("common"))))
  return { h, ids }
}, async ({ h, ids }) => {
  assert.equal(new Set(ids).size, 1)
  for (const i of [0, 49, 99]) assert.deepEqual(await run(h.getBlob("dev" + i, ids[0]!)), bytes("common"))
})

workload("cache • index a 200-file package and publish all its artifacts", empty, async () => {
  const h = await fresh()
  const entries = await files(h, 200)
  const index = await run(h.registerPackageStore({ ...store, entries }))
  return { h, index }
}, async ({ h, index }) => {
  assert.equal(index.entryCount, 200)
  assert.deepEqual(await run(h.getBlob("bob", index.manifestSha256)), await run(h.getPackageStoreSfs1("pnpm", "linux-x64")))
})

workload("cache • restore 60 pinned package manifests by build key", async () => {
  const h = await fresh()
  for (let i = 0; i < 60; i++) await run(h.registerPackageStore({ ...store, key: String(i), entries: await files(h, 1, i + "-") }))
  return h
}, h => parallel(60, i => run(h.getPackageStoreSfs1("pnpm", String(i)))),
async (records, h) => {
  assert.equal(new Set(records.map(r => decodeSfs1Manifest(r)[0]!.sha256)).size, 60)
  assert.deepEqual(records[59], await run(h.getPackageStoreSfs1("pnpm")))
})

workload("history • walk 180 ancestors for a fast-forward decision", async () => {
  const h = await repo()
  const root = (await run(h.resolveRef(actor, repoId, "main"))).commitId
  let tip = root
  for (let i = 0; i < 180; i++) tip = (await run(h.commit({ ...publish, message: String(i), delta: [] }))).commitId
  return { h, root, tip }
}, ({ h, root, tip }) => run(h.isAncestor(actor, repoId, root, tip)), value => assert.equal(value, true))

workload("history • reject 120 outdated editors before applying their deltas", revision,
({ peer, entries, commit }) => parallel(120, () => run(Effect.result(peer.commit({
  ...publish, expectedHeadCommitId: commit.parentIds[0]!, delta: puts(entries),
})))),
results => assert(results.every(r => Result.isFailure(r) && r.failure._tag === "HubConflictError")))

workload("history • publish a small edit over a tracked 120-file tree", empty, async () => {
  const { peer, commit } = await revision()
  const next = await run(peer.commit({ ...publish, delta: [{ op: "tombstone", path: "file42" }] }))
  return { peer, commit, next }
}, async ({ peer, commit, next }) => {
  assert.deepEqual(next.parentIds, [commit.commitId])
  const tree = await run(peer.getTree(actor, repoId, next.commitId))
  assert.equal(tree.length, 119)
  assert(!tree.some(e => e.path === "file42"))
})

workload("reviews • open 80 independent stacks on one root", empty, async () => {
  const h = await repo()
  return parallel(80, i => run(h.createStack({ ...owner, name: "review" + i })))
}, stacks => {
  assert.equal(new Set(stacks.map(s => s.headRef)).size, 80)
  assert.equal(new Set(stacks.map(s => s.baseCommitId)).size, 1)
  assert(stacks.every(s => s.status === "open"))
})

const dirs = (prefix: string) => list(80, i => ({ op: "mkdir" as const, path: prefix + i }))
workload("reviews • rebase two independent directory sets and land the review", empty, async () => {
  const h = await repo()
  const stack = await run(h.createStack(owner))
  const review = { ...owner, stackId: stack.stackId }
  await run(h.commit({ ...publish, targetRef: stack.headRef, delta: dirs("left") }))
  const current = await run(h.commit({ ...publish, delta: dirs("right") }))
  await run(h.rebaseStack(review))
  return { h, current, landed: await run(h.landStack(review)) }
}, async ({ h, current, landed }) => {
  assert.deepEqual(landed.parentIds, [current.commitId])
  assert.deepEqual((await run(h.getTree(actor, repoId, landed.commitId))).map(e => e.path).sort(), [...dirs("left"), ...dirs("right")].map(e => e.path).sort())
})

workload("inventory • filter 240 mixed repositories under a partial scope", async () => {
  const h = await fresh()
  const ids = await parallel(240, i => run(h.createRepo({ actor, org: "team", name: "r" + i, visibility: i % 2 ? "private" : "public" })))
  return { h, scope: ids.filter((_, i) => i % 3 === 0).map(r => r.id) }
}, ({ h, scope }) => run(h.listRepos("guest", scope)),
records => assert.deepEqual(records.map(r => r.name).sort(), list(40, i => "r" + i * 6).sort()))

workload("refs • resolve 150 branches after a role change", async () => {
  const h = await repo()
  await parallel(150, i => run(h.commit({ ...publish, targetRef: "dev/" + i, delta: [] })))
  await run(h.grantRole({ ...owner, targetActor: "bob", role: "contributor" }))
  return h
}, h => parallel(150, i => run(h.resolveRef("bob", repoId, "dev/" + i))),
refs => assert(refs.every((r, i) => r.ref === "dev/" + i && r.role === "contributor" && r.writable)))

async function workspace(n: number) {
  const h = await fresh()
  const repos = await parallel(n, i => run(h.createRepo({ actor, org: "team", name: "r" + i })))
  return { h, mounts: repos.map(r => ({ repoId: r.id })) }
}

workload("mounts • check every repository on 30 opens of a 25-mount workspace", async () => {
  const { h, mounts } = await workspace(25)
  return { h, box: await run(h.createSandbox({ actor, mounts })) }
}, ({ h, box }) => parallel(30, () => run(h.getSandbox(actor, box.sandboxId))),
(rows, { box }) => rows.forEach(r => assert.deepEqual(r, box)))

workload("mounts • atomically branch a 25-repository workspace", empty, async () => {
  const { h, mounts } = await workspace(25)
  const parent = await run(h.createSandbox({ actor, mounts }))
  const child = await run(h.forkSandbox({ actor, sourceSandboxId: parent.sandboxId, independentRef: true }))
  return { h, parent, child }
}, async ({ h, parent, child }) => {
  assert.equal(child.mounts.length, 25)
  for (const [i, m] of child.mounts.entries()) {
    assert.notEqual(m.ref, parent.mounts[i]!.ref)
    assert.equal((await run(h.resolveRef(actor, m.repoId, m.ref))).commitId, parent.mounts[i]!.baseCommitId)
  }
})

async function editor() {
  const h = await repo()
  const { sandboxId } = await run(h.createSandbox({ actor, mounts: [{ repoId }] }))
  return { h, sandboxId }
}

workload("overlay • flush a 400-entry mixed working tree", empty, async () => {
  const { h, sandboxId } = await editor()
  const data = puts(await files(h, 80)).map(e => ({ ...e, repoId }))
  const edits = list(320, i => ({ repoId, path: "old/" + i, op: "tombstone" as const }))
  return run(h.saveOverlay({ actor, sandboxId, overlay: [...data, ...edits] }))
}, b => {
  assert.equal(b.generation, 2)
  assert.equal(b.overlay.length, 400)
  assert.equal(b.overlay[79]!.size, 6)
  assert.equal(b.overlay.at(-1)!.path, "old/319")
})

workload("overlay • serialize 100 optimistic autosaves to the same workspace", empty, async () => {
  const { h, sandboxId } = await editor()
  for (let i = 1; i <= 100; i++) await run(h.saveOverlay({ actor, sandboxId, expectedGeneration: i, overlay: [{ repoId, path: "v" + i, op: "mkdir" }] }))
  return run(h.getSandbox(actor, sandboxId))
}, b => {
  assert.equal(b.generation, 101)
  assert.deepEqual(b.overlay, [{ repoId, path: "v100", op: "mkdir" }])
})

workload("metadata • publish 500 guarded pairs of ref and mount records", empty, async () => {
  const m = await run(Effect.provide(Effect.gen(function* () { return yield* MetadataStore }), MetadataStoreMemory))
  const checks = list(500, i => ["ref", "mount"].map(namespace => ({ namespace, key: String(i), expectedJson: undefined }))).flat()
  const writes = checks.map(c => ({ ...c, valueJson: c.key }))
  const ok = await run(m.atomic({ checks, writes }))
  return { m, ok }
}, async ({ m, ok }) => {
  assert(ok)
  for (const ns of ["mount", "ref"]) assert.deepEqual(await run(m.list(ns)), list(500, String).sort())
})

workload("metadata • enumerate 100 matching labels among 4,000 keys", async () => {
  const m = await run(Effect.provide(Effect.gen(function* () { return yield* MetadataStore }), MetadataStoreMemory))
  for (let i = 0; i < 4000; i++) await run(m.put("refs", "r" + i % 40 + "/" + i, String(i)))
  return m
}, m => run(m.list("refs", "r3/")), rows => assert.deepEqual(rows, list(100, i => String(i * 40 + 3)).sort()))
