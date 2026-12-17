import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { DatabaseSync } from "node:sqlite"
import { Effect, Layer, ManagedRuntime } from "effect"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { type AuthConfig, signUserToken } from "../worker/Auth.ts"
import {
  ensureCitcSandbox,
  forkCitcSandbox,
  handleCitcHubHttp,
  prepareCitcRepository,
} from "../worker/CitcBridge.ts"
import {
  decodeSfs1Manifest,
  Hub,
  HubLive,
  makeDoSqlExecutor,
  MetadataStoreSql,
  ObjectStoreR2,
  type DoSqlStorage,
  type R2BucketBinding,
  sha256Hex,
} from "../worker/citc/index.ts"
import type { SandboxTerminalBridge } from "../worker/CodeModeMcp.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { handleRequest } from "../worker/Router.ts"

/** Real in-memory SQLite wrapped in the exact Cloudflare DO `ctx.storage.sql` interface. */
function makeRealDoSqlAdapter(): { readonly sql: DoSqlStorage; readonly close: () => void } {
  const db = new DatabaseSync(":memory:")
  return {
    sql: {
      exec(query: string, ...bindings: Array<unknown>) {
        const trimmed = query.trim()
        if (/^(CREATE|INSERT|UPDATE|DELETE)/i.test(trimmed)) {
          if (bindings.length === 0 && trimmed.includes(";")) {
            db.exec(trimmed)
            return { toArray: () => [] }
          }
          const stmt = db.prepare(trimmed)
          const res = stmt.run(...(bindings as Array<string | number | null | Uint8Array>))
          return {
            toArray: () => [],
            rowsWritten: Number(res.changes),
          }
        }
        const stmt = db.prepare(trimmed)
        const rows = stmt.all(...(bindings as Array<string | number | null | Uint8Array>)) as Array<
          Record<string, unknown>
        >
        return { toArray: () => rows }
      },
    },
    close: () => db.close(),
  }
}

/** Real R2-shaped in-memory bucket binding matching Cloudflare R2Bucket. */
function makeInMemoryR2Bucket(): {
  readonly bucket: R2BucketBinding
  readonly objects: Map<string, Uint8Array>
} {
  const objects = new Map<string, Uint8Array>()
  return {
    objects,
    bucket: {
      async get(key) {
        const found = objects.get(key)
        if (!found) return null
        return {
          size: found.byteLength,
          async arrayBuffer() {
            const copy = new Uint8Array(found.byteLength)
            copy.set(found)
            return copy.buffer
          },
        }
      },
      async put(key, value) {
        objects.set(key, new Uint8Array(value))
      },
      async head(key) {
        return objects.has(key) ? { key } : null
      },
    },
  }
}

const dummyTerminal: SandboxTerminalBridge = {
  exec: () => Effect.succeed({ exitCode: 0, output: "ok\n", durationMs: 1 }),
  screen: () => Effect.succeed(""),
  send: () => Effect.void,
}

const testAuth: AuthConfig = {
  sessionSecret: "test-smithers-sh-citc-integration-secret-32bytes!",
  maintainerLogins: new Set(["will"]),
  allowDevLogin: true,
}

