import { Effect, Layer, Result } from "effect"
import { describe, expect, it } from "vitest"
import { signUserToken, type AuthConfig } from "../worker/Auth.ts"
import { admittedCitcHub } from "../worker/CitcAdmission.ts"
import { handleCitcHubHttp, mintCitcToken } from "../worker/CitcBridge.ts"
import { personGuardedCitcHub } from "../worker/CitcPersonPolicy.ts"
import { Hub, HubLive, MetadataStore, MetadataStoreMemory, ObjectStoreMemory } from "../worker/citc/index.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { handleRequest, type RouterDeps } from "../worker/Router.ts"

const repoId = "acme/source"
const admission = repositoryAdmission(repoId, new Set(["will"]))
const user = { id: "will", login: "will", avatarUrl: "", role: "maintainer" as const }
const auth: AuthConfig = { sessionSecret: "person-policy-test", maintainerLogins: new Set(["will"]), allowDevLogin: false }
const storageLayer = HubLive.pipe(Layer.provideMerge(Layer.mergeAll(MetadataStoreMemory, ObjectStoreMemory())))

const fixture = Effect.gen(function* () {
  const storage = yield* Hub
  yield* storage.createRepo({ actor: "will", org: "acme", name: "source", visibility: "public" })
  yield* storage.createSandbox({ actor: "will", sandboxId: "main-acme-source", mounts: [{ repoId, ref: "main" }] })
  const hub = new HubCore({ store: makeMemoryHubStore(), admission })
  const deps: RouterDeps = {
    hub, auth,
    terminal: { exec: () => Effect.die("Unexpected terminal"), screen: () => Effect.die("Unexpected terminal"), send: () => Effect.die("Unexpected terminal") },
    ws: { upgrade: () => Effect.die("Unexpected socket") },
    citc: {
      handleHttp: (request, verifiedActor, person?: { personAction?: true }) => handleCitcHubHttp(request, {
        sessionSecret: auth.sessionSecret, admission, storageBackend: "memory",
        ...(verifiedActor ? { verifiedActor } : {}), ...(person?.personAction ? { personAction: true } : {}),
      }).pipe(Effect.provideService(Hub, storage)),
      ensureSandbox: () => Effect.die("Unexpected sandbox"), forkSandbox: () => Effect.die("Unexpected fork"),
    },
  }
  return { storage, call: (request: Request) => handleRequest(request, deps) }
})

