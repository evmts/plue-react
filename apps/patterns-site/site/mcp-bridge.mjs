// Live browser-to-MCP session bridge and Connect Agent panel for Smithers Flows.
import { esc, icon } from "./icons.mjs"

const STORAGE_KEY = "smithers.patterns.mcp.v1"

export const MCP_CLIENTS = [
  { id: "claude", label: "Claude Code" },
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "http", label: "HTTP" }
]

export function mcpSnippet(clientId, origin, session) {
  const cleanOrigin = origin.replace(/\/+$/, "")
  const endpoint = session?.mcpEndpoint || `${cleanOrigin}/mcp`
  const token = session?.mcpToken || null
  const sessionUrl = session?.mcpSessionUrl || (token ? `${cleanOrigin}/mcp/s/${token}` : endpoint)

  if (!token) {
    const headlessUrl = endpoint
    switch (clientId) {
      case "claude":
        return {
          note: "Headless mode: browse all 208 patterns, generate workflows, and export SKILL.md without a live browser session.",
          code: `claude mcp add patterns --transport http ${headlessUrl}`
        }
      case "agy":
        return {
          note: "Compose and export workflows without a browser session.",
          code: `agy mcp add --type http patterns ${headlessUrl}`
        }
      case "codex":
        return {
          note: "Compose and export workflows without a browser session.",
          code: `codex mcp add patterns --url ${headlessUrl}`
        }
      case "cursor":
        return {
          note: "Add to .cursor/mcp.json for headless access to Smithers Flows.",
          code: JSON.stringify({ mcpServers: { patterns: { url: headlessUrl } } }, null, 2)
        }
      default:
        return {
          note: "Streamable HTTP MCP 2025-11-25 (headless).",
          code: `Endpoint: ${headlessUrl}\nProtocol: Streamable HTTP JSON-RPC 2.0 (POST)`
        }
    }
  }

  switch (clientId) {
    case "claude":
      return {
        note: "Run once in your terminal. Claude Code will inspect and edit this live canvas and control the studio UI.",
        code: `claude mcp add patterns --transport http ${endpoint} --header "Authorization: Bearer ${token}"`
      }
    case "agy":
      return {
        note: "Run once in your terminal. Antigravity connects directly to this live Smithers Flows tab.",
        code: `agy mcp add --type http patterns ${sessionUrl}`
      }
    case "codex":
      return {
        note: "Run once in your terminal. Codex connects directly to this live Smithers Flows tab.",
        code: `codex mcp add patterns --url ${sessionUrl}`
      }
    case "cursor":
      return {
        note: "Add to .cursor/mcp.json to connect Cursor to this live Smithers Flows tab.",
        code: JSON.stringify({
          mcpServers: {
            patterns: {
              url: endpoint,
              headers: { Authorization: `Bearer ${token}` }
            }
          }
        }, null, 2)
      }
    default:
      return {
        note: "Streamable HTTP MCP 2025-11-25. Use Authorization: Bearer or the session URL. Headless endpoint is also available at " + endpoint + ".",
        code: `Endpoint:    ${endpoint}\nHeader:      Authorization: Bearer ${token}\nSession URL: ${sessionUrl}`
      }
  }
}

function readStoredSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.sessionId || !parsed?.browserToken) return null
    if (parsed.expiresAt && Date.parse(parsed.expiresAt) <= Date.now()) {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function writeStoredSession(session) {
  try {
    if (!session) sessionStorage.removeItem(STORAGE_KEY)
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  } catch {}
}

function readClaimFromLocation() {
  try {
    const url = new URL(location.href)
    const sessionId = url.searchParams.get("session")
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""))
    const claim = hashParams.get("claim")
    if (!sessionId || !claim || !/^[a-f0-9]{24}$/.test(sessionId) || !/^pmb_[a-f0-9]{24}\.[A-Za-z0-9_-]{32,64}$/.test(claim)) {
      return null
    }
    url.searchParams.delete("session")
    url.hash = ""
    history.replaceState(null, "", url.pathname + url.search)
    return {
      sessionId,
      browserToken: claim,
      mcpToken: null,
      mcpEndpoint: `${location.origin}/mcp`,
      mcpSessionUrl: null,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      preferSession: true
    }
  } catch {
    return null
  }
}

