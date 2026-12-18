import * as SandboxRuntime from "@smthrs/harness/Sandbox"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import type { SandboxExecResponse, User } from "../src/protocol/Schemas.ts"
import { signUserToken } from "../worker/Auth.ts"
import {
  CODE_MODE_SDK_CATALOG,
  handleCodeModeMcp,
  searchCatalog,
  type SandboxTerminalBridge,
} from "../worker/CodeModeMcp.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { handleRequest } from "../worker/Router.ts"

const makeUser = (login: string, role: "maintainer" | "user" = "user"): User => ({
  id: `fixture:${login}`,
  login,
  role,
  avatarUrl: "",
})

type McpToolResult = {
  readonly isError?: boolean
  readonly tools?: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly inputSchema?: { readonly properties?: Record<string, { readonly description?: string }> }
  }>
  readonly content?: ReadonlyArray<{ readonly text: string }>
}

const parseToolJson = <T,>(result: McpToolResult): T =>
  JSON.parse(result.content![0]!.text) as T

const setupCloudFixture = async (
  ci?: SandboxTerminalBridge["ci"],
  options?: { readonly approved?: boolean },
) => {
  const store = makeMemoryHubStore()
  let approved = options?.approved ?? true
  const hub = new HubCore({
    store,
    admission: { isApproved: () => approved, canProvision: () => true },
    limits: { maxSandboxes: 10, maxForksPerDay: 20, maxComputeMinutesPerDay: 120 },
  })
  const alice = makeUser("alice", "user")
  const bob = makeUser("bob", "user")
  const maintainer = makeUser("will", "maintainer")
  const main = await Effect.runPromise(
    hub.openSandbox(alice, { kind: "repo", org: "fixture", repo: "mcp" }),
  )
  const previewFork = await Effect.runPromise(
    hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "preview-branch" }),
  )
  const emptyBox = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
  const aliceCloudId = `cloud-${crypto.randomUUID()}`
  const aliceCloud = await Effect.runPromise(
    hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "cloud-branch" }, aliceCloudId),
  )
  const maintainerCloudId = `cloud-${crypto.randomUUID()}`
  const maintainerCloud = await Effect.runPromise(
    hub.forkSandbox(maintainer, { sourceSandboxId: main.id, branch: "maint-cloud" }, maintainerCloudId),
  )
  const terminal: SandboxTerminalBridge = {
    exec: () => Effect.die("Unexpected terminal.exec"),
    screen: () => Effect.die("Unexpected terminal.screen"),
    send: () => Effect.die("Unexpected terminal.send"),
    ...(ci ? { ci } : {}),
  }
  const rpc = async (actor: User, method: string, params?: Record<string, unknown>) => {
    const response = await Effect.runPromise(
      handleCodeModeMcp(hub, terminal, actor, {
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    )
    return response.result as McpToolResult
  }
  const execute = (actor: User, code: string, timeoutMs?: number) =>
    rpc(actor, "tools/call", {
      name: "smithers_execute",
      arguments: { code, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
    })
  return {
    hub,
    store,
    terminal,
    alice,
    bob,
    maintainer,
    main,
    previewFork,
    emptyBox,
    aliceCloud,
    maintainerCloud,
    setApproved: (value: boolean) => {
      approved = value
    },
    rpc,
    execute,
  }
}

/** Real loopback server, storage and terminal. Agents create snapshots; people merge. */
describe("Smithers Code Mode MCP Server", () => {
  it("discovers compact tools, creates a verified changeset and refuses merge even for a maintainer agent", async () => {
    const server = await startLocalServer({ port: 0, host: "127.0.0.1", publicApprovedRepositories: "fixture/mcp", repositoryProvisioners: "will",
      auth: { githubClientId: "", githubClientSecret: "", sessionSecret: "mcp-local-fixture-session-secret", allowDevLogin: false },
    })
    try {
      const token = async (login: string, role: "maintainer" | "user") => Effect.runPromise(signUserToken({ id: `fixture:${login}`, login, role, avatarUrl: "" }, server.auth.sessionSecret, 3600, "delegated"))
      const maintainer = await token("will", "maintainer")
      const contributor = await token("alice", "user")
      const http = async (path: string, actor: string, status: number, init?: RequestInit) => {
        const response = await fetch(`${server.url}${path}`, { ...init, redirect: "error", headers: {
          authorization: `Bearer ${actor}`, "content-type": "application/json", ...init?.headers,
        } })
        expect(response.status, path).toBe(status)
        return response
      }
      await http("/api/hub/v1/repos", maintainer, 201, { method: "POST", body: JSON.stringify({ org: "fixture", name: "mcp", visibility: "public" }) })
      const rpc = async (actor: string, method: string, params?: unknown) =>
        (await http("/api/mcp", actor, 200, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }) })).json() as Promise<{ result: { isError?: boolean; tools?: { name: string }[]; content?: { text: string }[] } }>
      const execute = (actor: string, code: string) => rpc(actor, "tools/call", { name: "smithers_execute", arguments: { code } })
      expect((await rpc(maintainer, "tools/list")).result.tools?.map((entry) => entry.name)).toEqual(["smithers_search", "smithers_execute"])
      const search = await rpc(maintainer, "tools/call", { name: "smithers_search", arguments: { query: "fork" } })
      expect(search.result.content?.[0]?.text).toContain("smithers.sandboxes.fork")
      const ciSearch = await rpc(maintainer, "tools/call", { name: "smithers_search", arguments: { query: "ci" } })
      expect(ciSearch.result.content?.[0]?.text).toContain("smithers.ci.check")
      const opened = await execute(contributor, `
        const main = await smithers.sandboxes.open({kind:"repo",org:"fixture",repo:"mcp"});
        const fork = await smithers.sandboxes.fork(main.id,"agent-change");
        const execution = await smithers.terminal.exec(fork.id,"printf MCP_LOCAL_OK");
        return {fork,execution};
      `)
      expect(opened.result.isError).not.toBe(true)
      const created = JSON.parse(opened.result.content![0]!.text) as { result: { fork: { id: string; branch: string }; execution: { exitCode: number; output: string } } }
      expect(created.result.execution).toMatchObject({ exitCode: 0, output: "MCP_LOCAL_OK" })
      const fork = created.result.fork
      const mountBody = await (await http(`/api/hub/v1/sandboxes/${fork.id}`, contributor, 200)).json() as { mounts: { ref: string; baseCommitId: string }[] }
      const mount = mountBody.mounts[0]!
      const blob = await (await http("/api/hub/v1/blobs/auto", contributor, 201, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: "real agent file\n" })).json() as { sha256: string }
      const commit = await (await http("/api/hub/v1/repos/fixture/mcp/commits", contributor, 201, { method: "POST", body: JSON.stringify({
        targetRef: mount.ref, baseCommitId: mount.baseCommitId, expectedHeadCommitId: mount.baseCommitId, message: "Agent file",
        delta: [{ op: "put", path: "agent.txt", sha256: blob.sha256, mode: 0o100644 }],
      }) })).json() as { commitId: string }
      const captured = await execute(contributor, `
        await smithers.sandboxes.commit(${JSON.stringify(fork.id)},{sha:${JSON.stringify(commit.commitId)},message:"Agent file"});
        return await smithers.changesets.create({sandboxId:${JSON.stringify(fork.id)},title:"Agent file",requestId:"mcp-request"});
      `)
      expect(captured.result.isError).not.toBe(true)
      const changeset = JSON.parse(captured.result.content![0]!.text) as { result: { id: string; storageSnapshot: { headCommitId: string } } }
      expect(changeset.result.storageSnapshot.headCommitId).toBe(commit.commitId)
      const before = await (await http("/api/hub/v1/repos/fixture/mcp/refs/main", maintainer, 200)).json()
      const blocked = await execute(maintainer, `return await smithers.changesets.merge(${JSON.stringify(changeset.result.id)});`)
      expect(blocked.result.isError).toBe(true)
      expect(blocked.result.content?.[0]?.text).toContain("A person must merge")
      expect(await (await http("/api/hub/v1/repos/fixture/mcp/refs/main", maintainer, 200)).json()).toEqual(before)
      const readonly = await execute(contributor, `const main=await smithers.sandboxes.open({kind:"repo",org:"fixture",repo:"mcp"}); return await smithers.terminal.exec(main.id,"printf READ_ONLY");`)
      expect(readonly.result.isError).toBe(true)
    } finally { await server.close() }
  })
})

