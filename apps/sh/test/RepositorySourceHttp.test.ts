import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { signAuthToken } from "../worker/citc/Auth.ts"
import { deriveCitcHubSecret } from "../worker/CitcBridge.ts"
import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { make } from "../worker/PublicSource.ts"
import { signUserToken } from "../worker/Auth.ts"
const digest = (kind: string, bytes: Uint8Array) =>
  createHash("sha1").update(`${kind} ${bytes.length}\0`).update(bytes).digest("hex")
const tree = (
  entries: Array<{
    path: string
    mode: string
    sha: string
  }>,
) =>
  Buffer.concat(
    [...entries]
      .sort((a, b) =>
        Buffer.compare(
          Buffer.from(a.path + (a.mode === "40000" ? "/" : "")),
          Buffer.from(b.path + (b.mode === "40000" ? "/" : "")),
        ),
      )
      .flatMap((e) => [Buffer.from(`${e.mode} ${e.path}\0`), Buffer.from(e.sha, "hex")]),
  )
const files = [
  { path: "README.md", mode: "100644", bytes: Buffer.from("source fixture\n") },
  { path: "run", mode: "100755", bytes: Buffer.from("#!/bin/sh\nprintf fixture\n") },
  { path: "link", mode: "120000", bytes: Buffer.from("README.md") },
  { path: "nested/data.bin", mode: "100644", bytes: Buffer.from([0, 255, 128, 13, 10]) },
].map((f) => ({
  ...f,
  sha: digest("blob", f.bytes),
  sha256: createHash("sha256").update(f.bytes).digest("hex"),
}))
const nested = [
  { path: "data.bin", mode: "100644", sha: files[3]!.sha, type: "blob", size: files[3]!.bytes.length },
]
const nestedSha = digest("tree", tree(nested))
const root = [
  ...files
    .slice(0, 3)
    .map((f) => ({ path: f.path, mode: f.mode, sha: f.sha, type: "blob", size: f.bytes.length })),
  { path: "nested", mode: "40000", sha: nestedSha, type: "tree" },
]
const treeSha = digest("tree", tree(root)),
  commitSha = "a".repeat(40)
