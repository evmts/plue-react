// Local browser harness shared by the end-to-end suite and recorded product tour.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { WebSocketServer } from "ws"
import { SessionCore } from "../session-core.mjs"
import { handleRequest } from "../worker-handler.mjs"

const mimeTypes = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  woff2: "font/woff2"
}

function startStudioWithMcp(runtime) {
  const sessions = new Map()
  function getSession(id) {
    if (!sessions.has(id)) {
      const store = new Map()
      const sockets = new Set()
      const authed = new WeakSet()
      const core = new SessionCore({
        get: async key => store.get(key),
        put: async (key, value) => { store.set(key, structuredClone(value)) },
        deleteAll: async () => { store.clear() },
        setAlarm: async () => {}
      }, {
        getSockets: () => [...sockets],
        isAuthenticated: ws => authed.has(ws),
        markAuthenticated: ws => authed.add(ws)
      })
      sessions.set(id, { core, sockets })
    }
    return sessions.get(id)
  }

  const env = {
    PATTERNS_SESSIONS: {
      idFromName: name => name,
      get: id => ({
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init)
          const url = new URL(req.url)
          const { core } = getSession(id)
          if (req.method === "POST" && url.pathname === "/init") {
            return Response.json(await core.init(await req.json()), { status: 201 })
          }
          if (req.method === "POST" && url.pathname === "/verify-mcp") {
            const { secret } = await req.json()
            const ok = (await core.verifyMcpSecret(secret)) !== null
            return Response.json({ ok }, { status: ok ? 200 : 401 })
          }
          if (req.method === "POST" && url.pathname === "/invoke") {
            const { secret, command, args } = await req.json()
            try {
              const result = await core.invokeFromMcp(secret, command, args ?? {})
              return Response.json({ ok: true, result })
            } catch (error) {
              return Response.json(
                { ok: false, code: error?.code ?? "tool_error", message: error.message, extra: error.extra },
                { status: error?.code === "unauthorized" ? 401 : 200 }
              )
            }
          }
          if (req.method === "POST" && url.pathname === "/rotate") {
            try {
              const { secret } = await req.json()
              return Response.json(await core.rotateMcpToken(secret))
            } catch (error) {
              return Response.json({ code: "unauthorized", message: error.message }, { status: 401 })
            }
          }
          if (req.method === "POST" && url.pathname === "/revoke") {
            const { secret } = await req.json()
            const revoked = await core.revoke(secret)
            return Response.json({ revoked }, { status: revoked ? 200 : 401 })
          }
          return new Response("Not found", { status: 404 })
        }
      })
    }
  }

  const wss = new WebSocketServer({ noServer: true })
  const server = createServer(async (req, res) => {
    const origin = `http://${req.headers.host}`
    const fullUrl = new URL(req.url, origin)
    if (fullUrl.pathname === "/mcp" || fullUrl.pathname.startsWith("/mcp/s/") || fullUrl.pathname.startsWith("/api/sessions")) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? Buffer.concat(chunks) : undefined
      const webReq = new Request(fullUrl.href, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body
      })
      const webRes = await handleRequest(webReq, env)
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()))
      const buf = Buffer.from(await webRes.arrayBuffer())
      res.end(buf)
      return
    }
    const path = fullUrl.pathname === "/" ? "/index.html" : fullUrl.pathname
    if (!/^\/[a-zA-Z0-9/._-]+\.\w+$/.test(path) || path.includes("..")) {
      res.writeHead(404).end()
      return
    }
    try {
      const data = readFileSync(path === "/smithers-runtime.mjs" && runtime ? runtime : new URL("../site" + path, import.meta.url))
      res.writeHead(200, { "Content-Type": mimeTypes[path.split(".").at(-1)] ?? "application/octet-stream" }).end(data)
    } catch {
      res.writeHead(404).end()
    }
  })

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const match = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/ws$/)
    if (!match) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const { core, sockets } = getSession(match[1])
      sockets.add(ws)
      ws.on("message", data => {
        void core.handleSocketMessage(ws, String(data))
      })
      ws.on("close", () => {
        sockets.delete(ws)
        core.handleSocketClose(ws)
      })
    })
  })

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => {
          wss.close()
          server.close(done)
        })
      })
    })
  })
}

async function mcpCall(baseUrl, method, params, { token, path = "/mcp" } = {}) {
  const headers = { "Content-Type": "application/json" }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(baseUrl + path, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  })
  const json = await res.json()
  return { status: res.status, json }
}

async function callTool(baseUrl, name, args, opts) {
  const { status, json } = await mcpCall(baseUrl, "tools/call", { name, arguments: args }, opts)
  assert.equal(status, 200)
  const payload = JSON.parse(json.result.content[0].text)
  return { isError: Boolean(json.result.isError), payload }
}

export { startStudioWithMcp, mcpCall, callTool }