describe("smithers.ci.check Code Mode SDK", () => {
  it("documents smithers.ci.check in catalog and tools/list while keeping existing tools compatible", async () => {
    const f = await setupCloudFixture()
    const listed = await f.rpc(f.alice, "tools/list")
    expect(listed.tools?.map((t) => t.name)).toEqual(["smithers_search", "smithers_execute"])
    expect(listed.tools?.[0]?.description).toContain("`ci`")
    expect(listed.tools?.[1]?.inputSchema?.properties?.["timeoutMs"]?.description).toContain("default 15000")
    expect(listed.tools?.[1]?.inputSchema?.properties?.["timeoutMs"]?.description).toContain("max 60000")

    const entry = CODE_MODE_SDK_CATALOG.find((e) => e.name === "smithers.ci.check")
    expect(entry).toBeDefined()
    expect(entry?.category).toBe("ci")
    expect(entry?.signature).toBe(
      "smithers.ci.check(sandboxId: string, requestId: string): Promise<{ exitCode: number; output: string; durationMs: number }>",
    )
    expect(entry?.description).toMatch(/unique.*UUID/i)
    expect(entry?.description).toMatch(/repeat/i)
    expect(entry?.description).toContain("exitCode === 0")
    expect(entry?.description).toContain("exitCode === -1")
    expect(entry?.description).toMatch(/ranking/i)
    expect(entry?.description).toMatch(/never starts/i)
    expect(entry?.description).toMatch(/no options/i)

    for (const query of ["ci", "ranking", "uuid", "check"]) {
      expect(searchCatalog(query).some((e) => e.name === "smithers.ci.check")).toBe(true)
    }
    const searched = await f.rpc(f.alice, "tools/call", { name: "smithers_search", arguments: { query: "ci" } })
    expect(searched.content?.[0]?.text).toContain("smithers.ci.check(sandboxId: string, requestId: string)")
  })

  it("accepts a direct hosted check without evaluating agent-supplied code", async () => {
    let calls = 0
    const f = await setupCloudFixture(() => Effect.sync(() => {
      calls++
      return { exitCode: -1, output: "pending", durationMs: 0 }
    }))
    const tools = await f.rpc(f.alice, "tools/list")
    expect(tools.tools?.map(t => t.name)).toContain("smithers_ci")
    const args = { sandboxId: f.aliceCloud.id, requestId: crypto.randomUUID() }
    const params = { name: "smithers_ci", arguments: args }
    expect(parseToolJson<SandboxExecResponse>(await f.rpc(f.alice, "tools/call", params)).exitCode).toBe(-1)
    expect((await f.rpc(f.bob, "tools/call", params)).isError).toBe(true)
    expect((await f.rpc(f.alice, "tools/call", { ...params, arguments: { ...args, command: "x" } })).isError).toBe(true)
    expect(calls).toBe(1)
  })

  it("exposes frozen smithers.ci.check over HTTP /api/mcp, passes canonical UUIDs, supports pending (-1) polling, and never creates sandboxes", async () => {
    const calls: Array<{ sandboxId: string; requestId: string }> = []
    const responses: Array<SandboxExecResponse> = [
      { exitCode: -1, output: "CI still running (25% risk checked)", durationMs: 1200 },
      { exitCode: 0, output: "All required checks passed", durationMs: 4200 },
      { exitCode: 1, output: "test/auth.test.ts failed", durationMs: 950 },
    ]
    const f = await setupCloudFixture((sandboxId, requestId) =>
      Effect.sync(() => {
        calls.push({ sandboxId, requestId })
        return responses[calls.length - 1]!
      }),
    )
    const beforeCount = (await Effect.runPromise(f.store.listSandboxes())).length

    // Exercise real HTTP /api/mcp route through Router.ts
    const auth = { sessionSecret: "ci-mcp-router-secret", maintainerLogins: new Set(["will"]), allowDevLogin: false }
    const token = await Effect.runPromise(signUserToken(f.alice, auth.sessionSecret, 3600, "delegated"))
    const reqV4 = crypto.randomUUID()
    const postMcp = async (code: string) => {
      const res = await Effect.runPromise(handleRequest(new Request("https://fixture/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "smithers_execute", arguments: { code } } }),
      }), { hub: f.hub, auth, terminal: f.terminal, ws: { upgrade: () => Effect.die("Unexpected WS") } }))
      expect(res.status).toBe(200)
      return ((await res.json()) as { result: McpToolResult }).result
    }

    const surface = await postMcp(`
      return {
        keys: Object.keys(smithers.ci),
        frozen: Object.isFrozen(smithers.ci),
        arity: smithers.ci.check.length,
        first: await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(reqV4)}),
      };
    `)
    expect(surface.isError).not.toBe(true)
    const firstPayload = parseToolJson<{
      result: { keys: Array<string>; frozen: boolean; arity: number; first: SandboxExecResponse }
    }>(surface)
    expect(firstPayload.result).toEqual({
      keys: ["check"],
      frozen: true,
      arity: 2,
      first: { exitCode: -1, output: "CI still running (25% risk checked)", durationMs: 1200 },
    })

    // Client repeats the exact same (sandboxId, requestId) call after pending (-1)
    const repeated = await postMcp(
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(reqV4)});`,
    )
    expect(repeated.isError).not.toBe(true)
    expect(parseToolJson<{ result: SandboxExecResponse }>(repeated).result).toEqual({
      exitCode: 0,
      output: "All required checks passed",
      durationMs: 4200,
    })

    // Fresh canonical UUIDv7 for a failed run on maintainer's own cloud fork
    const reqV7 = "0195a3b4-7c20-7d12-8a3f-123456789abc"
    const failedRun = await f.execute(
      f.maintainer,
      `return await smithers.ci.check(${JSON.stringify(f.maintainerCloud.id)}, ${JSON.stringify(reqV7)});`,
    )
    expect(failedRun.isError).not.toBe(true)
    expect(parseToolJson<{ result: SandboxExecResponse }>(failedRun).result).toEqual({
      exitCode: 1,
      output: "test/auth.test.ts failed",
      durationMs: 950,
    })

    expect(calls).toEqual([
      { sandboxId: f.aliceCloud.id, requestId: reqV4 },
      { sandboxId: f.aliceCloud.id, requestId: reqV4 },
      { sandboxId: f.maintainerCloud.id, requestId: reqV7 },
    ])
    expect((await Effect.runPromise(f.store.listSandboxes())).length).toBe(beforeCount)
  })

  it("enforces paidBox prefix, running state, ownership/drive permissions, admission, canonical UUIDs, and no extra options before reaching bridge", async () => {
    let bridgeCalls = 0
    const f = await setupCloudFixture(() =>
      Effect.sync(() => {
        bridgeCalls += 1
        return { exitCode: 0, output: "unexpected", durationMs: 1 }
      }),
    )
    const validUuid = crypto.randomUUID()
    const beforeCount = (await Effect.runPromise(f.store.listSandboxes())).length

    // Non-cloud sandboxes and malformed sandboxIds
    for (const badId of [
      f.main.id,
      f.previewFork.id,
      f.emptyBox.id,
      "",
      "cloud-",
      `CLOUD-${crypto.randomUUID()}`,
      ` cloud-${crypto.randomUUID()}`,
    ]) {
      const res = await f.execute(
        f.alice,
        `return await smithers.ci.check(${JSON.stringify(badId)}, ${JSON.stringify(validUuid)});`,
      )
      expect(res.isError, `bad sandboxId ${JSON.stringify(badId)}`).toBe(true)
      expect(parseToolJson<{ error: string }>(res).error).toMatch(/prepaid cloud fork/i)
    }

    // Non-string sandboxId
    const nonStringId = await f.execute(
      f.alice,
      `return await smithers.ci.check(null, ${JSON.stringify(validUuid)});`,
    )
    expect(nonStringId.isError).toBe(true)

    // Non-existent cloud sandbox fails cleanly with non-empty message
    const missing = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(`cloud-${crypto.randomUUID()}`)}, ${JSON.stringify(validUuid)});`,
    )
    expect(missing.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(missing).error.length).toBeGreaterThan(0)

    // Non-canonical / invalid UUID requestIds
    for (const badUuid of [
      "",
      "mcp-request",
      validUuid.toUpperCase(),
      validUuid.replaceAll("-", ""),
      ` ${validUuid}`,
      `${validUuid} `,
      `{${validUuid}}`,
      `urn:uuid:${validUuid}`,
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "550e8400-e29b-01d4-a716-446655440000",
      "550e8400-e29b-91d4-a716-446655440000",
      "550e8400-e29b-41d4-0716-446655440000",
    ]) {
      const res = await f.execute(
        f.alice,
        `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(badUuid)});`,
      )
      expect(res.isError, `bad requestId ${JSON.stringify(badUuid)}`).toBe(true)
      expect(parseToolJson<{ error: string }>(res).error).toMatch(/canonical lowercase UUID/i)
    }

    // Reject general options passed as extra arguments
    const withOptions = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(validUuid)}, { skip: ["lint"] });`,
    )
    expect(withOptions.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(withOptions).error).toMatch(/no options/i)

    // Other users and even maintainers cannot run CI on another person's prepaid cloud fork
    for (const actor of [f.bob, f.maintainer]) {
      const denied = await f.execute(
        actor,
        `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
      )
      expect(denied.isError, `actor ${actor.login}`).toBe(true)
    }

    // Withdrawn repository admission blocks CI
    f.setApproved(false)
    const unadmitted = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(unadmitted.isError).toBe(true)
    f.setApproved(true)

    // Stopping, stopped, and recovery-required cloud forks are refused
    const pendingStop = await Effect.runPromise(
      f.hub.requestStopSandbox(f.alice, f.aliceCloud.id, f.aliceCloud.id.slice("cloud-".length)),
    )
    const stoppingRes = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(stoppingRes.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(stoppingRes).error).toContain("stopping")

    await Effect.runPromise(
      f.hub.finalizeStopSandbox(
        f.alice,
        f.aliceCloud.id,
        {
          sandboxId: f.aliceCloud.id,
          operationId: pendingStop.stopOperationId!,
          checkpointKind: "pristine",
          checkpointId: "pristine",
          computeStopped: true,
        },
        f.aliceCloud.id.slice("cloud-".length),
      ),
    )
    const stoppedRes = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(stoppedRes.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(stoppedRes).error).toContain("stopped")

    const recoveryCloudId = `cloud-${crypto.randomUUID()}`
    const recoveryCloud = await Effect.runPromise(
      f.hub.forkSandbox(f.alice, { sourceSandboxId: f.main.id, branch: "recovery-cloud" }, recoveryCloudId),
    )
    const recoveryPending = await Effect.runPromise(
      f.hub.requestStopSandbox(f.alice, recoveryCloud.id, recoveryCloud.id.slice("cloud-".length)),
    )
    await Effect.runPromise(
      f.hub.finalizeStopSandbox(
        f.alice,
        recoveryCloud.id,
        {
          sandboxId: recoveryCloud.id,
          operationId: recoveryPending.stopOperationId!,
          outcome: "compute-absent",
          computeStopped: true,
          absenceVerified: true,
          checkpointAvailable: false,
        },
        recoveryCloud.id.slice("cloud-".length),
      ),
    )
    const recoveryRes = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(recoveryCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(recoveryRes.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(recoveryRes).error).toContain("Recovery required")

    expect(bridgeCalls).toBe(0)
    expect((await Effect.runPromise(f.store.listSandboxes())).length).toBe(beforeCount + 1)
  })

  it("fails safely when terminal.ci is unavailable or bridge rejects", async () => {
    const validUuid = crypto.randomUUID()
    const noBridge = await setupCloudFixture(undefined)
    const unavailable = await noBridge.execute(
      noBridge.alice,
      `return await smithers.ci.check(${JSON.stringify(noBridge.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(unavailable.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(unavailable).error).toMatch(/not available/i)

    const bridgeFails = await setupCloudFixture(() =>
      Effect.fail(new Error("Cloud session is not running.")),
    )
    const rejected = await bridgeFails.execute(
      bridgeFails.alice,
      `return await smithers.ci.check(${JSON.stringify(bridgeFails.aliceCloud.id)}, ${JSON.stringify(validUuid)});`,
    )
    expect(rejected.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(rejected).error).toContain("Cloud session is not running.")
  })

  it("handles smithers_execute timeout cleanly with actionable retry guidance for in-flight and polling CI calls", async () => {
    let attempt = 0
    const seen: Array<{ sandboxId: string; requestId: string }> = []
    const f = await setupCloudFixture((sandboxId, requestId) =>
      Effect.tryPromise({
        try: async (): Promise<SandboxExecResponse> => {
          seen.push({ sandboxId, requestId })
          attempt += 1
          if (attempt === 1) {
            // Exceeds 100ms timeout, then rejects after timeout to verify no unhandled rejection leaks
            await new Promise((resolve) => setTimeout(resolve, 180))
            throw new Error("late bridge reject")
          }
          if (attempt === 2) {
            return { exitCode: -1, output: "Still running", durationMs: 50 }
          }
          return { exitCode: 0, output: "Passed on repeat", durationMs: 250 }
        },
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }),
    )

    // 1. In-flight CI call exceeds timeoutMs even when UUID is created inside snippet
    const timedOut = await f.execute(
      f.alice,
      `const reqId = crypto.randomUUID(); return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, reqId);`,
      100,
    )
    expect(timedOut.isError).toBe(true)
    const timeoutErr = parseToolJson<{ error: string }>(timedOut).error
    const generatedUuid = seen[0]!.requestId
    expect(timeoutErr).toContain(f.aliceCloud.id)
    expect(timeoutErr).toContain(generatedUuid)
    expect(timeoutErr).toContain("not a CI pass")
    expect(timeoutErr).toContain("same sandboxId and requestId")
    expect(timeoutErr).toContain("exitCode !== -1")

    // 2. Polling loop receives exitCode -1, then times out during sleep; post-timeout SDK calls are blocked
    const loopTimedOut = await f.execute(
      f.alice,
      `
        let res = await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(generatedUuid)});
        if (res.exitCode === -1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          res = await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(generatedUuid)});
        }
        return res;
      `,
      100,
    )
    expect(loopTimedOut.isError).toBe(true)
    const loopErr = parseToolJson<{ error: string }>(loopTimedOut).error
    expect(loopErr).toContain(f.aliceCloud.id)
    expect(loopErr).toContain(generatedUuid)

    // Wait past the abandoned sleep & late rejection to confirm no post-timeout bridge call or unhandled rejection
    await new Promise((resolve) => setTimeout(resolve, 320))
    expect(seen).toHaveLength(2)

    // 3. Repeating the exact same (sandboxId, requestId) call succeeds cleanly
    const completed = await f.execute(
      f.alice,
      `return await smithers.ci.check(${JSON.stringify(f.aliceCloud.id)}, ${JSON.stringify(generatedUuid)});`,
    )
    expect(completed.isError).not.toBe(true)
    expect(parseToolJson<{ result: SandboxExecResponse }>(completed).result).toEqual({
      exitCode: 0,
      output: "Passed on repeat",
      durationMs: 250,
    })

    // 4. Non-CI timeout preserves classic timeout message; non-finite timeoutMs falls back safely
    const plainTimeout = await f.execute(
      f.alice,
      `await new Promise((resolve) => setTimeout(resolve, 300)); return "late";`,
      100,
    )
    expect(plainTimeout.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(plainTimeout).error).toBe("Code Mode execution timed out after 100ms")

    const nanTimeout = await f.execute(f.alice, `return "ok";`, Number.NaN)
    expect(nanTimeout.isError).not.toBe(true)
    expect(parseToolJson<{ result: string }>(nanTimeout).result).toBe("ok")
  })
})

describe("Code Mode WASM isolation & LocalServer fail-closed defaults (P0-1)", () => {
  it("blocks constructor(\"return process\")(), prototype pollution, module loading, ctx.done spoofing, and sync loops", async () => {
    const f = await setupCloudFixture()

    const ctorEscape = await f.execute(
      f.alice,
      'return (async function(){}).constructor("return process")();',
    )
    expect(ctorEscape.isError).toBe(true)

    const protoCtorEscape = await f.execute(
      f.alice,
      'return ({}).constructor.constructor("return typeof process")();',
    )
    if (!protoCtorEscape.isError) {
      expect(parseToolJson<{ result: unknown }>(protoCtorEscape).result).toBe("undefined")
    }

    const hostProcessAttempt = await f.execute(
      f.alice,
      'return ({}).constructor.constructor("return process")();',
    )
    expect(hostProcessAttempt.isError).toBe(true)

    const polluted = await f.execute(
      f.alice,
      'Object.prototype.codeModePolluted = "yes"; return "ok";',
    )
    expect(polluted.isError).toBe(true)
    expect((Object.prototype as Record<string, unknown>)["codeModePolluted"]).toBeUndefined()

    const dunderPolluted = await f.execute(
      f.alice,
      '({}).__proto__.codeModeDunderPolluted = "yes"; return "ok";',
    )
    expect(dunderPolluted.isError).toBe(true)
    expect((Object.prototype as Record<string, unknown>)["codeModeDunderPolluted"]).toBeUndefined()

    const importAttempt = await f.execute(
      f.alice,
      'return await import("node:fs");',
    )
    expect(importAttempt.isError).toBe(true)

    const spoofAttempt = await f.execute(
      f.alice,
      'const c = ({}).constructor.constructor("return ctx")(); c.done("spoofed"); return "normal";',
    )
    expect(spoofAttempt.isError).toBe(true)

    const syncLoop = await f.execute(f.alice, "while (true) {}", 100)
    expect(syncLoop.isError).toBe(true)

    const withLogs = await f.execute(
      f.alice,
      'console.log("hi", { a: 1 }); console.warn("w"); console.error("e"); return 42;',
    )
    expect(withLogs.isError).not.toBe(true)
    expect(parseToolJson<{ result: number; logs: Array<string> }>(withLogs)).toEqual({
      result: 42,
      logs: ["hi {\"a\":1}", "[warn] w", "[error] e"],
    })
  })

  it("fails closed when the Sandbox service offers no QuickJS realm", async () => {
    const f = await setupCloudFixture()
    const response = await Effect.runPromise(
      handleCodeModeMcp(
        f.hub,
        f.terminal,
        f.alice,
        {
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "smithers_execute", arguments: { code: "return 1 + 1;" } },
        },
      ).pipe(Effect.provide(SandboxRuntime.layerNoop())),
    )
    const result = response.result as McpToolResult
    expect(result.isError).toBe(true)
    expect(parseToolJson<{ error: string }>(result).error).toMatch(/unavailable/i)
  })

  it("defaults LocalServer allowDevLogin to false unless explicitly enabled", async () => {
    const srv = await startLocalServer({ port: 0, host: "127.0.0.1" })
    try {
      expect(srv.auth.allowDevLogin).toBe(false)
      const res = await fetch(`${srv.url}/auth/github?login=will&role=maintainer`, { redirect: "manual" })
      expect(res.status).toBe(503)
      expect(res.headers.get("set-cookie")).toBeNull()
    } finally {
      await srv.close()
    }
  })
})
