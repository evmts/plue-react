import { DurableObject } from "cloudflare:workers"
import { SessionCore } from "./session-core.mjs"

type SocketMeta = { authenticated: boolean }

/**
 * Durable Object holding one Patterns Studio live session.
 * Bridges WebSocket connections from the browser studio with Streamable HTTP
 * MCP tool calls from an agent, and stores the latest workflow draft when the
 * browser tab is offline or not yet opened.
 */
export class PatternsSession extends DurableObject {
  private readonly core: SessionCore

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env)
    this.core = new SessionCore(ctx.storage, {
      getSockets: () => this.ctx.getWebSockets(),
      isAuthenticated: (ws: WebSocket) => {
        const meta = ws.deserializeAttachment() as SocketMeta | null
        return meta?.authenticated === true
      },
      markAuthenticated: (ws: WebSocket) => {
        ws.serializeAttachment({ authenticated: true } satisfies SocketMeta)
      }
    })
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 })
      }
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment({ authenticated: false } satisfies SocketMeta)
      return new Response(null, { status: 101, webSocket: client })
    }

    if (request.method === "POST" && url.pathname === "/init") {
      const body = await request.json() as {
        sessionId: string
        origin?: string
        initialFlow?: unknown
        seededByAgent?: boolean
      }
      try {
        const created = await this.core.init(body)
        return Response.json(created, { status: 201 })
      } catch (error) {
        return Response.json(
          { code: "invalid_flow", message: error instanceof Error ? error.message : String(error) },
          { status: 400 }
        )
      }
    }

    if (request.method === "POST" && url.pathname === "/verify-mcp") {
      const body = await request.json() as { secret: string }
      const record = await this.core.verifyMcpSecret(body.secret)
      return Response.json({ ok: record !== null }, { status: record ? 200 : 401 })
    }

    if (request.method === "POST" && url.pathname === "/invoke") {
      const body = await request.json() as { secret: string; command: string; args?: unknown }
      try {
        const result = await this.core.invokeFromMcp(body.secret, body.command, body.args ?? {})
        return Response.json({ ok: true, result })
      } catch (error: unknown) {
        const err = error as { code?: string; message?: string; extra?: unknown }
        const status = err?.code === "unauthorized" ? 401 : 200
        return Response.json(
          { ok: false, code: err?.code ?? "tool_error", message: err?.message ?? String(error), extra: err?.extra },
          { status }
        )
      }
    }

    if (request.method === "POST" && url.pathname === "/rotate") {
      const body = await request.json() as { secret: string }
      try {
        const rotated = await this.core.rotateMcpToken(body.secret)
        return Response.json(rotated)
      } catch (error) {
        return Response.json(
          { code: "unauthorized", message: error instanceof Error ? error.message : "Unauthorized" },
          { status: 401 }
        )
      }
    }

    if (request.method === "POST" && url.pathname === "/revoke") {
      const body = await request.json() as { secret: string }
      const revoked = await this.core.revoke(body.secret)
      return Response.json({ revoked }, { status: revoked ? 200 : 401 })
    }

    return new Response("Not found", { status: 404 })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return
    await this.core.handleSocketMessage(ws, message)
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.core.handleSocketClose(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.core.handleSocketClose(ws)
  }

  async alarm(): Promise<void> {
    await this.core.alarm()
  }
}