async function fixture(publicApprovedRepositories = "acme/demo") {
  const directory = await mkdtemp(join(tmpdir(), "sh-source-http-")),
    seen: string[] = []
  let fault = "",
    blobsUntilLimit = 0
  const upstream = createServer((req, res) => {
    expect(req.headers.authorization).toBeUndefined()
    expect(req.headers.cookie).toBeUndefined()
    const path = req.url!
    seen.push(path)
    res.setHeader("content-type", "application/json")
    if (path === "/repos/acme/demo")
      return res.end(
        JSON.stringify({
          private: fault === "private",
          full_name: fault === "identity" ? "other/repo" : "acme/demo",
          default_branch: "release/x",
        }),
      )
    if (path.includes("/branches/"))
      return res.end(
        JSON.stringify({ name: "release/x", commit: { sha: fault === "moved" ? "b".repeat(40) : commitSha, commit: { tree: { sha: treeSha } } } }),
      )
    if (path.includes("/git/trees/")) {
      const sha = new URL(path, "http://fixture").pathname.split("/").at(-1)!
      return res.end(
        JSON.stringify({
          sha,
          truncated: false,
          tree: (path.includes("recursive=1")
            ? [...root, ...nested.map((e) => ({ ...e, path: "nested/" + e.path }))]
            : sha === treeSha
              ? root
              : nested
          ).map((e) => ({ ...e, mode: e.mode === "40000" ? "040000" : e.mode })),
        }),
      )
    }
    if (blobsUntilLimit > 0 && --blobsUntilLimit === 0) {
      res.statusCode = 403
      res.setHeader("x-ratelimit-remaining", "0")
      res.setHeader("x-ratelimit-reset", String(Math.ceil(Date.now() / 1000) + 3))
      return res.end('{"message":"fixture unavailable"}')
    }
    const file = files.find((f) => path.endsWith(f.sha))
    if (!file) {
      res.statusCode = 404
      return res.end("{}")
    }
    return res.end(
      JSON.stringify({
        sha: file.sha,
        size: file.bytes.length,
        encoding: "base64",
        content: file.bytes.toString("base64"),
      }),
    )
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const port = (
    upstream.address() as {
      port: number
    }
  ).port
  const transport = HttpClient.make((request) =>
    Effect.tryPromise({
      try: async () => {
        expect(new URL(request.url).origin).toBe("https://api.github.com")
        return HttpClientResponse.fromWeb(
          request,
          await fetch(
            `http://127.0.0.1:${port}${new URL(request.url).pathname}${new URL(request.url).search}`,
            {
              headers: request.headers,
            },
          ),
        )
      },
      catch: (error) => error as never,
    }),
  )
  const sourceReader = await Effect.runPromise(
    make().pipe(Effect.provideService(HttpClient.HttpClient, transport)),
  )
  const options = {
    port: 0,
    dataDir: directory,
    sourceReader,
    publicApprovedRepositories,
    repositoryProvisioners: "will",
    auth: { allowDevLogin: true },
  }
  let server = await startLocalServer(options)
  const login = async (who = "will") => {
    const r = await fetch(`${server.url}/auth/github?login=${who}`, { redirect: "manual" })
    expect(r.status).toBe(302)
    return r.headers.get("set-cookie")!.split(";")[0]!
  }
  let cookie = await login()
  const request = (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) =>
    fetch(server.url + path, {
      method,
      headers: {
        cookie,
        origin: server.url,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const json = async (path: string, method = "GET", body?: unknown) => {
    const r = await request(path, method, body)
    expect(r.ok, await r.clone().text()).toBe(true)
    return r.json()
  }
  return {
    directory,
    seen,
    request,
    json,
    login,
    sql<A>(body: (db: DatabaseSync) => A) {
      const db = new DatabaseSync(join(directory, "application.sqlite"))
      try {
        return body(db)
      } finally {
        db.close()
      }
    },
    get server() {
      return server
    },
    setCookie(v: string) {
      cookie = v
    },
    setFault(v: string) {
      fault = v
    },
    limitSecondBlob() {
      blobsUntilLimit = 2
    },
    async restart(provisioner = "will", approved = publicApprovedRepositories) {
      await server.close()
      server = await startLocalServer({ ...options, publicApprovedRepositories: approved, repositoryProvisioners: provisioner })
      cookie = await login(provisioner)
    },
    async close() {
      await server.close()
      await new Promise<void>((resolve, reject) => upstream.close((e) => (e ? reject(e) : resolve())))
      await rm(directory, { recursive: true, force: true })
    },
  }
}
describe("normal Add through public HTTP and durable SQLite", () => {
  it("lets the owner add an unlisted repository and publishes admission only after source installation", async () => {
    const f = await fixture("")
    const path = "/api/repos/acme/demo"
    const visitor = { cookie: "" }
    const publicAdmission = () => f.request(path + "/admission", "GET", undefined, visitor).then(r => r.json())
    try {
      expect(await publicAdmission()).toEqual({ approved: false })
      expect(await f.json(path + "/admission")).toEqual({ approved: false, canAdd: true })
      expect(await f.json(path + "/source")).toMatchObject({ state: "unadded", canAdd: true })
      const other = { cookie: await f.login("another-person") }
      expect((await f.request(path + "/add", "POST", undefined, other)).status).toBe(403)
      expect(f.seen).toEqual([])
      const added = await f.json(path + "/add", "POST")
      expect(await publicAdmission()).toEqual({ approved: false })
      expect(await f.json(path + "/add/launch", "POST", { requestId: added.requestId })).toMatchObject({ state: "ready", sourceCommitOid: commitSha })
      await f.restart()
      expect(await publicAdmission()).toEqual({ approved: true })
      expect(await f.json(path + "/source")).toMatchObject({ state: "ready", canAdd: false })
      await f.restart("replacement")
      expect(await publicAdmission()).toEqual({ approved: false })
      await f.restart()
      expect(await publicAdmission()).toEqual({ approved: true })
      const refPath = "/api/hub/v1/repos/acme/demo/refs/release/x"
      const { commitId: base } = await f.json(refPath)
      const edited = await f.json("/api/hub/v1/repos/acme/demo/commits", "POST", {
        targetRef: "release/x", baseCommitId: base, expectedHeadCommitId: base, message: "Remove imported file",
        delta: [{ op: "tombstone", path: "README.md" }],
      })
      // An older public import predates persisted operator approval.
      f.sql(db => db.prepare("UPDATE changeset_flow_journal SET value = json_remove(value, '$.operatorAdded') WHERE key = ?").run("repo-source/request/acme/demo"))
      expect(await publicAdmission()).toEqual({ approved: false })
      expect(await f.json(path + "/source")).toMatchObject({ state: "unadded", canAdd: true })
      f.setFault("moved")
      const moved = await f.json(path + "/add", "POST")
      expect((await f.request(path + "/add/launch", "POST", { requestId: moved.requestId })).status).toBe(409)
      expect(await publicAdmission()).toEqual({ approved: false })
      f.setFault("")
      const renewed = await f.json(path + "/add", "POST")
      expect(renewed.requestId).not.toBe(added.requestId)
      expect(await publicAdmission()).toEqual({ approved: false })
      expect(await f.json(path + "/add/launch", "POST", { requestId: renewed.requestId })).toMatchObject({ state: "ready", sourceCommitOid: commitSha })
      expect(await publicAdmission()).toEqual({ approved: true })
      expect(await f.json(refPath)).toMatchObject({ commitId: edited.commitId })
      // Operator replacement re-admission transfers shared main ownership so open/fork keep working.
      await f.restart("replacement", "")
      expect(await publicAdmission()).toEqual({ approved: false })
      const handover = await f.json(path + "/add", "POST")
      expect(await f.json(path + "/add/launch", "POST", { requestId: handover.requestId })).toMatchObject({ state: "ready", sourceCommitOid: commitSha })
      expect(await publicAdmission()).toEqual({ approved: true })
      expect(await f.json(refPath)).toMatchObject({ commitId: edited.commitId })
      const openedAfterHandover = await f.request("/api/sandboxes/open", "POST", { kind: "repo", org: "acme", repo: "demo" })
      expect(openedAfterHandover.status).toBe(201)
    } finally {
      await f.close()
    }
  })

  it("preserves explicit operator admission after removing the slug from SH_PUBLIC_APPROVED_REPOSITORIES", async () => {
    const f = await fixture("acme/demo")
    const path = "/api/repos/acme/demo"
    const visitor = { cookie: "" }
    const publicAdmission = () => f.request(path + "/admission", "GET", undefined, visitor).then((r) => r.json())
    try {
      const added = await f.json(path + "/add", "POST")
      expect(await f.json(path + "/add/launch", "POST", { requestId: added.requestId })).toMatchObject({
        state: "ready",
        sourceCommitOid: commitSha,
      })
      // Clearing the legacy static list must not lock out a repository the operator explicitly added.
      await f.restart("will", "")
      expect(await publicAdmission()).toEqual({ approved: true })
      const opened = await f.request("/api/sandboxes/open", "POST", { kind: "repo", org: "acme", repo: "demo" })
      expect(opened.status).toBe(201)
    } finally {
      await f.close()
    }
  })

  it("requires a fresh explicit request after a hosting operator is replaced", async () => {
    const f = await fixture()
    try {
      const path = "/api/repos/acme/demo"
      const original = await f.json(`${path}/add`, "POST")
      await f.restart("alice")
      expect(await f.json(`${path}/source`)).toMatchObject({ canAdd: true, canResume: false })
      expect((await f.request(`${path}/add/launch`, "POST", { requestId: original.requestId })).status).toBe(
        403,
      )
      const replacement = await f.json(`${path}/add`, "POST")
      expect(replacement.requestId).not.toBe(original.requestId)
      expect(f.seen).toEqual([])
      f.setCookie(await f.login("will"))
      expect((await f.request(`${path}/add/launch`, "POST", { requestId: original.requestId })).status).toBe(
        403,
      )
      f.setCookie(await f.login("alice"))
      expect(await f.json(`${path}/add/launch`, "POST", { requestId: replacement.requestId })).toMatchObject({
        state: "ready",
        sourceCommitOid: commitSha,
      })
    } finally {
      await f.close()
    }
  })
  it("accepts before upstream work, fences authority, resumes its pin after restart and preserves exact fork source", async () => {
    const f = await fixture()
    try {
      expect(await f.json("/api/repos/acme/demo/source")).toMatchObject({ state: "unadded", canAdd: true })
      expect(await f.json("/api/hub/v1/repos")).toEqual({ repos: [] })
      expect(
        (await f.request("/api/sandboxes/open", "POST", { kind: "repo", org: "acme", repo: "demo" })).status,
      ).toBe(403)
      expect(f.seen).toEqual([])
      f.setCookie(await f.login("alice"))
      expect((await f.request("/api/repos/acme/demo/add", "POST")).status).toBe(403)
      f.setCookie(await f.login())
      const bearer = await Effect.runPromise(
        signUserToken(
          { id: "dev:will", login: "will", avatarUrl: "", role: "maintainer" },
          f.server.auth.sessionSecret,
          3600,
          "delegated",
        ),
      )
      expect(
        (
          await f.request("/api/repos/acme/demo/add", "POST", undefined, {
            authorization: `Bearer ${bearer}`,
          })
        ).status,
      ).toBe(403)
      // Delegated tokens placed in session cookies fail authentication outright (401).
      expect(
        (
          await f.request("/api/repos/acme/demo/add", "POST", undefined, {
            cookie: `smithers_sh_session=${bearer}`,
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await f.request("/api/repos/acme/demo/add", "POST", undefined, {
            origin: "https://elsewhere.invalid",
          })
        ).status,
      ).toBe(403)
      const accepted = await f.request("/api/repos/acme/demo/add", "POST")
      expect(accepted.status).toBe(202)
      const status = (await accepted.json()) as {
        requestId: string
      }
      expect(status).toMatchObject({ state: "requested", canResume: true })
      expect(f.seen).toEqual([])
      expect(await f.json("/api/hub/v1/repos")).toEqual({ repos: [] })
      expect(
        (await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: "stale" })).status,
      ).toBe(403)
      expect(
        (await f.request("/api/sandboxes/open", "POST", { kind: "repo", org: "acme", repo: "demo" })).status,
      ).toBe(409)
      f.limitSecondBlob()
      const refused = await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: status.requestId })
      expect(refused.status).toBe(503)
      const failed = await f.json("/api/repos/acme/demo/source")
      expect(failed).toMatchObject({
        state: "failed", retryable: true, requestId: status.requestId, retryAtMs: expect.any(Number),
      })
      expect(failed.error).toContain(new Date(failed.retryAtMs).toUTCString())
      expect(refused.headers.get("retry-after")).toBe(new Date(failed.retryAtMs).toUTCString())
      const requests = [...f.seen]
      const blobRequests = requests.filter(path => path.includes("/git/blobs/"))
      expect(blobRequests).toHaveLength(2)
      expect(await f.json("/api/hub/v1/repos")).toEqual({ repos: [] })
      await f.restart()
      expect(await f.json("/api/repos/acme/demo/source")).toEqual(failed)
      const early = await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: status.requestId })
      expect(early.status).toBe(503)
      expect(early.headers.get("retry-after")).toBe(refused.headers.get("retry-after"))
      expect(await early.json()).toMatchObject({ error: "upstream_rate_limited", message: failed.error })
      expect(f.seen).toEqual(requests)
      expect(await f.json("/api/sandboxes")).toMatchObject({ sandboxes: [] })
      await new Promise(resolve => setTimeout(resolve, Math.max(0, failed.retryAtMs - Date.now())))
      expect(
        await f.json("/api/repos/acme/demo/add/launch", "POST", { requestId: status.requestId }),
      ).toMatchObject({ state: "ready", sourceCommitOid: commitSha, requestId: status.requestId })
      expect(f.seen.filter((p) => p === "/repos/acme/demo")).toHaveLength(1)
      expect(f.seen.filter((p) => p.includes("/branches/"))).toHaveLength(1)
      expect(f.seen.filter((p) => p.includes("/git/trees/"))).toHaveLength(1)
      expect(f.seen.filter(p => p === blobRequests[0])).toHaveLength(1)
      expect(f.seen.filter(p => p === blobRequests[1])).toHaveLength(2)
      const ref = (await f.json("/api/hub/v1/repos/acme/demo/refs/release/x")) as {
        commitId: string
      }
      const manifest = (await f.json(`/api/hub/v1/repos/acme/demo/commits/${ref.commitId}/tree.json`)) as {
        entries: Array<{
          path: string
          kind: string
          mode: number
          size: number
          sha256: string
          target?: string
        }>
      }
      for (const file of files) {
        const entry = manifest.entries.find((e) => e.path === file.path)!
        expect(entry).toMatchObject({
          mode: file.mode === "120000" ? 0o120777 : parseInt(file.mode, 8),
          size: file.bytes.length,
          kind: file.mode === "120000" ? "symlink" : "file",
        })
        if (file.mode === "120000") expect(entry.target).toBe("README.md")
        else {
          expect(entry.sha256).toBe(file.sha256)
          const b = await f.request(`/api/hub/v1/blobs/${entry.sha256}`)
          expect(b.status).toBe(200)
          expect(Buffer.from(await b.arrayBuffer())).toEqual(file.bytes)
        }
      }
      expect(await f.json(`/api/hub/v1/repos/acme/demo/commits/${ref.commitId}`)).toMatchObject({
        gitTreeOid: treeSha,
      })
      const opened = (await f.json("/api/sandboxes/open", "POST", {
        kind: "repo",
        org: "acme",
        repo: "demo",
      })) as {
        sandbox: {
          id: string
        }
      }
      f.setCookie(await f.login("alice"))
      const fork = (await f.json(`/api/sandboxes/${opened.sandbox.id}/fork`, "POST", {})) as {
        sandbox: {
          id: string
        }
      }
      const storageFork = (await f.json(`/api/hub/v1/sandboxes/${fork.sandbox.id}`)) as {
        mounts: Array<{
          baseCommitId: string
        }>
        overlay: unknown[]
      }
      expect(storageFork.mounts[0]?.baseCommitId).toBe(ref.commitId)
      expect(storageFork.overlay).toEqual([])
      f.setCookie(await f.login())
      const later = (await f.json("/api/hub/v1/repos/acme/demo/commits", "POST", {
        baseCommitId: ref.commitId,
        expectedHeadCommitId: ref.commitId,
        targetRef: "release/x",
        message: "later work",
        delta: [],
      })) as {
        commitId: string
      }
      expect((await f.request("/api/repos/acme/demo/add", "POST")).status).toBe(200)
      expect(
        await f.json("/api/repos/acme/demo/add/launch", "POST", { requestId: status.requestId }),
      ).toMatchObject({ state: "ready" })
      expect(await f.json("/api/hub/v1/repos/acme/demo/refs/release/x")).toMatchObject({
        commitId: later.commitId,
      })
    } finally {
      await f.close()
    }
  }, 120000)
  it("rolls back every first-install record when SQLite rejects the receipt publication", async () => {
    const f = await fixture()
    try {
      const accepted = (await f.json("/api/repos/acme/demo/add", "POST")) as { requestId: string }
      f.sql((db) =>
        db.exec(
          "CREATE TRIGGER fail_source_publication BEFORE INSERT ON citc_kv WHEN NEW.ns = 'source_snapshot' BEGIN SELECT RAISE(ABORT, 'injected publication failure'); END",
        ),
      )
      const failed = await f.request("/api/repos/acme/demo/add/launch", "POST", {
        requestId: accepted.requestId,
      })
      expect(failed.status).toBe(503)
      expect(await f.json("/api/repos/acme/demo/source")).toMatchObject({
        state: "failed",
        retryable: true,
        requestId: accepted.requestId,
      })
      expect(await f.json("/api/hub/v1/repos")).toEqual({ repos: [] })
      expect((await f.request("/api/hub/v1/sandboxes/main-acme-demo")).status).toBe(404)
      expect((await f.request("/api/hub/v1/repos/acme/demo/refs/release/x")).status).toBe(403)
      expect(
        (await f.request("/api/sandboxes/open", "POST", { kind: "repo", org: "acme", repo: "demo" })).status,
      ).toBe(409)
      f.sql((db) => {
        const rows = db
          .prepare(
            "SELECT ns,k FROM citc_kv WHERE ns IN ('repo','acl','ref','commit','sandbox','source_snapshot','repository_bootstrap')",
          )
          .all()
        expect(rows).toEqual([])
        db.exec("DROP TRIGGER fail_source_publication")
      })
      await f.restart()
      expect(
        await f.json("/api/repos/acme/demo/add/launch", "POST", { requestId: accepted.requestId }),
      ).toMatchObject({ state: "ready", sourceCommitOid: commitSha })
      expect(f.seen.filter((path) => path === "/repos/acme/demo")).toHaveLength(1)
    } finally {
      await f.close()
    }
  }, 60000)
  it("refuses an existing different default branch without moving its main", async () => {
    const f = await fixture()
    try {
      const created = await f.request("/api/hub/v1/repos", "POST", {
        org: "acme",
        name: "demo",
        visibility: "public",
        defaultBranch: "main",
      })
      expect(created.status).toBe(201)
      const original = await f.json("/api/hub/v1/repos/acme/demo/refs/main")
      const accepted = (await f.json("/api/repos/acme/demo/add", "POST")) as {
        requestId: string
      }
      expect(
        (await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: accepted.requestId }))
          .status,
      ).toBe(409)
      expect(await f.json("/api/repos/acme/demo/source")).toMatchObject({
        state: "failed",
        retryable: false,
        canResume: false,
      })
      expect(await f.json("/api/hub/v1/repos/acme/demo/refs/main")).toEqual(original)
      expect((await f.request("/api/hub/v1/repos/acme/demo/refs/release/x")).status).toBe(404)
      const manifest = await f.json(`/api/hub/v1/repos/acme/demo/commits/${original.commitId}/tree.json`)
      expect(manifest.entries).toEqual([])
    } finally {
      await f.close()
    }
  }, 60000)
  it.each(["private", "identity"])(
    "refuses %s upstream before source storage",
    async (fault) => {
      const f = await fixture("")
      try {
        f.setFault(fault)
        const a = (await f.json("/api/repos/acme/demo/add", "POST")) as {
          requestId: string
        }
        const r = await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: a.requestId })
        expect(r.status).toBe(409)
        expect(await r.json()).toMatchObject({
          error: "not_public",
          message: "Public repository source unavailable.",
        })
        expect(await f.json("/api/hub/v1/repos")).toEqual({ repos: [] })
        expect(await f.json("/api/repos/acme/demo/source")).toMatchObject({
          state: "failed",
          retryable: false,
          canResume: false,
        })
        expect(
          (await f.request("/api/repos/acme/demo/add/launch", "POST", { requestId: a.requestId })).status,
        ).toBe(409)
        expect(await (await f.request("/api/repos/acme/demo/admission", "GET", undefined, { cookie: "" })).json()).toEqual({ approved: false })
        expect(f.seen).toEqual(["/repos/acme/demo"])
      } finally {
        await f.close()
      }
    },
    60000,
  )
})