export function connectPanel(state, clientId = "claude") {
  const { status, session, error, lastAgentActivityAt } = state
  const snippet = mcpSnippet(clientId, location.origin, session)
  const tabs = MCP_CLIENTS.map(({ id, label }) =>
    `<button class="${id === clientId ? "current" : ""}" data-action="mcp-client-${id}">${esc(label)}</button>`
  ).join("")

  let badgeText = "Not connected"
  let badgeClass = "idle"
  if (status === "connecting") {
    badgeText = "Connecting live session…"
    badgeClass = "connecting"
  } else if (status === "connected") {
    badgeText = lastAgentActivityAt ? "Agent active on this tab" : "Live session ready · Waiting for agent"
    badgeClass = "live"
  } else if (status === "unavailable") {
    badgeText = "Live session bridge unavailable on this static host"
    badgeClass = "idle"
  } else if (status === "error") {
    badgeText = error || "Could not connect live session"
    badgeClass = "idle"
  }

  const actions = session
    ? `${session.mcpToken ? `<button class="btn" data-action="copy" title="Copy">${icon("copy")}Copy</button>` : ""}
       <button class="btn" data-action="mcp-rotate" title="Generate a fresh MCP token">${icon("refresh")}New token</button>
       <button class="btn danger" data-action="mcp-disconnect" title="Disconnect and revoke this session">Disconnect</button>`
    : `<button class="btn" data-action="copy" title="Copy">${icon("copy")}Copy</button>
       <button class="btn primary" data-action="mcp-reconnect">${icon("plug")}Start live session</button>`

  return `<div class="heading"><h2>Connect agent (MCP)</h2><button data-action="close" title="Close" aria-label="Close">${icon("close")}</button></div>
    <div class="mcp-status ${badgeClass}"><span class="dot" aria-hidden="true"></span><span>${esc(badgeText)}</span></div>
    <div class="tabs">${tabs}</div>
    <p>${esc(snippet.note)}</p>
    <pre tabindex="0">${esc(snippet.code)}</pre>
    <p class="muted mcp-caps">Ask your agent to use <code>author_flow</code> to build a workflow in JavaScript. Have it show you the draft before applying it to this canvas. Connected agents can also edit and run flows. Undo restores the previous draft.</p>
    <div class="foot">${actions}</div>`
}

