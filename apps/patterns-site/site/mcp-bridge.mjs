// Live browser-to-MCP session bridge and Connect Agent panel for Smithers Flows.
import { esc, icon } from "./icons.mjs"

// The connection copy and live evals use exactly the same standing guidance.
export const studioGuidance = "Call get_studio_state first. Paused? Read only. Otherwise explain with point_at (no change). Clarify unclear goals. Offer samples. Edit/run only on request. When ui.creator is open, use guide_workflow with my description. Check get_studio_state as the draft changes and send review_draft for each new runId and revision. Use present_decision only for genuinely viable alternatives, never to approve actions."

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

  switch (clientId) {
    case "claude":
      return {
        note: "Run this command for Claude Code.",
        code: `claude mcp add patterns --transport http ${endpoint}` + (token ? ` --header "Authorization: Bearer ${token}"` : "")
      }
    case "agy":
      return {
        note: "Run this command for Antigravity.",
        code: `agy mcp add --type http patterns ${sessionUrl}`
      }
    case "codex":
      return {
        note: "Run this command for Codex.",
        code: `codex mcp add patterns --url ${sessionUrl}`
      }
    case "cursor":
      return {
        note: "Merge this configuration into .cursor/mcp.json.",
        code: JSON.stringify({
          mcpServers: {
            patterns: {
              url: endpoint,
              headers: token ? { Authorization: `Bearer ${token}` } : undefined
            }
          }
        }, null, 2)
      }
    default:
      return {
        note: "Use Streamable HTTP MCP.",
        code: token
          ? `Endpoint:    ${endpoint}\nHeader:      Authorization: Bearer ${token}\nSession URL: ${sessionUrl}`
          : `Endpoint: ${endpoint}\nProtocol: Streamable HTTP JSON-RPC 2.0 (POST)`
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
      pendingClaim: true
    }
  } catch {
    return null
  }
}

