import assert from "node:assert/strict"
import { Effect, Layer, Result } from "effect"
import {
  Hub, HubLive, MetadataStoreMemory, ObjectStoreMemory,
  type HubError, type HubService, type TreeEntry,
} from "../worker/citc/index.ts"

// No scoped resources. Each build gets independent metadata and object maps.
const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(MetadataStoreMemory, ObjectStoreMemory())))
export const run = Effect.runPromise
export const fresh = () => run(Effect.provide(Effect.gen(function* () { return yield* Hub }), layer))
export const actor = "ann"
export const repoId = "team/demo"
export const owner = { actor, repoId }
export const sync = { ...owner, ref: "main" }
export const publish = { ...owner, targetRef: "main", message: "update" }
export const store = { actor, manager: "pnpm" as const, key: "build", os: "linux", arch: "x64", lockfileHash: "123" }
export const bytes = (s: string) => new TextEncoder().encode(s)
export const list = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i))
export async function repo() {
  const hub = await fresh()
  await run(hub.createRepo({ actor, org: "team", name: "demo" }))
  return hub
}
export async function files(h: HubService, n: number, prefix = "data"): Promise<TreeEntry[]> {
  return Promise.all(list(n, async i => {
    const data = bytes(prefix + i)
    return { kind: "file" as const, path: "file" + i, mode: 0o100644, size: data.length, sha256: await run(h.putBlob(actor, data)) }
  }))
}
export const puts = (entries: TreeEntry[]) => entries.map(e => ({ op: "put" as const, path: e.path, sha256: e.sha256 }))
export async function source(n = 2) {
  const peer = await repo()
  const entries = await files(peer, n)
  const commit = await run(peer.commit({ ...publish, delta: puts(entries) }))
  return { peer, commit, entries }
}
export async function rejected<T>(op: Effect.Effect<T, HubError>, tag: HubError["_tag"]) {
  const result = await run(Effect.result(op))
  assert(Result.isFailure(result), "unexpected success")
  assert.equal(result.failure._tag, tag)
  return result.failure
}
