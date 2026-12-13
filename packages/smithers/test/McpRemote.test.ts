import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { describe, expect, test, vi } from "vitest"
import {
  loginMcpRemote,
  mcpEndpointUrl,
  readStoredToken,
  serveMcpStdioBridge,
  writeStoredToken
} from "../src/cli/McpRemote.ts"

const sha256Url = (v: string) =>
  createHash("sha256").update(v).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")

describe("McpRemote", () => {
  test("mcpEndpointUrl resolves global and repo-scoped endpoints and rejects unsafe origins", () => {
    expect(mcpEndpointUrl("https://smithers.sh")).toBe("https://smithers.sh/api/mcp")
    expect(mcpEndpointUrl("https://smithers.sh/", "evmts/voltaire")).toBe("https://smithers.sh/evmts/voltaire/mcp")
    expect(mcpEndpointUrl("http://127.0.0.1:3000", "evmts/voltaire")).toBe("http://127.0.0.1:3000/evmts/voltaire/mcp")
    expect(() => mcpEndpointUrl("http://evil.example.com")).toThrow()
    expect(() => mcpEndpointUrl("https://smithers.sh", "../bad")).toThrow()
  })

  test("loginMcpRemote completes OAuth 2.1 + PKCE loopback flow and writes 0600 token file without leaking token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smithers-mcp-remote-"))
    const storePath = join(dir, "mcp-tokens.json")
    const rawToken = `sma_${"a".repeat(64)}`
    let savedChallenge = ""
    let savedRedirect = ""
    const stderr = new PassThrough()
    const stderrChunks: Array<string> = []
    stderr.on("data", (c) => stderrChunks.push(c.toString("utf8")))

    try {
      const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith("/.well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: "https://smithers.sh",
            authorization_endpoint: "https://smithers.sh/api/mcp/oauth/authorize",
            token_endpoint: "https://smithers.sh/api/mcp/oauth/token",
            registration_endpoint: "https://smithers.sh/api/mcp/oauth/register"
          })
        }
        if (url.endsWith("/api/mcp/oauth/register")) {
          const body = JSON.parse(String(init?.body)) as { redirect_uris: ReadonlyArray<string> }
          savedRedirect = body.redirect_uris[0]!
          return Response.json({ client_id: "cli-test-client" }, { status: 201 })
        }
        if (url.endsWith("/api/mcp/oauth/token")) {
          const params = new URLSearchParams(String(init?.body))
          expect(params.get("grant_type")).toBe("authorization_code")
          expect(params.get("client_id")).toBe("cli-test-client")
          expect(params.get("redirect_uri")).toBe(savedRedirect)
          expect(params.get("code")).toBe("auth-code-123")
          expect(sha256Url(params.get("code_verifier")!)).toBe(savedChallenge)
          return Response.json({
            access_token: rawToken,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp:read mcp:write"
          })
        }
        return new Response("not found", { status: 404 })
      }

      const result = await loginMcpRemote({
        origin: "https://smithers.sh",
        repo: "evmts/voltaire",
        storePath,
        stderr,
        fetchImpl,
        openBrowser: (authorizeHref) => {
          const parsed = new URL(authorizeHref)
          savedChallenge = parsed.searchParams.get("code_challenge")!
          const redirect = new URL(parsed.searchParams.get("redirect_uri")!)
          redirect.searchParams.set("code", "auth-code-123")
          redirect.searchParams.set("state", parsed.searchParams.get("state")!)
          void globalThis.fetch(redirect.toString())
        }
      })

      expect(result.status).toBe("authenticated")
      expect(result.repo).toBe("evmts/voltaire")
      expect(JSON.stringify(result)).not.toContain(rawToken)
      expect(stderrChunks.join("")).not.toContain(rawToken)

      const mode = statSync(storePath).mode & 0o777
      expect(mode).toBe(0o600)

      const stored = readStoredToken(storePath, "https://smithers.sh", "evmts/voltaire")
      expect(stored?.token).toBe(rawToken)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("serveMcpStdioBridge forwards JSON-RPC over Streamable HTTP with Bearer token and handles 202 / 401 / parse errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smithers-mcp-bridge-"))
    const storePath = join(dir, "mcp-tokens.json")
    const rawToken = `sma_${"b".repeat(64)}`
    writeStoredToken(storePath, {
      origin: "https://smithers.sh",
      repo: "evmts/voltaire",
      token: rawToken,
      scope: "mcp:read mcp:write",
      expiresAt: null,
      updatedAt: new Date().toISOString()
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const stderr = new PassThrough()
    const outChunks: Array<string> = []
    output.on("data", (c) => outChunks.push(c.toString("utf8")))

    const seen: Array<{ url: string; auth: string | null; method: string }> = []
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = init?.headers as Record<string, string>
      const body = JSON.parse(String(init?.body)) as { id?: unknown; method?: string }
      seen.push({ url: String(url), auth: headers["authorization"] ?? null, method: body.method ?? "" })
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (body.method === "needs_auth") return Response.json({ code: "authentication" }, { status: 401 })
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } })
    }

    try {
      const running = serveMcpStdioBridge({
        origin: "https://smithers.sh",
        repo: "evmts/voltaire",
        storePath,
        input,
        output,
        stderr,
        fetchImpl
      })

      input.write("{bad json\n")
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n")
      input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "needs_auth" }) + "\n")
      input.end()
      await running

      const lines = outChunks.join("").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>)
      expect(lines).toHaveLength(3)
      expect(lines[0]!.error.code).toBe(-32700)
      expect(lines[1]!.result).toEqual({ ok: true })
      expect(lines[2]!.error.code).toBe(-32001)
      expect(lines[2]!.error.message).toContain("smthrs mcp login --origin https://smithers.sh --repo evmts/voltaire")
      expect(seen.every((s) => s.url === "https://smithers.sh/evmts/voltaire/mcp")).toBe(true)
      expect(seen.every((s) => s.auth === `Bearer ${rawToken}`)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("remote MCP framing", () => {
  const token = `sma_${"a".repeat(64)}`
  const ping = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })
  const limit = 10 * 1024 * 1024

  test("a dropped response fails only its request while stdin stays open", async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const replies: Array<unknown> = []
    output.on("data", (chunk: Buffer) => replies.push(JSON.parse(chunk.toString())))
    let requests = 0
    const running = serveMcpStdioBridge({
      input,
      output,
      token,
      fetchImpl: async () => {
        if (++requests === 3) return Response.json({ jsonrpc: "2.0", id: 2, result: {} })
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("dropped body"))
            }
          })
        )
      }
    })
    input.write(`${ping(0)}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n${ping(2)}\n`)
    try {
      await vi.waitFor(() =>
        expect(replies).toMatchObject([
          { id: 0, error: { code: -32000 } },
          { id: 2, result: {} }
        ])
      )
    } finally {
      input.end()
      await running
    }
  })

  test.each(["abort", "close"])("stops without late writes during a pending request (%s)", async (mode) => {
    const input = new PassThrough()
    const output = new PassThrough()
    const host = new AbortController()
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const fetchImpl = vi.fn(async () => {
      if (mode === "abort") {
        started.resolve()
        await gate.promise
        throw new Error("aborted")
      }
      return new Response(
        new ReadableStream({
          async pull(controller) {
            started.resolve()
            await gate.promise
            controller.enqueue(new TextEncoder().encode("{}"))
            controller.close()
          }
        })
      )
    })
    const running = serveMcpStdioBridge({ input, output, token, signal: host.signal, fetchImpl })
    input.write(`${ping(1)}\n${ping(2)}\n`)
    await started.promise
    if (mode === "abort") host.abort()
    else input.destroy()
    await running
    gate.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(output.readableLength).toBe(0)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(input.listenerCount("data")).toBe(0)
    expect(output.listenerCount("error")).toBe(0)
  })

  test("observes an outstanding write failure after cancellation", async () => {
    const input = new PassThrough()
    const host = new AbortController()
    const pending = Promise.withResolvers<(error: Error) => void>()
    const output = new Writable({
      write(_chunk, _encoding, done) {
        pending.resolve(done)
      }
    })
    const running = serveMcpStdioBridge({ input, output, token, signal: host.signal })
    input.write("{bad json\n")
    const finish = await pending.promise
    host.abort()
    await running
    finish(new Error("late broken pipe"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(output.listenerCount("error")).toBe(0)
  })

  test("skips an already cancelled bridge and stops when stdout closes", async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    await serveMcpStdioBridge({ input, output, token, signal: AbortSignal.abort() })
    expect(input.listenerCount("data")).toBe(0)
    const running = serveMcpStdioBridge({ input, output, token })
    output.destroy()
    await expect(running).rejects.toMatchObject({
      code: "mcp_output_closed",
      message: "MCP stdio output closed"
    })
    expect(input.listenerCount("data")).toBe(0)
  })

  test("detaches listeners when the output throws synchronously", async () => {
    const input = new PassThrough()
    const output = new Writable({
      write() {
        throw new Error("write failed")
      }
    })
    const running = serveMcpStdioBridge({ input, output, token })
    input.write("{bad json\n")
    await expect(running).rejects.toThrow("write failed")
    expect(output.listenerCount("error")).toBe(0)
    expect(input.listenerCount("data")).toBe(0)
  })

  test("a failed write stops the bridge immediately and detaches stdin", async () => {
    const input = new PassThrough()
    const output = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error("broken pipe"))
      }
    })
    const fetchImpl = vi.fn(async () => Response.json({ result: {} }))
    const running = serveMcpStdioBridge({ input, output, token, fetchImpl })
    input.write(`${ping(1)}\n${ping(2)}\n`)
    await expect(running).rejects.toThrow("broken pipe")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    for (const event of ["data", "end", "error"]) expect(input.listenerCount(event)).toBe(0)
  })

  test.each(["batch", "split"])("bounds each line independently and pauses a slow endpoint (%s)", async (mode) => {
    const input = new PassThrough()
    const gate = Promise.withResolvers<void>()
    const ids: Array<number> = []
    const running = serveMcpStdioBridge({
      input,
      output: new PassThrough(),
      token,
      fetchImpl: async (_, init) => {
        ids.push(JSON.parse(String(init?.body)).id)
        await gate.promise
        return new Response(null, { status: 202 })
      }
    })
    const batch = Buffer.from(`${ping(1).padEnd(limit)}\n${ping(2)}\n${ping(3)}`)
    if (mode === "split") {
      input.write(batch.subarray(0, 12))
      input.write(batch.subarray(12))
    } else input.write(batch)
    await vi.waitFor(() => expect(ids).toEqual([1]))
    expect(input.isPaused()).toBe(true)
    gate.resolve()
    input.end()
    await running
    expect(ids).toEqual([1, 2, 3])
  })

  test.each(["", "\n"])("rejects an oversized line across reads with suffix %j", async (suffix) => {
    const input = new PassThrough()
    const running = serveMcpStdioBridge({ input, output: new PassThrough(), token })
    input.write("a")
    input.write("b".repeat(limit) + suffix)
    await expect(running).rejects.toMatchObject({ code: "mcp_input_too_large" })
    expect(input.listenerCount("data")).toBe(0)
  })
})