export function connectPanel(state, clientId = "claude", firstVisit = false) {
  const { status, session, error, agentConnected } = state
  const tabs = MCP_CLIENTS.map(({ id, label }) =>
    `<button class="${id === clientId ? "current" : ""}" data-action="mcp-client-${id}">${esc(label)}</button>`
  ).join("")

  let badgeText = "Not connected"
  let badgeClass = "idle"
  if (status === "connecting") {
    badgeText = "Connecting live session…"
    badgeClass = "connecting"
  } else if (status === "connected") {
    badgeText = agentConnected ? "Agent connected" : "Waiting for agent"
    badgeClass = "live"
  } else if (status === "unavailable") {
    badgeText = "Live session bridge unavailable on this static host"
    badgeClass = "idle"
  } else if (status === "error") {
    badgeText = error || "Could not connect live session"
    badgeClass = "idle"
  }

  const actions = session
    ? `<button class="btn" data-action="mcp-rotate" title="Generate a fresh MCP token">${icon("refresh")}New token</button>
       <button class="btn danger" data-action="mcp-disconnect" title="Disconnect and revoke this session">Disconnect</button>`
    : `<button class="btn" data-action="mcp-reconnect">${icon("plug")}Start live session</button>`

  const heading = `<div class="heading"><h2>Connect agent (MCP)</h2><button data-action="close" title="Close" aria-label="Close">${icon("close")}</button></div>
    <div class="mcp-status ${badgeClass}" role="status"><span class="dot" aria-hidden="true"></span><span>${esc(badgeText)}</span></div>`
  if (!session && status === "connecting") return heading
  if (session && !session.mcpToken) return `${heading}<div class="foot">${actions}</div>`

  const { note, code } = mcpSnippet(clientId, location.origin, session)
  const prompt = session
    ? `Connect to this Smithers Flows tab via MCP. Keep the token private. ${note}\n\n${code}\n\n${studioGuidance}${firstVisit ? " Recommend one recurring task from permitted context and show it in Patterns, or ask what I do often." : ""}`
    : `Set up the headless Smithers Flows MCP server. ${note}\n\n${code}\n\nCall list_patterns to confirm the connection.`
  return `${heading}
    <div class="tabs">${tabs}</div>
    <p class="mcp-instruction">Copy the prompt and paste it into your coding agent.</p>
    <p>${session ? "Only share it with a trusted agent. The token lets it edit and run this flow." : "Headless mode gives your agent access to the catalog without connecting to this tab."}</p>
    <button class="btn primary" data-action="copy" title="Copy prompt">${icon("copy")}Copy prompt</button>
    <details>
      <summary>View prompt</summary>
      <pre tabindex="0">${esc(prompt)}</pre>
    </details>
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
  let closingIntentionally = false

  function snapshot() {
    // An agent-created tab is already paired. Browser-created tabs wait for the first tool call.
    const connected = status === "connected"
    const agentConnected = connected && Boolean(lastAgentActivityAt || session?.mcpToken === null)
    return { status, session, error, lastAgentActivityAt, connected, agentConnected }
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

  // A flow write names the revision its agent last read. This tab's draft is
  // the authority, including edits the server has not received yet. Takeover
  // is left to the command itself. The failed result carries the current state.
  async function requireFreshRead(base) {
    const state = controller.getState()
    if (state.ui.agent.paused) return
    const local = JSON.stringify(state.flow)
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(local))
    const revision = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
    // The draft may also have changed while the digest was computed.
    if (revision !== base || local !== JSON.stringify(controller.getState().flow)) {
      throw Object.assign(new Error("The flow changed since the agent last read it."), { code: "stale_flow" })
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
    let draftAtAuth

    socket.addEventListener("open", () => {
      if (ws !== socket) return
      const state = controller.getState()
      draftAtAuth = JSON.stringify(state.flow)
      socket.send(JSON.stringify({
        type: "auth",
        token: session.browserToken,
        preferSession: true,
        claim: session.pendingClaim === true,
        state
      }))
    })

    socket.addEventListener("message", async event => {
      if (ws !== socket || typeof event.data !== "string") return
      let msg
      try { msg = JSON.parse(event.data) } catch { return }

      if (msg.type === "ready") {
        retryAttempt = 0
        lastAgentActivityAt = msg.lastAgentActivityAt ?? null
        if (session.pendingClaim) {
          delete session.pendingClaim
          writeStoredSession(session)
        }
        if (msg.syncFlow) {
          const local = JSON.stringify(controller.getState().flow)
          const differs = local !== JSON.stringify(msg.syncFlow)
          const conflict = differs && (msg.syncConflict || local !== draftAtAuth)
          if (conflict && !window.confirm(
            "Both drafts changed while disconnected. Use the agent’s draft? Cancel keeps this tab’s draft. Undo restores the other version."
          )) {
            controller.keepLocalFlow(msg.syncFlow)
          } else {
            controller.applySyncedFlow(msg.syncFlow, msg.syncSelectedNodeIndex ?? null)
          }
          socket.send(JSON.stringify({ type: "state", syncVersion: msg.syncVersion, state: controller.getState() }))
        }
        status = "connected"
        if (!msg.syncFlow && draftAtAuth !== JSON.stringify(controller.getState().flow)) notifyState()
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
          if (typeof msg.base === "string") await requireFreshRead(msg.base)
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
        lastAgentActivityAt = null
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
      lastAgentActivityAt = null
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
    lastAgentActivityAt = null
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

  function notifyState(immediate = false) {
    if (immediate && session) {
      session.paused = controller.getState().ui.agent.paused
      writeStoredSession(session)
    }
    if (status !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) return
    clearTimeout(syncTimer)
    const send = () => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "state", state: controller.getState() }))
      }
    }
    if (immediate) send()
    else syncTimer = setTimeout(send, 60)
  }

  // Restore either a deep-linked agent session (#claim=...) or this tab's active session.
  const claimed = readClaimFromLocation()
  if (claimed) {
    session = claimed
    writeStoredSession(session)
    openSocket()
  } else {
    const stored = readStoredSession()
    if (stored) {
      session = stored
      if (session.paused) controller.restorePause(true)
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