export function createMcpBridge(controller, onStatusChange) {
  let session = null
  let status = "idle" // idle | connecting | connected | unavailable | error
  let error = null
  let lastAgentActivityAt = null
  let ws = null
  let reconnectTimer = null
  let pingTimer = null
  let syncTimer = null
  let retryAttempt = 0
  let preferSessionOnNextAuth = false
  let closingIntentionally = false

  function snapshot() {
    return { status, session, error, lastAgentActivityAt, connected: status === "connected" }
  }

  function emitStatus() {
    onStatusChange?.(snapshot())
  }

  function clearTimers() {
    clearTimeout(reconnectTimer)
    clearInterval(pingTimer)
    clearTimeout(syncTimer)
    reconnectTimer = pingTimer = syncTimer = null
  }

  function closeSocket() {
    clearTimers()
    if (ws) {
      const target = ws
      ws = null
      try { target.close(1000, "Closing") } catch {}
    }
  }

  function wsUrl(sessionId) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:"
    return `${protocol}//${location.host}/api/sessions/${sessionId}/ws`
  }

  function openSocket() {
    if (!session) return
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
    closingIntentionally = false
    status = "connecting"
    error = null
    emitStatus()

    const socket = new WebSocket(wsUrl(session.sessionId))
    ws = socket

    socket.addEventListener("open", () => {
      if (ws !== socket) return
      socket.send(JSON.stringify({
        type: "auth",
        token: session.browserToken,
        preferSession: preferSessionOnNextAuth,
        state: controller.getState()
      }))
      preferSessionOnNextAuth = false
    })

    socket.addEventListener("message", async event => {
      if (ws !== socket || typeof event.data !== "string") return
      let msg
      try { msg = JSON.parse(event.data) } catch { return }

      if (msg.type === "ready") {
        retryAttempt = 0
        status = "connected"
        lastAgentActivityAt = msg.lastAgentActivityAt ?? lastAgentActivityAt
        if (msg.syncFlow) {
          controller.applySyncedFlow(msg.syncFlow, msg.syncSelectedNodeIndex ?? null)
        }
        clearInterval(pingTimer)
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }))
          }
        }, 25_000)
        emitStatus()
        return
      }

      if (msg.type === "command" && typeof msg.id === "string") {
        lastAgentActivityAt = new Date().toISOString()
        emitStatus()
        try {
          const result = await controller.executeCommand(msg.command, msg.args ?? {})
          const state = controller.getState()
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "result", id: msg.id, ok: true, result, state }))
          }
        } catch (err) {
          const state = controller.getState()
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({
              type: "result",
              id: msg.id,
              ok: false,
              code: err?.code || "ui_error",
              error: err instanceof Error ? err.message : String(err),
              state
            }))
          }
        }
        emitStatus()
      }
    })

    socket.addEventListener("close", event => {
      if (ws !== socket) return
      ws = null
      clearTimers()
      if (closingIntentionally) return
      if (event.code === 4000 || event.code === 4001 || event.code === 4003) {
        session = null
        writeStoredSession(null)
        status = "idle"
        error = event.code === 4003 ? "Session expired." : null
        emitStatus()
        return
      }
      if (event.code === 4002) {
        status = "idle"
        error = "Another browser tab took over this session."
        emitStatus()
        return
      }
      status = "connecting"
      emitStatus()
      const delay = Math.min(10_000, 500 * 2 ** retryAttempt++)
      reconnectTimer = setTimeout(() => {
        if (session && !closingIntentionally) openSocket()
      }, delay)
    })

    socket.addEventListener("error", () => {
      // Close event handles reconnect/status transition.
    })
  }

  async function createSession() {
    status = "connecting"
    error = null
    emitStatus()
    try {
      const response = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flow: controller.getState().flow })
      })
      if (response.status === 404 || response.status === 503) {
        status = "unavailable"
        error = "Live session bridge is unavailable on this host."
        emitStatus()
        return null
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        status = "error"
        error = payload.message || `Session request failed (${response.status}).`
        emitStatus()
        return null
      }
      const created = await response.json()
      session = created
      writeStoredSession(session)
      openSocket()
      return session
    } catch {
      status = "unavailable"
      error = "Live session bridge could not be reached."
      emitStatus()
      return null
    }
  }

  async function ensureSession() {
    if (session) {
      if (!ws || ws.readyState === WebSocket.CLOSED) openSocket()
      return session
    }
    return createSession()
  }

  async function rotateToken() {
    if (!session) return ensureSession()
    const response = await fetch(`/api/sessions/${session.sessionId}/rotate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.browserToken}` }
    })
    if (!response.ok) {
      session = null
      writeStoredSession(null)
      return createSession()
    }
    const rotated = await response.json()
    session = {
      ...session,
      mcpToken: rotated.mcpToken,
      mcpEndpoint: rotated.mcpEndpoint,
      mcpSessionUrl: rotated.mcpSessionUrl,
      expiresAt: rotated.expiresAt
    }
    writeStoredSession(session)
    emitStatus()
    return session
  }

  async function disconnect() {
    closingIntentionally = true
    const current = session
    session = null
    lastAgentActivityAt = null
    error = null
    status = "idle"
    writeStoredSession(null)
    closeSocket()
    emitStatus()
    if (current) {
      try {
        await fetch(`/api/sessions/${current.sessionId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${current.browserToken}` }
        })
      } catch {}
    }
  }

  function notifyState() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "state", state: controller.getState() }))
      }
    }, 60)
  }

  // Restore either a deep-linked agent session (#claim=...) or this tab's active session.
  const claimed = readClaimFromLocation()
  if (claimed) {
    preferSessionOnNextAuth = true
    session = claimed
    writeStoredSession(session)
    openSocket()
  } else {
    const stored = readStoredSession()
    if (stored) {
      session = stored
      openSocket()
    }
  }

  return {
    getState: snapshot,
    ensureSession,
    rotateToken,
    disconnect,
    notifyState
  }
}
