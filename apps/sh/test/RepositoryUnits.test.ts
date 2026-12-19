import { Effect } from "effect"
import { expect, it } from "vitest"
import { decodeSfs1Manifest, hashGitBlob, sha256Hex } from "../worker/citc/index.ts"
import { actor, bytes, files, fresh, list, owner, publish, rejected, repo, repoId, run, source, store, sync } from "./RepositoryFixture.ts"

it("a peer with a different repository identity cannot bootstrap a local record", async () => {
  const { peer, commit } = await source()
  const local = await fresh()
  const error = await rejected(local.syncFromPeer({ ...sync, peer: {
    ...peer, getCommit: () => Effect.succeed({ ...commit, repoId: "team/other" }),
  } }), "HubStorageError")
  expect(error).toMatchObject({ operation: "sync.verifyCommit" })
  expect(await run(local.listRepos(actor))).toEqual([])
})

it("a truncated peer manifest fails before any file fetch", async () => {
  const { peer } = await source()
  const local = await fresh()
  const error = await rejected(local.syncFromPeer({ ...sync, peer: {
    ...peer, getTreeSfs1: () => Effect.succeed(bytes("SFS1")), getBlob: () => Effect.die("unexpected file read"),
  } }), "HubStorageError")
  expect(error).toMatchObject({ operation: "sync.verifyManifest" })
})

it("a matching digest cannot substitute for a decodable tree", async () => {
  const { peer, commit } = await source()
  const local = await fresh()
  const data = bytes("unknown format")
  const error = await rejected(local.syncFromPeer({ ...sync, peer: {
    ...peer, getTreeSfs1: () => Effect.succeed(data),
    getCommit: () => Effect.succeed({ ...commit, manifestSha256: sha256Hex(data) }),
  } }), "HubStorageError")
  expect(error).toMatchObject({ operation: "sync.decodeManifest" })
})

it("a corrupt last file leaves the previous replica head intact and a retry can finish", async () => {
  const { peer, entries, commit } = await source()
  const local = await repo()
  const before = await run(local.resolveRef(actor, repoId, "main"))
  const params = { ...sync, expectedHeadCommitId: before.commitId }
  await rejected(local.syncFromPeer({ ...params, peer: { ...peer, getBlob: (a, sha) =>
    sha === entries[1]!.sha256 ? Effect.succeed(bytes("partial")) : peer.getBlob(a, sha) } }), "HubCorruptionError")
  expect(await run(local.resolveRef(actor, repoId, "main"))).toEqual(before)
  expect(await run(local.syncFromPeer({ ...params, peer }))).toEqual(commit)
})

it("a stale replica compare-and-swap avoids downloading missing files", async () => {
  const { peer } = await source()
  const local = await repo()
  await rejected(local.syncFromPeer({ ...sync, expectedHeadCommitId: "outdated", peer: {
    ...peer, getBlob: () => Effect.die("stale download"),
  } }), "HubConflictError")
})

it("matching bytes held for another uploader still require a peer transfer", async () => {
  const { peer, entries } = await source(1)
  const local = await fresh()
  await run(local.putBlob("bob", bytes("data0")))
  const asked: string[] = []
  await run(local.syncFromPeer({ ...sync, peer: { ...peer, getBlob: (a, sha) => {
    asked.push(sha)
    return peer.getBlob(a, sha)
  } } }))
  expect(asked).toEqual([entries[0]!.sha256])
})

it("a first sync defaults to a private mirror and carries the requesting actor's viewer role", async () => {
  const { peer } = await source()
  const local = await fresh()
  const record = await run(local.syncFromPeer({ ...sync, actor: "bob", peer }))
  expect((await run(local.getRepo("bob", repoId))).visibility).toBe("private")
  expect(await run(local.resolveRef("bob", repoId, "main"))).toMatchObject({ role: "viewer", writable: false, commitId: record.commitId })
  expect(await run(local.getRole(actor, repoId))).toBeUndefined()
})

it("a package cache collision preserves both the pinned key and the latest successful alias", async () => {
  const h = await fresh()
  const entries = await files(h, 1)
  await run(h.registerPackageStore({ ...store, entries }))
  await run(h.registerPackageStore({ ...store, key: "second", entries: [] }))
  await rejected(h.registerPackageStore({ ...store, entries: [] }), "HubConflictError")
  expect(decodeSfs1Manifest(await run(h.getPackageStoreSfs1("pnpm", store.key)))).toEqual(entries)
  expect(decodeSfs1Manifest(await run(h.getPackageStoreSfs1("pnpm")))).toEqual([])
})

it("a package manifest with an inaccessible dependency cannot publish a partial cache", async () => {
  const h = await fresh()
  const entries = await files(h, 2)
  await rejected(h.registerPackageStore({ ...store, actor: "bob", entries }), "HubPermissionError")
  await rejected(h.getPackageStoreSfs1("pnpm"), "HubNotFoundError")
  await rejected(h.getBlob("bob", entries[0]!.sha256), "HubPermissionError")
})