// Opt-in real installed native daemon; loopback NFS transport only, never a host mount.
it.skipIf(process.env.SFS_NATIVE_SMOKE !== "1")(
  "native SFS hydrates a newly imported fork and caches exact source bytes",
  async () => {
    const f = await fixture()
    let daemon: ReturnType<typeof spawn> | undefined
    let nativeProxy: ReturnType<typeof createServer> | undefined
    try {
      const accepted = (await f.json("/api/repos/acme/demo/add", "POST")) as { requestId: string }
      expect(
        await f.json("/api/repos/acme/demo/add/launch", "POST", { requestId: accepted.requestId }),
      ).toMatchObject({ state: "ready" })
      const opened = (await f.json("/api/sandboxes/open", "POST", {
        kind: "repo",
        org: "acme",
        repo: "demo",
      })) as { sandbox: { id: string } }
      f.setCookie(await f.login("alice"))
      const fork = (await f.json(`/api/sandboxes/${opened.sandbox.id}/fork`, "POST", {})) as {
        sandbox: { id: string }
      }
      const now = Date.now()
      const token = signAuthToken(deriveCitcHubSecret(f.server.auth.sessionSecret), {
        actor: "alice",
        sandbox: fork.sandbox.id,
        repos: ["acme/demo"],
        iatMs: now,
        expMs: now + 60_000,
      })
      const hubRequest = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(f.server.url + "/api/hub/v1/" + path, {
          ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
        })
        expect(response.ok).toBe(true)
        return response.json() as Promise<any>
      }
      const nativeBytes = Buffer.from("native verified draft\n")
      const uploaded = await hubRequest("blobs/auto", { method: "PUT", body: new Uint8Array(nativeBytes) })
      const initialSandbox = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      await hubRequest(`sandboxes/${fork.sandbox.id}/overlay`, { method: "PUT", body: JSON.stringify({
        expectedGeneration: initialSandbox.generation,
        overlay: [{ repoId: "acme/demo", path: "README.md", op: "put", sha256: uploaded.sha256, mode: 0o100600 }],
      }) })
      const verifiedTree = digest("tree", tree(root.map(entry => entry.path === "README.md"
        ? { ...entry, sha: digest("blob", nativeBytes) } : entry)))
      let alternateScope: { id: string; token: string } | undefined
      let failUnacceptedFlush = false
      let denyNextReplay = false
      let loseAcceptedReply = false
      let loseRejectedReply = false
      nativeProxy = createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        if (failUnacceptedFlush && req.method === "PUT" && req.url?.endsWith("/overlay")) {
          failUnacceptedFlush = false
          res.writeHead(503, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "faulty transport before publication" }))
          return
        }
        if (denyNextReplay && req.url?.endsWith("/commits/verified-tree")) {
          denyNextReplay = false
          res.writeHead(403, { "content-type": "application/json" })
          res.end(JSON.stringify({ tag: "HubPermissionError", error: "denied" }))
          return
        }
        const method = req.method ?? "GET"
        const response = await fetch(f.server.url + "/api/hub" + req.url, {
          method, headers: { authorization: `Bearer ${alternateScope && req.url?.startsWith(`/v1/sandboxes/${alternateScope.id}`) ? alternateScope.token : token}`, "content-type": "application/json" },
          ...(method === "GET" || method === "HEAD" ? {} : { body: new Uint8Array(Buffer.concat(chunks)) }),
        })
        const body = Buffer.from(await response.arrayBuffer())
        if (loseRejectedReply && req.url?.endsWith("/commits/verified-tree") && response.status === 400) {
          loseRejectedReply = false
          res.destroy()
          return
        }
        if (loseAcceptedReply && req.url?.endsWith("/commits/verified-tree") && response.status === 201) {
          loseAcceptedReply = false
          res.destroy() // Accepted authoritative write; native never receives its receipt.
          return
        }
        res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" })
        res.end(body)
      })
      await new Promise<void>(resolve => nativeProxy!.listen(0, "127.0.0.1", resolve))
      const nativeHubUrl = `http://127.0.0.1:${(nativeProxy.address() as { port: number }).port}`
      const ctlToken = randomUUID()
      const binary = process.env.SFS_NATIVE_BINARY ?? "sfs"
      const cache = join(f.directory, "native-cache")
      daemon = spawn(
        binary,
        [
          "daemon",
          "--hub",
          nativeHubUrl,
          "--actor",
          "alice",
          "--token",
          token,
          "--sandbox",
          fork.sandbox.id,
          "--cache",
          cache,
          "--cache-max-bytes",
          "1048576",
          "--overlay-dir",
          join(f.directory, "native-overlay"),
          "--mode",
          "nfs",
          "--nfs-port",
          "0",
          "--ctl-port",
          "0",
          "--ctl-token",
          ctlToken,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
      const awaitReady = () => new Promise<{ ctlPort: number; hydratedOverlayEntries: number }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Native daemon did not become ready.")), 15_000)
          let output = ""
          daemon!.on("error", () => {
            clearTimeout(timer)
            reject(new Error("Native daemon could not start."))
          })
          daemon!.on("exit", (code) => {
            clearTimeout(timer)
            reject(new Error(`Native daemon stopped before readiness (${code}).`))
          })
          daemon!.stdout!.on("data", (chunk) => {
            output += chunk.toString()
            for (const line of output.split("\n")) {
              if (line.startsWith('{"ready":true')) {
                clearTimeout(timer)
                resolve(JSON.parse(line))
              }
            }
          })
        },
      )
      let ready = await awaitReady()
      expect(ready.hydratedOverlayEntries).toBe(1)
      const run = (command: string, ...args: string[]) =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(
            binary,
            [command, "--ctl", `http://127.0.0.1:${ready.ctlPort}`, "--ctl-token", ctlToken, ...args],
            { stdio: ["ignore", "pipe", "pipe"] },
          )
          let output = ""
          child.stdout!.on("data", (chunk) => {
            output += chunk.toString()
          })
          child.on("error", () => reject(new Error("Native control command could not start.")))
          child.on("exit", (code) =>
            code === 0 ? resolve(output) : reject(new Error(`Native control command failed (${code}).`)),
          )
        })
      expect(JSON.parse(await run("prefetch", "acme/demo"))).toMatchObject({ prefetched: 2 })
      expect(JSON.parse(await run("prefetch", "acme/demo", "nested"))).toMatchObject({ prefetched: 1 })
      for (const file of files.filter((f) => f.mode !== "120000")) {
        const bytes = await readFile(join(cache, file.sha256))
        expect(bytes).toEqual(file.bytes)
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256)
      }
      const stats = JSON.parse(await run("stats"))
      expect(stats).toMatchObject({
        actor: "alice",
        sandboxId: fork.sandbox.id,
        hydratedOk: true,
        mountedRepos: 1,
        fetchErrors: 0,
        cacheCorruptions: 0,
      })
      expect(stats.batchPrefetches).toBeGreaterThanOrEqual(2)
      expect(stats.manifestsLoaded).toBeGreaterThanOrEqual(1)
      let before = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      // A lost deterministic rejection must reconcile after restart and permit
      // subsequent work; generic denial cannot serve as this proof.
      loseRejectedReply = true
      await expect(run("commit", "acme/demo", "-m", "lost metadata rejection", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(true)
      const rejectionArgs = daemon.spawnargs.slice(1)
      const restart = async () => {
        const exited = new Promise<void>(resolve => daemon!.once("exit", () => resolve()))
        daemon!.kill("SIGKILL")
        await exited
        daemon = spawn(binary, rejectionArgs, { stdio: ["ignore", "pipe", "pipe"] })
        ready = await awaitReady()
      }
      await restart()
      expect(JSON.parse(await run("status", "acme/demo"))).toMatchObject({ publicationFrozen: false })
      // Correct the original POSIX-only mode through the real scoped draft API.
      const stopForModeFix = new Promise<void>(resolve => daemon!.once("exit", () => resolve()))
      daemon.kill("SIGKILL")
      await stopForModeFix
      const rejectedDraft = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      await hubRequest(`sandboxes/${fork.sandbox.id}/overlay`, { method: "PUT", body: JSON.stringify({
        expectedGeneration: rejectedDraft.generation,
        overlay: [{ repoId: "acme/demo", path: "README.md", op: "put", sha256: uploaded.sha256, mode: 0o100644 }],
      }) })
      daemon = spawn(binary, rejectionArgs, { stdio: ["ignore", "pipe", "pipe"] })
      ready = await awaitReady()
      before = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      failUnacceptedFlush = true
      await expect(run("flush")).rejects.toThrow()
      await expect(run("commit", "acme/demo", "-m", "unresolved flush must refuse", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      // Hydration must recover the unresolved flush from its persisted next-generation mount index.
      await restart()
      const stillUnresolved = await fetch(`http://127.0.0.1:${ready.ctlPort}/ctl/commit-verified/acme/demo`, {
        method: "POST",
        headers: { authorization: `Bearer ${ctlToken}`, "content-type": "application/json" },
        body: JSON.stringify({ message: "unresolved flush after restart", expectedGitTreeOid: verifiedTree }),
      })
      expect(stillUnresolved.status).toBe(503)
      expect(await stillUnresolved.json()).toMatchObject({ reason: "FlushOutcomeUnknown" })
      expect((await hubRequest(`sandboxes/${fork.sandbox.id}`)).generation).toBe(before.generation)
      await run("flush")
      before = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      const originalInstance = JSON.parse(await run("status", "acme/demo")).instanceId
      await expect(run("commit", "acme/demo", "-m", "wrong tree", "--expected-git-tree-oid", treeSha)).rejects.toThrow()
      expect((await hubRequest(`sandboxes/${fork.sandbox.id}`)).generation).toBe(before.generation)
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(false)
      loseAcceptedReply = true
      await expect(run("commit", "acme/demo", "-m", "verified native", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      expect(JSON.parse(await run("stats")).generation).toBe(before.generation)
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(true)
      await expect(run("flush")).rejects.toThrow()
      await expect(run("commit", "acme/demo", "-m", "different request", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      denyNextReplay = true
      await expect(run("commit", "acme/demo", "-m", "verified native", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(true)
      const nativeCommit = JSON.parse(await run("commit", "acme/demo", "-m", "verified native", "--expected-git-tree-oid", verifiedTree))
      expect(nativeCommit.sandboxGeneration).toBe(before.generation + 1)
      expect(JSON.parse(await run("status", "acme/demo")).instanceId).toBe(originalInstance)
      const saved = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      expect(saved.overlay).toEqual([])
      expect(saved.mounts[0].baseCommitId).toBe(nativeCommit.commitId)
      expect(saved.mounts[0].forkBaseCommitId).toBe(initialSandbox.mounts[0].forkBaseCommitId)
      expect(JSON.parse(await run("stats")).generation).toBe(nativeCommit.sandboxGeneration)
      await run("flush")
      const second = JSON.parse(await run("commit", "acme/demo", "-m", "second verified native", "--expected-git-tree-oid", verifiedTree))
      expect(second.sandboxGeneration).toBeGreaterThan(nativeCommit.sandboxGeneration)
      loseAcceptedReply = true
      await expect(run("commit", "acme/demo", "-m", "restart reconciliation", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      const finalSaved = await hubRequest(`sandboxes/${fork.sandbox.id}`)
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(true)
      const nativeArgs = daemon.spawnargs.slice(1)
      const crashed = new Promise<void>(resolve => daemon!.once("exit", () => resolve()))
      daemon.kill("SIGKILL")
      await crashed
      daemon = spawn(binary, nativeArgs, { stdio: ["ignore", "pipe", "pipe"] })
      ready = await awaitReady()
      expect(ready.hydratedOverlayEntries).toBe(0)
      expect(JSON.parse(await run("status", "acme/demo")).baseCommitId).toBe(finalSaved.mounts[0].baseCommitId)
      await run("flush")
      // A different live sandbox must not expose A while A has an unresolved
      // persisted intent. Its own filesystem remains usable and unfrozen.
      loseAcceptedReply = true
      await expect(run("commit", "acme/demo", "-m", "pending target rebind", "--expected-git-tree-oid", verifiedTree)).rejects.toThrow()
      const other = await f.json("/api/sandboxes/open", "POST", { kind: "empty" }) as { sandbox: { id: string } }
      const issuedAt = Date.now()
      alternateScope = { id: other.sandbox.id, token: signAuthToken(deriveCitcHubSecret(f.server.auth.sessionSecret), {
        actor: "alice", sandbox: other.sandbox.id, repos: [], iatMs: issuedAt, expMs: issuedAt + 60_000,
      }) }
      const stopForRebind = new Promise<void>(resolve => daemon!.once("exit", () => resolve()))
      daemon.kill("SIGKILL")
      await stopForRebind
      const otherArgs = [...nativeArgs]
      otherArgs[otherArgs.indexOf("--sandbox") + 1] = other.sandbox.id
      daemon = spawn(binary, otherArgs, { stdio: ["ignore", "pipe", "pipe"] })
      ready = await awaitReady()
      const deniedRebind = await fetch(`http://127.0.0.1:${ready.ctlPort}/ctl/rebind`, { method: "POST",
        headers: { authorization: `Bearer ${ctlToken}`, "content-type": "application/json" }, body: JSON.stringify({ sandboxId: fork.sandbox.id }) })
      expect(deniedRebind.ok).toBe(false)
      expect(await deniedRebind.json()).toMatchObject({ reason: "PendingTargetCommit" })
      expect(JSON.parse(await run("stats"))).toMatchObject({ sandboxId: other.sandbox.id, hydratedOk: true, mountedRepos: 0 })
      await run("flush")
      const stopOther = new Promise<void>(resolve => daemon!.once("exit", () => resolve()))
      daemon.kill("SIGKILL")
      await stopOther
      daemon = spawn(binary, nativeArgs, { stdio: ["ignore", "pipe", "pipe"] })
      ready = await awaitReady()
      expect(JSON.parse(await run("status", "acme/demo")).publicationFrozen).toBe(false)
    } finally {
      if (daemon?.pid !== undefined && daemon.exitCode === null) {
        const stopped = new Promise<void>((resolve) => daemon!.once("exit", () => resolve()))
        daemon.kill("SIGTERM")
        const timer = setTimeout(() => daemon!.kill("SIGKILL"), 5_000)
        await stopped
        clearTimeout(timer)
      }
      if (nativeProxy) await new Promise<void>(resolve => nativeProxy!.close(() => resolve()))
      await f.close()
    }
  },
  90_000,
)