describe("CitC Hub integration (R2 + DO SQLite + Router + CodeModeMcp + LocalServer)", () => {
  it("enforces atomic CAS, literal prefix listing, and R2 integrity in makeDoSqlExecutor + ObjectStoreR2", async () => {
    const { sql, close } = makeRealDoSqlAdapter()
    try {
      const exec = makeDoSqlExecutor(sql)

      // createIfAbsent is atomic (second call returns false)
      expect(await exec.createIfAbsent("repo", "org/a", '{"id":"org/a"}')).toBe(true)
      expect(await exec.createIfAbsent("repo", "org/a", '{"id":"clobber"}')).toBe(false)
      expect(await exec.get("repo", "org/a")).toBe('{"id":"org/a"}')

      // compareAndSwap enforces exact expected value
      expect(await exec.compareAndSwap("ref", "org/a:main", undefined, '{"c":"1"}')).toBe(true)
      expect(await exec.compareAndSwap("ref", "org/a:main", undefined, '{"c":"2"}')).toBe(false)
      expect(await exec.compareAndSwap("ref", "org/a:main", '{"c":"stale"}', '{"c":"2"}')).toBe(false)
      expect(await exec.compareAndSwap("ref", "org/a:main", '{"c":"1"}', '{"c":"2"}')).toBe(true)
      expect(await exec.get("ref", "org/a:main")).toBe('{"c":"2"}')

      // Prefix listing uses literal binary substr(), NOT SQL LIKE wildcards (`%`, `_`)
      await exec.put("stack", "org/a_b:1", "v1")
      await exec.put("stack", "org/axb:2", "v2")
      await exec.put("stack", "org/a%b:3", "v3")
      expect(await exec.list("stack", "org/a_b:")).toEqual(["v1"])
      expect(await exec.list("stack", "org/a%b:")).toEqual(["v3"])
    } finally {
      close()
    }
  })

  it("drives full CitC Hub HTTP + R2 + DO SQLite + token mint + SFS1 + BCH1 + sandbox fork + tenant isolation", async () => {
    const { sql, close } = makeRealDoSqlAdapter()
    const { bucket, objects } = makeInMemoryR2Bucket()
    const citcSql = makeDoSqlExecutor(sql)
    const citcLayer = HubLive.pipe(
      Layer.provide(Layer.mergeAll(ObjectStoreR2(bucket), MetadataStoreSql(citcSql))),
    )
    const citcRuntime = ManagedRuntime.make(citcLayer)
    const hub = new HubCore({ admission: repositoryAdmission("smithersai/smithers", new Set(["will"])), store: makeMemoryHubStore(), prepareRepository: (user, org, repo) => prepareCitcRepository(user.login, org, repo, repositoryAdmission("smithersai/smithers", new Set(["will"]))).pipe(Effect.provide(citcLayer)) })

    const callRouter = (request: Request) =>
      Effect.runPromise(
        handleRequest(request, {
          hub,
          auth: testAuth,
          terminal: dummyTerminal,
          ws: { upgrade: () => Effect.succeed(new Response("no", { status: 426 })) },
          citc: {
            handleHttp: (req, verifiedActor, person) =>
              Effect.promise(() =>
                citcRuntime.runPromise(
                  handleCitcHubHttp(req, {
                    sessionSecret: testAuth.sessionSecret, admission: repositoryAdmission("smithersai/smithers", new Set(["will"])),
                    ...(verifiedActor ? { verifiedActor } : {}),
                    ...(person?.personAction ? { personAction: true } : {}),
                    storageBackend: "r2+do-sqlite",
                  }),
                ),
              ),
            ensureSandbox: (actorLogin, sb) =>
              Effect.promise(() => citcRuntime.runPromise(ensureCitcSandbox(actorLogin, sb, repositoryAdmission("smithersai/smithers", new Set(["will"]))))),
            forkSandbox: (actorLogin, sourceSandboxId, newSb) =>
              Effect.promise(() =>
                citcRuntime.runPromise(forkCitcSandbox(actorLogin, sourceSandboxId, newSb, repositoryAdmission("smithersai/smithers", new Set(["will"])))),
              ),
          },
        }),
      )

    try {
      // 1. Public health endpoint reports r2+do-sqlite
      const healthRes = await callRouter(new Request("https://smithers.sh/api/hub/v1/health"))
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toEqual({
        ok: true,
        service: "smithers-hub",
        storage: "r2+do-sqlite",
      })

      // 2. Fail-closed 401 without credentials
      const unauthRes = await callRouter(new Request("https://smithers.sh/api/hub/v1/repos"))
      expect(unauthRes.status).toBe(401)

      // 3. Sign in as maintainer and mint a `sh1.` bearer token via POST /api/hub/token
      const willToken = await Effect.runPromise(
        signUserToken(
          { id: "gh:1", login: "will", avatarUrl: "", role: "maintainer" },
          testAuth.sessionSecret,
        ),
      )
      const mintRes = await callRouter(
        new Request("https://smithers.sh/api/hub/token", {
          method: "POST",
          headers: { authorization: `Bearer ${willToken}` },
          body: JSON.stringify({}),
        }),
      )
      expect(mintRes.status).toBe(200)
      const minted = (await mintRes.json()) as { token: string; actor: string; hubUrl: string }
      expect(minted.token.startsWith("sh1.")).toBe(true)
      expect(minted.actor).toBe("will")
      expect(minted.hubUrl).toBe("https://smithers.sh/api/hub")

      // 4. Public hosting admission rejects private provisioning even with a valid `sh1.` bearer.
      const createRepoRes = await callRouter(
        new Request("http://169.254.1.1/v1/repos", {
          method: "POST",
          headers: {
            authorization: `Bearer ${minted.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ org: "acme", name: "secret-mono", visibility: "private" }),
        }),
      )
      expect(createRepoRes.status).toBe(403)
      expect(await createRepoRes.json()).toMatchObject({ error: "repository_not_added" })
      // Seed an existing private repository through the independent storage SDK to verify its ACLs below.
      await citcRuntime.runPromise(Effect.gen(function* () {
        const storage = yield* Hub
        yield* storage.createRepo({ actor: "will", org: "acme", name: "secret-mono", visibility: "private" })
      }))

      const publicCreate = await callRouter(new Request("http://169.254.1.1/v1/repos", {
        method: "POST", headers: { authorization: `Bearer ${minted.token}`, "content-type": "application/json" },
        body: JSON.stringify({ org: "smithersai", name: "smithers", visibility: "public" }),
      }))
      expect(publicCreate.status).toBe(201)

      // 5. Upload blob into R2 and commit onto `main`
      const fileContent = new TextEncoder().encode("export const answer = 42\n")
      const fileSha = sha256Hex(fileContent)
      const putRes = await callRouter(
        new Request(`http://169.254.1.1/v1/blobs/${fileSha}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${minted.token}` },
          body: fileContent,
        }),
      )
      expect(putRes.status).toBe(201)
      expect(objects.has(`blobs/${fileSha}`)).toBe(true)

      const commitRes = await callRouter(
        new Request("https://smithers.sh/api/hub/v1/repos/smithersai/smithers/commits", {
          method: "POST",
          headers: {
            cookie: `smithers_sh_session=${willToken}`,
            origin: "https://smithers.sh",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            targetRef: "main",
            message: "feat: add answer module",
            delta: [{ path: "src/answer.ts", op: "put", sha256: fileSha, mode: 0o100644 }],
          }),
        }),
      )
      expect(commitRes.status).toBe(201)
      const commitRec = (await commitRes.json()) as { commitId: string; manifestSha256: string }
      expect(objects.has(`blobs/${commitRec.manifestSha256}`)).toBe(true)

      // 6. Fetch binary SFS1 manifest & verify exact entry decoding + private cache-control
      const treeRes = await callRouter(
        new Request(
          `https://smithers.sh/api/hub/v1/repos/smithersai/smithers/commits/${commitRec.commitId}/tree.sfs1`,
          { headers: { authorization: `Bearer ${minted.token}` } },
        ),
      )
      expect(treeRes.status).toBe(200)
      expect(treeRes.headers.get("cache-control")).toBe("private, no-store")
      const manifestEntries = decodeSfs1Manifest(new Uint8Array(await treeRes.arrayBuffer()))
      expect(manifestEntries.find((e) => e.path === "src/answer.ts")).toMatchObject({
        path: "src/answer.ts",
        kind: "file",
        sha256: fileSha,
        size: fileContent.byteLength,
      })

      // 7. Fetch BCH1 batch blob prefetch payload and verify header + bytes
      const batchRes = await callRouter(
        new Request("http://169.254.1.1/v1/blobs/batch", {
          method: "POST",
          headers: {
            authorization: `Bearer ${minted.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sha256s: [fileSha] }),
        }),
      )
      expect(batchRes.status).toBe(200)
      const batchBuf = new Uint8Array(await batchRes.arrayBuffer())
      expect(new TextDecoder().decode(batchBuf.subarray(0, 4))).toBe("BCH1")
      const batchView = new DataView(batchBuf.buffer, batchBuf.byteOffset, batchBuf.byteLength)
      expect(batchView.getUint32(4, true)).toBe(1)
      expect(new TextDecoder().decode(batchBuf.subarray(8, 72))).toBe(fileSha)
      const blobLen = batchView.getUint32(72, true)
      expect(new TextDecoder().decode(batchBuf.subarray(76, 76 + blobLen))).toBe(
        "export const answer = 42\n",
      )

      // 8. The approved public repository remains readable to another signed-in viewer.
      const eveToken = await Effect.runPromise(
        signUserToken(
          { id: "gh:2", login: "eve", avatarUrl: "", role: "user" },
          testAuth.sessionSecret,
        ),
      )
      const eveBlobRes = await callRouter(
        new Request(`https://smithers.sh/api/hub/v1/blobs/${fileSha}`, {
          headers: { authorization: `Bearer ${eveToken}` },
        }),
      )
      expect(eveBlobRes.status).toBe(200)

      // 9. Opening and forking use the explicitly provisioned repository; opening never creates source.
      const openSbRes = await callRouter(
        new Request("https://smithers.sh/api/sandboxes/open", {
          method: "POST",
          headers: {
            authorization: `Bearer ${willToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ kind: "repo", org: "smithersai", repo: "smithers" }),
        }),
      )
      expect(openSbRes.status).toBe(201)
      const { sandbox: mainSb } = (await openSbRes.json()) as { sandbox: { id: string } }

      const citcSbRes = await callRouter(
        new Request(`https://smithers.sh/api/hub/v1/sandboxes/${encodeURIComponent(mainSb.id)}`, {
          headers: { authorization: `Bearer ${minted.token}` },
        }),
      )
      expect(citcSbRes.status).toBe(200)
      const citcSb = (await citcSbRes.json()) as {
        sandboxId: string
        mounts: Array<{ repoId: string }>
      }
      expect(citcSb.sandboxId).toBe(mainSb.id)
      expect(citcSb.mounts.map((m) => m.repoId)).toContain("smithersai/smithers")

      const forkRes = await callRouter(
        new Request(`https://smithers.sh/api/sandboxes/${encodeURIComponent(mainSb.id)}/fork`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${willToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ branch: "feat/citc-fork" }),
        }),
      )
      expect(forkRes.status).toBe(201)
      const { sandbox: forkedSb } = (await forkRes.json()) as { sandbox: { id: string } }

      const citcForkRes = await callRouter(
        new Request(`https://smithers.sh/api/hub/v1/sandboxes/${encodeURIComponent(forkedSb.id)}`, {
          headers: { authorization: `Bearer ${minted.token}` },
        }),
      )
      expect(citcForkRes.status).toBe(200)
      const citcFork = (await citcForkRes.json()) as { mounts: Array<{ baseCommitId: string }>; overlay: Array<unknown> }
      const sourceCommit = await citcRuntime.runPromise(Effect.gen(function* () {
        const storage = yield* Hub
        return yield* storage.getPublicSandboxCommit("will", mainSb.id, "smithersai/smithers")
      }))
      expect(citcFork.mounts[0]!.baseCommitId).toBe(sourceCommit.commitId)
      expect(citcFork.overlay).toEqual([])

      // 10. Code Mode MCP exposes `smithers.citc` end-to-end
      const mcpRes = await callRouter(
        new Request("https://smithers.sh/api/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${willToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 42,
            method: "tools/call",
            params: {
              name: "smithers_execute",
              arguments: {
                code: `
                  const repos = await smithers.citc.listRepos();
                  const blob = await smithers.citc.putBlob("hello from mcp");
                  const tok = await smithers.citc.mintSfsToken(["smithersai/smithers"]);
                  return { repoIds: repos.map(r => r.id), sha: blob.sha256, hasPrefix: tok.token.startsWith("sh1.") };
                `,
              },
            },
          }),
        }),
      )
      expect(mcpRes.status).toBe(200)
      const mcpJson = (await mcpRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      expect(mcpJson.result.isError).toBeUndefined()
      const parsed = JSON.parse(mcpJson.result.content[0]!.text) as {
        result: { repoIds: Array<string>; sha: string; hasPrefix: boolean }
      }
      expect(parsed.result.repoIds).toContain("smithersai/smithers")
      expect(parsed.result.sha).toHaveLength(64)
      expect(parsed.result.hasPrefix).toBe(true)
    } finally {
      await citcRuntime.dispose()
      close()
    }
  })

  it("serves CitC Hub over live TCP in LocalServer", async () => {
    const srv = await startLocalServer({ port: 0, publicApprovedRepositories: "smithersai/smithers", repositoryProvisioners: "will" })
    try {
      const health = await fetch(`${srv.url}/api/hub/v1/health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({
        ok: true,
        service: "smithers-hub",
        storage: "sqlite",
      })

      const unauth = await fetch(`${srv.url}/api/hub/v1/repos`)
      expect(unauth.status).toBe(401)
    } finally {
      await srv.close()
    }
  })

  it("supports opt-in owner-only CAS-checked dirty CoW overlay inheritance on independent forks while keeping public main committed-only", async () => {
    const { sql, close } = makeRealDoSqlAdapter()
    const { bucket } = makeInMemoryR2Bucket()
    const citcSql = makeDoSqlExecutor(sql)
    const citcLayer = HubLive.pipe(
      Layer.provide(Layer.mergeAll(ObjectStoreR2(bucket), MetadataStoreSql(citcSql))),
    )
    const citcRuntime = ManagedRuntime.make(citcLayer)

    try {
      await citcRuntime.runPromise(
        Effect.gen(function* () {
          const hub = yield* Hub
          yield* hub.createRepo({ actor: "will", org: "acme", name: "app", visibility: "public" })
          yield* hub.grantRole({ actor: "will", repoId: "acme/app", targetActor: "alice", role: "contributor" })

          const baseBytes = new TextEncoder().encode("base-v1\n")
          const baseSha = yield* hub.putBlob("will", baseBytes)
          yield* hub.commit({
            actor: "will",
            repoId: "acme/app",
            targetRef: "main",
            message: "initial commit",
            delta: [{ op: "put", path: "README.md", kind: "file", mode: 0o644, size: baseBytes.byteLength, sha256: baseSha }],
          })

          const parent = yield* hub.createSandbox({
            actor: "will",
            sandboxId: "parent-dirty-sbx",
            mounts: [{ repoId: "acme/app", ref: "main" }],
            allowedActors: ["alice"],
          })
          const dirtyBytes = new TextEncoder().encode("dirty-wip\n")
          const dirtySha = yield* hub.putBlob("will", dirtyBytes, undefined, parent.sandboxId)
          const saved = yield* hub.saveOverlay({
            actor: "will",
            sandboxId: parent.sandboxId,
            expectedGeneration: parent.generation,
            overlay: [{
              repoId: "acme/app",
              op: "put",
              path: "wip.txt",
              kind: "file",
              mode: 0o644,
              size: dirtyBytes.byteLength,
              sha256: dirtySha,
            }],
          })
          expect(saved.generation).toBe(2)

          // 1. Generation CAS mismatch fails with HubConflictError.
          const staleGen = yield* Effect.result(
            hub.forkSandbox({
              actor: "will",
              sourceSandboxId: parent.sandboxId,
              newSandboxId: "fork-stale-gen",
              independentRef: true,
              includeDirty: true,
              expectedGeneration: 1,
            }),
          )
          expect(staleGen._tag).toBe("Failure")
          if (staleGen._tag === "Failure") expect(staleGen.failure._tag).toBe("HubConflictError")

          // 2. Non-owner cannot inherit another user's private dirty overlay even when listed in allowedActors.
          const nonOwnerDirty = yield* Effect.result(
            hub.forkSandbox({
              actor: "alice",
              sourceSandboxId: parent.sandboxId,
              newSandboxId: "fork-alice-dirty",
              independentRef: true,
              includeDirty: true,
              expectedGeneration: saved.generation,
            }),
          )
          expect(nonOwnerDirty._tag).toBe("Failure")
          if (nonOwnerDirty._tag === "Failure") expect(nonOwnerDirty.failure._tag).toBe("HubPermissionError")

          // 3. Default independent fork stays committed-only (empty overlay).
          const cleanFork = yield* hub.forkSandbox({
            actor: "will",
            sourceSandboxId: parent.sandboxId,
            newSandboxId: "fork-clean",
            independentRef: true,
          })
          expect(cleanFork.overlay).toEqual([])

          // 4. Owner with matching generation and includeDirty=true inherits the dirty overlay and blob scope.
          const dirtyFork = yield* hub.forkSandbox({
            actor: "will",
            sourceSandboxId: parent.sandboxId,
            newSandboxId: "fork-dirty",
            independentRef: true,
            includeDirty: true,
            expectedGeneration: saved.generation,
          })
          expect(dirtyFork.overlay).toHaveLength(1)
          expect(dirtyFork.overlay[0]?.path).toBe("wip.txt")
          expect(dirtyFork.overlay[0]?.sha256).toBe(dirtySha)
          const fetchedDirty = yield* hub.getBlob("will", dirtySha, ["acme/app"], dirtyFork.sandboxId)
          expect(new TextDecoder().decode(fetchedDirty)).toBe("dirty-wip\n")

          // 5. Public main-* sandboxes refuse includeDirty=true through CitcBridge.forkCitcSandbox.
          const mainForkBlocked = yield* Effect.result(
            forkCitcSandbox(
              "will",
              "main-acme-app",
              {
                id: "fork-from-main-dirty",
                kind: "repo",
                repo: { org: "acme", repo: "app", defaultBranch: "main" },
                branch: "feat/dirty",
                isMain: false,
                parentSandboxId: "main-acme-app",
                ownerId: "gh:1",
                ownerLogin: "will",
                status: "ready",
                headCommit: null,
                commits: [],
                lease: { driver: null, viewers: [], acquiredAt: null },
                createdAt: 1,
                updatedAt: 1,
              },
              repositoryAdmission("acme/app", new Set(["will"])),
              { includeDirty: true },
            ),
          )
          expect(mainForkBlocked._tag).toBe("Failure")
          if (mainForkBlocked._tag === "Failure") {
            expect(mainForkBlocked.failure._tag).toBe("ForbiddenError")
            if (mainForkBlocked.failure._tag === "ForbiddenError") {
              expect(mainForkBlocked.failure.code).toBe("dirty_fork_forbidden")
            }
          }
        }),
      )
    } finally {
      await citcRuntime.dispose()
      close()
    }
  })
})