it("public cache registration exposes only the referenced content, even with an empty repository scope", async () => {
  const h = await fresh()
  const [included, other] = await files(h, 2)
  const cache = await run(h.registerPackageStore({ ...store, entries: [included!] }))
  expect(await run(h.getBlob("bob", included!.sha256, []))).toEqual(bytes("data0"))
  expect(await run(h.getBlob("bob", cache.manifestSha256, []))).toEqual(await run(h.getPackageStoreSfs1("pnpm")))
  await rejected(h.getBlob("bob", other!.sha256, []), "HubPermissionError")
})

it("invalid package trees fail encoding without moving the platform alias", async () => {
  const h = await fresh()
  await run(h.registerPackageStore({ ...store, entries: [] }))
  const entries = (await files(h, 1)).map(e => ({ ...e, path: "a//b" }))
  const error = await rejected(h.registerPackageStore({ ...store, key: "bad", entries }), "HubStorageError")
  expect(error).toMatchObject({ operation: "pkgstore.encode" })
  expect(decodeSfs1Manifest(await run(h.getPackageStoreSfs1("pnpm", "linux-x64")))).toEqual([])
})

it("a verified object accepts a normalized repeat but refuses a conflicting size", async () => {
  const h = await fresh()
  const data = bytes("sample")
  const info = { sha256: sha256Hex(data), gitOid: hashGitBlob(data), byteLength: data.length }
  await run(h.recordVerifiedBlob!(actor, { ...info, gitOid: info.gitOid.toUpperCase() }))
  await run(h.recordVerifiedBlob!(actor, info))
  expect(await rejected(h.recordVerifiedBlob!(actor, { ...info, byteLength: 0 }), "HubStorageError")).toMatchObject({ operation: "blob.verify" })
})

it("an existing upload pins the Git blob identity before verified metadata arrives", async () => {
  const h = await fresh()
  const sha256 = await run(h.putBlob(actor, bytes("a")))
  await rejected(h.recordVerifiedBlob!(actor, { sha256, gitOid: hashGitBlob(bytes("b")), byteLength: 1 }), "HubStorageError")
  expect(await run(h.getBlob(actor, sha256))).toEqual(bytes("a"))
})

it("the prefetch count limit is checked before looking up any object", async () => {
  const h = await fresh()
  const error = await rejected(h.getBlobsBatch(actor, list(129, () => "missing")), "HubInvalidInputError")
  expect(error.message).toContain("128")
})

it("aggregate prefetch counts repeated content against the byte budget, including the exact boundary", async () => {
  const h = await fresh()
  const sha = await run(h.putBlob(actor, new Uint8Array(1024 * 1024)))
  const batch = list(8, () => sha)
  expect(await run(h.getBlobsBatch(actor, batch))).toHaveLength(8)
  await rejected(h.getBlobsBatch(actor, [...batch, sha]), "HubInvalidInputError")
})

it("a contributor cannot promote a second user even on a public repository", async () => {
  const h = await repo()
  await run(h.grantRole({ ...owner, targetActor: "bob", role: "contributor" }))
  await rejected(h.grantRole({ actor: "bob", repoId, targetActor: "cara", role: "maintainer" }), "HubPermissionError")
  expect(await run(h.getRole("cara", repoId))).toBe("viewer")
})

it("ancestry rejects an unknown revision even when both arguments are identical", async () => {
  const h = await repo()
  await rejected(h.isAncestor(actor, repoId, "absent", "absent"), "HubNotFoundError")
})

it("a pinned sandbox keeps its historical root after the tracked ref advances", async () => {
  const { peer, commit } = await source()
  const old = commit.parentIds[0]!
  const b = await run(peer.createSandbox({ actor, mounts: [{ repoId, commitId: old }] }))
  const fork = await run(peer.commit({ ...publish, targetRef: b.mounts[0]!.ref, delta: [] }))
  expect(fork.parentIds).toEqual([old])
  expect(await run(peer.getTree(actor, repoId, fork.commitId))).toEqual([])
  expect((await run(peer.resolveRef(actor, repoId, "main"))).commitId).toBe(commit.commitId)
})

it("a workspace guest may read the workspace but cannot replace the owner's overlay", async () => {
  const h = await fresh()
  const b = await run(h.createSandbox({ actor, allowedActors: ["bob"] }))
  expect(await run(h.getSandbox("bob", b.sandboxId))).toEqual(b)
  await rejected(h.saveOverlay({ actor: "bob", sandboxId: b.sandboxId, overlay: [] }), "HubPermissionError")
  expect(await run(h.getSandbox(actor, b.sandboxId))).toEqual(b)
})

it("a duplicate mount prevents the workspace record from being allocated", async () => {
  const h = await repo()
  const sandboxId = "double"
  await rejected(h.createSandbox({ actor, sandboxId, mounts: [{ repoId }, { repoId, ref: "main" }] }), "HubInvalidInputError")
  await rejected(h.getSandbox(actor, sandboxId), "HubNotFoundError")
})