const request = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`https://smithers.sh${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
})

describe("hosted CitC person-only protected mutations", () => {
  it.each(["delegated", "session"] as const)("denies %s app bearer and sh1 CLI tokens on default commits and raw stack land", async (purpose) => {
    await Effect.runPromise(Effect.gen(function* () {
      const { storage, call } = yield* fixture
      const base = yield* storage.resolveRef("will", repoId, "main")
      const stack = yield* storage.createStack({ actor: "will", repoId })
      const blob = yield* storage.putBlob("will", new TextEncoder().encode("committed branch"))
      const token = yield* signUserToken(user, auth.sessionSecret, 3600, purpose)
      for (const bearer of [token, mintCitcToken(auth.sessionSecret, "will")]) {
        const headers = { authorization: `Bearer ${bearer}`, origin: "https://smithers.sh" }
        const denied = yield* call(request("/api/hub/v1/repos/acme/source/commits", { targetRef: "main", message: "auto main", delta: [{ path: "file.txt", op: "put", mode: 0o100644, sha256: blob }] }, headers))
        expect(denied.status).toBe(403)
        expect(yield* Effect.promise(() => denied.json())).toMatchObject({ error: "person_only" })
        const landed = yield* call(request(`/api/hub/v1/repos/acme/source/stacks/${stack.stackId}/land`, {}, headers))
        expect(landed.status).toBe(403)
        expect(yield* Effect.promise(() => landed.json())).toMatchObject({ error: "person_only" })
        const branch = yield* call(request("/api/hub/v1/repos/acme/source/commits", { targetRef: stack.headRef, message: "branch change", delta: [{ path: "file.txt", op: "put", mode: 0o100644, sha256: blob }] }, headers))
        expect(branch.status).toBe(201)
      }
      const queryDelegation = yield* call(request(`/api/hub/v1/repos/acme/source/commits?token=${encodeURIComponent(token)}`, { targetRef: "main", message: "query auto main", delta: [] }, { origin: "https://smithers.sh" }))
      expect(queryDelegation.status).toBe(401)
      expect((yield* storage.resolveRef("will", repoId, "main")).commitId).toBe(base.commitId)
    }).pipe(Effect.provide(storageLayer)))
  })

  it("allows a verified same-origin browser person while refusing delegated cookies and mismatched/missing Origin", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const { storage, call } = yield* fixture
      const session = yield* signUserToken(user, auth.sessionSecret, 3600, "session")
      const delegated = yield* signUserToken(user, auth.sessionSecret, 3600, "delegated")
      const body = { targetRef: "main", message: "person commit", delta: [] }
      expect((yield* call(request("/api/hub/v1/repos/acme/source/commits", body, { cookie: `smithers_sh_session=${delegated}`, origin: "https://smithers.sh" }))).status).toBe(401)
      for (const headers of [
        { cookie: `smithers_sh_session=${session}` },
        { cookie: `smithers_sh_session=${session}`, origin: "https://elsewhere.test" },
      ]) expect((yield* call(request("/api/hub/v1/repos/acme/source/commits", body, headers))).status).toBe(403)
      const committed = yield* call(request("/api/hub/v1/repos/acme/source/commits", body, { cookie: `smithers_sh_session=${session}`, origin: "https://smithers.sh" }))
      expect(committed.status).toBe(201)
      const personCommit = yield* Effect.promise(() => committed.json() as Promise<{ commitId: string }>)
      expect((yield* storage.getPublicSandboxCommit("will", "main-acme-source", repoId)).commitId).toBe(personCommit.commitId)
      const stack = yield* storage.createStack({ actor: "will", repoId })
      const landed = yield* call(request(`/api/hub/v1/repos/acme/source/stacks/${stack.stackId}/land`, {}, { cookie: `smithers_sh_session=${session}`, origin: "https://smithers.sh" }))
      expect(landed.status).toBe(200)
      const stackCommit = yield* Effect.promise(() => landed.json() as Promise<{ commitId: string }>)
      expect((yield* storage.getPublicSandboxCommit("will", "main-acme-source", repoId)).commitId).toBe(stackCommit.commitId)
    }).pipe(Effect.provide(storageLayer)))
  })

  it("never promotes a person's incoming cookie into MCP authority to write the default ref", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const { storage, call } = yield* fixture
      const base = yield* storage.resolveRef("will", repoId, "main")
      const session = yield* signUserToken(user, auth.sessionSecret)
      const response = yield* call(request("/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "smithers_execute", arguments: { code: 'return await smithers.citc.commit("acme", "source", {targetRef:"main",message:"automated",delta:[]});' },
      } }, { cookie: `smithers_sh_session=${session}`, origin: "https://smithers.sh" }))
      expect(response.status).toBe(200)
      const rpc = yield* Effect.promise(() => response.json())
      expect(rpc).toMatchObject({ result: { isError: true } })
      expect(JSON.stringify(rpc)).toContain("person_only")
      const stack = yield* storage.createStack({ actor: "will", repoId })
      const branch = yield* call(request("/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
        name: "smithers_execute", arguments: { code: `return await smithers.citc.commit("acme", "source", {targetRef:${JSON.stringify(stack.headRef)},message:"proposed branch change",delta:[{path:"proposed",op:"mkdir",mode:16877}]});` },
      } }, { cookie: `smithers_sh_session=${session}`, origin: "https://smithers.sh" }))
      expect(branch.status).toBe(200)
      const branchRpc = yield* Effect.promise(() => branch.json() as Promise<{ result: { isError?: boolean } }>)
      expect(branchRpc.result.isError).not.toBe(true)
      expect((yield* storage.resolveRef("will", repoId, stack.headRef)).commitId).not.toBe(stack.baseCommitId)
      expect((yield* storage.resolveRef("will", repoId, "main")).commitId).toBe(base.commitId)
    }).pipe(Effect.provide(storageLayer)))
  })

  it("binds person capability to the authenticated actor and protects sync into a nonstandard default ref without restricting the standalone SDK", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const raw = yield* Hub
      yield* raw.createRepo({ actor: "will", org: "acme", name: "source", visibility: "public", defaultBranch: "trunk" })
      yield* raw.createSandbox({ actor: "will", sandboxId: "main-acme-source", mounts: [{ repoId, ref: "trunk" }] })
      const admitted = admittedCitcHub(raw, admission)
      const delegated = personGuardedCitcHub(admitted)
      const wrongPerson = personGuardedCitcHub(admitted, "alice")
      expect(Result.isFailure(yield* Effect.result(delegated.commit({ actor: "will", repoId, targetRef: "trunk", message: "auto", delta: [] })))).toBe(true)
      expect(Result.isFailure(yield* Effect.result(wrongPerson.commit({ actor: "will", repoId, targetRef: "trunk", message: "wrong actor", delta: [] })))).toBe(true)
      const peer = { resolveRef: raw.resolveRef, getCommit: raw.getCommit, getTreeSfs1: raw.getTreeSfs1, getBlob: raw.getBlob }
      const synced = yield* Effect.result(delegated.syncFromPeer({ actor: "will", repoId, ref: "trunk", peer }))
      expect(Result.isFailure(synced) && synced.failure).toMatchObject({ message: "person_only" })
      const branch = yield* delegated.commit({ actor: "will", repoId, targetRef: "main", message: "ordinary nondefault branch", delta: [] })
      expect(branch.repoId).toBe(repoId)
      expect((yield* delegated.syncFromPeer({ actor: "will", repoId, ref: "main", peer })).commitId).toBe(branch.commitId)
      // The independent storage SDK retains its own role-based public API.
      const standalone = yield* raw.commit({ actor: "will", repoId, targetRef: "trunk", message: "standalone", delta: [] })
      expect((yield* raw.resolveRef("will", repoId, "trunk")).commitId).toBe(standalone.commitId)
    }).pipe(Effect.provide(storageLayer)))
  })

  it("fast-forwards hosted default sync atomically with its pinned mount and refuses a real peer's divergent history", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const { storage } = yield* fixture
      const metadata = yield* MetadataStore
      const initialPin = (yield* storage.getPublicSandboxCommit("will", "main-acme-source", repoId)).commitId
      const local = yield* storage.commit({ actor: "will", repoId, targetRef: "main", message: "local history", delta: [{ path: "local", op: "mkdir", mode: 0o40755 }] })
      const localRef = yield* metadata.get("ref", `${repoId}:main`)
      const remoteLayer = Layer.fresh(HubLive).pipe(Layer.provide(Layer.fresh(Layer.mergeAll(MetadataStoreMemory, ObjectStoreMemory()))))
      const remote = yield* Effect.gen(function* () {
        const peer = yield* Hub
        yield* peer.createRepo({ actor: "will", org: "acme", name: "source", visibility: "public" })
        yield* peer.commit({ actor: "will", repoId, targetRef: "main", message: "divergent history", delta: [{ path: "remote", op: "mkdir", mode: 0o40755 }] })
        return peer
      }).pipe(Effect.provide(remoteLayer))
      const peer = { resolveRef: remote.resolveRef, getCommit: remote.getCommit, getTreeSfs1: remote.getTreeSfs1, getBlob: remote.getBlob }
      // Standalone import remains generic; restore the local target to exercise the hosted refusal.
      yield* storage.syncFromPeer({ actor: "will", repoId, ref: "main", peer })
      yield* metadata.put("ref", `${repoId}:main`, localRef!)
      const person = personGuardedCitcHub(admittedCitcHub(storage, admission), "will", admission.canProvision)
      const rejected = yield* Effect.result(person.syncFromPeer({ actor: "will", repoId, ref: "main", peer }))
      expect(Result.isFailure(rejected) && rejected.failure).toMatchObject({ _tag: "HubConflictError" })
      expect((yield* storage.resolveRef("will", repoId, "main")).commitId).toBe(local.commitId)
      expect((yield* storage.getPublicSandboxCommit("will", "main-acme-source", repoId)).commitId).toBe(initialPin)
      const candidate = yield* storage.commit({ actor: "will", repoId, targetRef: "main", message: "fast forward", delta: [{ path: "next", op: "mkdir", mode: 0o40755 }] })
      yield* remote.syncFromPeer({ actor: "will", repoId, ref: "main", peer: { resolveRef: storage.resolveRef, getCommit: storage.getCommit, getTreeSfs1: storage.getTreeSfs1, getBlob: storage.getBlob } })
      yield* metadata.put("ref", `${repoId}:main`, localRef!)
      const synced = yield* person.syncFromPeer({ actor: "will", repoId, ref: "main", peer })
      expect(synced.commitId).toBe(candidate.commitId)
      expect((yield* storage.resolveRef("will", repoId, "main")).commitId).toBe(candidate.commitId)
      expect((yield* storage.getPublicSandboxCommit("will", "main-acme-source", repoId)).commitId).toBe(candidate.commitId)
    }).pipe(Effect.provide(storageLayer)))
  })
})
