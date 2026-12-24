// Portable Patterns live studio session state machine.
// Runs inside the Cloudflare Durable Object (session.ts) and local test harnesses.
import { catalog } from "./catalog-data.mjs"
import { applyComponentCommand, isComponentCommand } from "./site/component-ops.mjs"
import { readDraft, templates } from "./site/flow.mjs"
import {
  applyAddBlock,
  applyConnectOutput,
  applyDeleteBlock,
  applyDuplicateBlock,
  applyInsertPattern,
  applyManageLanes,
  applyMoveBlock,
  applyRenameWorkflow,
  applySetTrigger,
  applyUpdateBlock,
  normalizeFlow,
  summarizeFlow
} from "./site/workflow-ops.mjs"

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const COMMAND_TIMEOUT_MS = 12_000
const MAX_HISTORY = 40
const MAX_STATE_BYTES = 512 * 1024

const allCards = catalog.sections.flatMap(section =>
  section.items.map(item => ({ section: section.key, ...item }))
)

const enc = new TextEncoder()

function randomBytes(length) {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return bytes
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
}

function toBase64Url(bytes) {
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function generateSessionId() {
  return toHex(randomBytes(12))
}

export function generateSecret() {
  return toBase64Url(randomBytes(32))
}

export function formatMcpToken(sessionId, secret) {
  return `pms_${sessionId}.${secret}`
}

export function formatBrowserToken(sessionId, secret) {
  return `pmb_${sessionId}.${secret}`
}

export function parseToken(raw, expectedPrefix) {
  if (typeof raw !== "string") return null
  const match = raw.match(/^(pm[sb])_([a-f0-9]{24})\.([A-Za-z0-9_-]{32,64})$/)
  if (!match) return null
  const [, prefix, sessionId, secret] = match
  if (expectedPrefix && prefix !== expectedPrefix) return null
  return { prefix, sessionId, secret }
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value))
  return toHex(new Uint8Array(digest))
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function makeError(code, message, extra) {
  const err = new Error(message)
  err.code = code
  if (extra) err.extra = extra
  return err
}

const FLOW_WRITES = new Set([
  "guide_workflow",
  "propose_changes", // Changes nothing itself, but its block indexes must match a fresh read.
  "set_workflow", "rename_workflow", "set_trigger", "add_block", "insert_pattern", "update_block",
  "move_block", "duplicate_block", "delete_block", "manage_lanes", "connect_output"
])
const FLOW_UI_WRITES = new Set(["undo", "redo", "open_variant"])

export function isFlowWrite(command, args) {
  return FLOW_WRITES.has(command) || isComponentCommand(command) || (command === "ui_control" && FLOW_UI_WRITES.has(args?.action))
}

// A revision names the exact flow content, so an edit that is later reverted
// leaves the agent's earlier read valid.
export function flowRevision(flow) {
  return sha256Hex(JSON.stringify(flow))
}

function staleError() {
  return makeError("stale_flow", "The flow changed since your last read. Call get_studio_state, then retry against the current flow.")
}

function defaultUi() {
  return {
    agent: { paused: false },
    dialog: "none",
    camera: { scale: 1, tx: 0, ty: 0 },
    canUndo: false,
    canRedo: false,
    libraryQuery: "",
    playback: { open: false, status: "idle", waitingPrompts: [] }
  }
}

function sanitizeUi(input) {
  if (!input || typeof input !== "object") return defaultUi()
  const base = defaultUi()
  return {
    agent: { paused: input.agent?.paused === true },
    dialog: typeof input.dialog === "string" ? input.dialog.slice(0, 32) : base.dialog,
    camera: input.camera && typeof input.camera === "object"
      ? {
          scale: Number.isFinite(input.camera.scale) ? input.camera.scale : 1,
          tx: Number.isFinite(input.camera.tx) ? input.camera.tx : 0,
          ty: Number.isFinite(input.camera.ty) ? input.camera.ty : 0
        }
      : base.camera,
    canUndo: Boolean(input.canUndo),
    canRedo: Boolean(input.canRedo),
    libraryQuery: typeof input.libraryQuery === "string" ? input.libraryQuery.slice(0, 120) : "",
    playback: input.playback && typeof input.playback === "object"
      ? {
          open: Boolean(input.playback.open),
          status: typeof input.playback.status === "string" ? input.playback.status.slice(0, 200) : "idle",
          waitingPrompts: Array.isArray(input.playback.waitingPrompts)
            ? input.playback.waitingPrompts.slice(0, 16)
            : []
        }
      : base.playback
  }
}

export class SessionCore {
  constructor(storage, hooks = {}) {
    this.storage = storage
    this.hooks = hooks
    this.pending = new Map()
    this.tail = Promise.resolve()
  }

  // Every read-verify-write of the record runs in one FIFO critical section.
  // Sections never wait on the browser and never re-enter, so they cannot
  // deadlock. A failed section does not block the ones queued behind it.
  exclusive(section) {
    const run = this.tail.then(section)
    this.tail = run.then(() => {}, () => {})
    return run
  }

  // Unlocked. Call inside `exclusive` when the record will be written back.
  async loadRecord() {
    const record = await this.storage.get("session")
    if (!record || record.revoked) return null
    if (record.expiresAt <= Date.now()) {
      await this.storage.deleteAll()
      return null
    }
    return record
  }

  async saveRecord(record) {
    await this.storage.put("session", record)
  }

  async init({ sessionId, origin, initialFlow, seededByAgent = false }) {
    const flow = initialFlow ? normalizeFlow(initialFlow) : readDraft(JSON.stringify(templates.review()))
    const browserSecret = generateSecret()
    const mcpSecret = generateSecret()
    const now = Date.now()
    const expiresAt = now + SESSION_TTL_MS
    const record = {
      sessionId,
      origin: typeof origin === "string" ? origin : "",
      createdAt: now,
      expiresAt,
      revoked: false,
      browserTokenHash: await sha256Hex(browserSecret),
      mcpTokenHash: await sha256Hex(mcpSecret),
      flow,
      selectedNodeIndex: null,
      ui: defaultUi(),
      past: [],
      future: [],
      seededByAgent: Boolean(seededByAgent),
      agentVersion: seededByAgent ? 1 : 0,
      // Revision of the flow the agent last received. An agent that seeded the
      // session has seen its flow. A tab's own draft is unread until inspected.
      agentReadHash: seededByAgent ? await flowRevision(flow) : null,
      lastAgentActivityAt: null
    }
    return this.exclusive(async () => {
      await this.saveRecord(record)
      if (this.storage.setAlarm) await this.storage.setAlarm(expiresAt)
      return {
        sessionId,
        browserToken: formatBrowserToken(sessionId, browserSecret),
        mcpToken: formatMcpToken(sessionId, mcpSecret),
        expiresAt: new Date(expiresAt).toISOString(),
        flow
      }
    })
  }

  // Unlocked. Returns a detached record whose `field` hash matches `secret`.
  async readVerified(field, secret) {
    const record = await this.loadRecord()
    if (!record) return null
    const hash = await sha256Hex(secret)
    if (!constantTimeEqual(hash, record[field])) return null
    return record
  }

  verifyMcpSecret(secret) {
    return this.exclusive(() => this.readVerified("mcpTokenHash", secret))
  }

  verifyBrowserSecret(secret) {
    return this.exclusive(() => this.readVerified("browserTokenHash", secret))
  }

  rotateMcpToken(browserSecret) {
    return this.exclusive(async () => {
      const record = await this.readVerified("browserTokenHash", browserSecret)
      if (!record) throw makeError("unauthorized", "Invalid or expired session.")
      const nextSecret = generateSecret()
      record.mcpTokenHash = await sha256Hex(nextSecret)
      record.agentReadHash = null
      record.lastAgentActivityAt = null
      record.expiresAt = Date.now() + SESSION_TTL_MS
      await this.saveRecord(record)
      if (this.storage.setAlarm) await this.storage.setAlarm(record.expiresAt)
      return {
        sessionId: record.sessionId,
        mcpToken: formatMcpToken(record.sessionId, nextSecret),
        expiresAt: new Date(record.expiresAt).toISOString()
      }
    })
  }

  // The record is gone before any caller hears about it, so a write queued
  // behind a revoke cannot recreate the session.
  revoke(browserSecret) {
    return this.exclusive(async () => {
      const record = await this.readVerified("browserTokenHash", browserSecret)
      if (!record) return false
      await this.storage.deleteAll()
      this.failAllPending("Session disconnected.")
      for (const ws of this.hooks.getSockets?.() ?? []) {
        try { ws.close(4000, "Session disconnected") } catch {}
      }
      return true
    })
  }

  failAllPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(makeError("browser_disconnected", reason))
    }
  }

  getActiveBrowserSocket() {
    const sockets = this.hooks.getSockets?.() ?? []
    for (let i = sockets.length - 1; i >= 0; i--) {
      const ws = sockets[i]
      if (this.hooks.isAuthenticated?.(ws)) return ws
    }
    return null
  }

  async handleSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== "string" || rawMessage.length > MAX_STATE_BYTES) {
      try { ws.close(1009, "Message too large") } catch {}
      return
    }
    let msg
    try { msg = JSON.parse(rawMessage) } catch { return }
    if (!msg || typeof msg !== "object") return

    if (msg.type === "auth") return this.exclusive(async () => {
      const parsed = parseToken(msg.token, "pmb")
      const record = parsed ? await this.readVerified("browserTokenHash", parsed.secret) : null
      if (!record || record.sessionId !== parsed.sessionId) {
        try { ws.close(4001, "Unauthorized") } catch {}
        return
      }
      // Close older authenticated browser sockets so one live tab owns the bridge.
      for (const existing of this.hooks.getSockets?.() ?? []) {
        if (existing !== ws && this.hooks.isAuthenticated?.(existing)) {
          try { existing.close(4002, "Replaced by newer connection") } catch {}
        }
      }
      this.hooks.markAuthenticated?.(ws)

      // A reconnect can carry a stale browser draft even when preferSession
      // is false. Compare both flows with the last shared version. Selection
      // changes alone must never replace a newer local draft.
      let sync = null
      if (record.agentVersion > 0) {
        const remote = JSON.stringify(record.flow)
        const local = JSON.stringify(msg.state?.flow)
        const same = remote === local
        if (same || !record.agentBaseHash || await sha256Hex(remote) !== record.agentBaseHash) {
          sync = {
            syncFlow: record.flow,
            syncSelectedNodeIndex: record.selectedNodeIndex,
            syncConflict: !same && !msg.claim && await sha256Hex(local) !== record.agentBaseHash,
            syncVersion: record.agentVersion
          }
        }
      }
      // Keep the pending edit until the browser sends back its resolved
      // state. The socket might close before the ready message arrives.
      if (!sync && msg.state?.flow) {
        try {
          record.flow = readDraft(JSON.stringify(msg.state.flow))
          record.selectedNodeIndex = Number.isInteger(msg.state.selectedNodeIndex) ? msg.state.selectedNodeIndex : null
          record.ui = sanitizeUi(msg.state.ui)
          record.agentVersion = 0
        } catch {}
      }
      record.expiresAt = Date.now() + SESSION_TTL_MS
      await this.saveRecord(record)
      ws.send(JSON.stringify({
        type: "ready",
        sessionId: record.sessionId,
        lastAgentActivityAt: record.lastAgentActivityAt,
        ...sync
      }))
    })

    if (!this.hooks.isAuthenticated?.(ws)) {
      try { ws.close(4001, "Authenticate first") } catch {}
      return
    }

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", at: Date.now() }))
      return
    }

    if (msg.type === "state") return this.exclusive(async () => {
      const record = await this.loadRecord()
      if (!record) return
      if (record.agentVersion && msg.syncVersion !== record.agentVersion &&
          JSON.stringify(msg.state?.flow) !== JSON.stringify(record.flow)) return
      if (msg.state?.flow) {
        try {
          record.flow = readDraft(JSON.stringify(msg.state.flow))
          record.selectedNodeIndex = Number.isInteger(msg.state.selectedNodeIndex) ? msg.state.selectedNodeIndex : null
          record.ui = sanitizeUi(msg.state.ui)
          record.agentVersion = 0
          await this.saveRecord(record)
        } catch {}
      }
    })

    if (msg.type === "result" && typeof msg.id === "string") {
      // Claiming the entry is synchronous, so one result settles it once.
      const entry = this.pending.get(msg.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)

      let live
      try {
        // A successful result hands the agent the tab's current flow.
        const read = entry.read && msg.ok && msg.result?.flow ? await flowRevision(msg.result.flow) : null
        live = await this.exclusive(async () => {
          const record = await this.loadRecord()
          // The token that sent the command was revoked or rotated while the
          // tab worked. Keep the tab's draft, withhold the result and the read.
          if (!record) return null
          const current = record.mcpTokenHash === entry.tokenHash
          if (msg.state?.flow) {
            try {
              record.flow = readDraft(JSON.stringify(msg.state.flow))
              record.selectedNodeIndex = Number.isInteger(msg.state.selectedNodeIndex) ? msg.state.selectedNodeIndex : null
              record.ui = sanitizeUi(msg.state.ui)
              record.agentVersion = 0
            } catch {}
          }
          if (read && current) record.agentReadHash = read
          await this.saveRecord(record)
          return current ? { read } : null
        })
      } catch (error) {
        entry.reject(error)
        return
      }
      if (!live) entry.reject(makeError("unauthorized", "Invalid, revoked, or expired Patterns MCP session token."))
      else if (msg.ok) entry.resolve(live.read ? { ...msg.result, revision: live.read } : msg.result)
      else entry.reject(msg.code === "stale_flow" ? staleError() : makeError(msg.code || "ui_error", msg.error || "Browser rejected command."))
    }
  }

  handleSocketClose(ws) {
    if (this.hooks.isAuthenticated?.(ws) && !this.getActiveBrowserSocket()) {
      this.failAllPending("Browser tab disconnected while executing command.")
    }
  }

  // `base` is the revision a flow write was planned against. The tab compares
  // it with its live draft, which can be ahead of what the server has stored.
  // `tokenHash` names the MCP token that issued the command, so a result that
  // outlives a rotation is not delivered. The frame leaves synchronously.
  sendBrowserCommand(ws, command, args, { base, read = true, tokenHash } = {}) {
    const id = generateSessionId()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(makeError("browser_timeout", "Browser tab did not respond in time."))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer, read, tokenHash })
      try {
        ws.send(JSON.stringify({ type: "command", id, command, args, base, peek: read ? undefined : true }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(makeError("browser_send_failed", error instanceof Error ? error.message : String(error)))
      }
    })
  }

  async executeOffline(record, command, args) {
    const snapshot = () => {
      record.past.push(JSON.stringify(record.flow))
      if (record.past.length > MAX_HISTORY) record.past.shift()
      record.future.length = 0
    }
    const buildState = () => ({
      sessionId: record.sessionId,
      browserConnected: false,
      lastAgentActivityAt: record.lastAgentActivityAt,
      ...summarizeFlow(record.flow, record.selectedNodeIndex),
      ui: {
        ...record.ui,
        canUndo: record.past.length > 0,
        canRedo: record.future.length > 0
      }
    })

    if (command === "get_studio_state") return buildState()
    if (record.ui.agent?.paused) {
      throw makeError("agent_paused", "The person has taken over this tab. Wait for them to resume agent control.")
    }
    if (command === "propose_changes") {
      throw makeError("browser_not_connected", "A proposal needs an open browser tab where the person can review it.",
        record.origin ? { studioHint: `${record.origin}/?session=${record.sessionId}` } : undefined)
    }
    if (!record.agentVersion) record.agentBaseHash =await sha256Hex(JSON.stringify(record.flow))

    if (command === "ui_control") {
      const action = args?.action
      if (action === "select_block") {
        const nodes = summarizeFlow(record.flow).nodes
        if (args.nodeIndex === null) {
          record.selectedNodeIndex = null
        } else if (Number.isInteger(args.nodeIndex) && nodes[args.nodeIndex]) {
          record.selectedNodeIndex = args.nodeIndex
        } else {
          throw makeError("invalid_node", `Invalid nodeIndex: ${args.nodeIndex}.`)
        }
        record.agentVersion++
        await this.saveRecord(record)
        return buildState()
      }
      if (action === "undo") {
        if (!record.past.length) throw makeError("nothing_to_undo", "Nothing to undo.")
        record.future.push(JSON.stringify(record.flow))
        record.flow = readDraft(record.past.pop())
        record.selectedNodeIndex = null
        record.agentVersion++
        await this.saveRecord(record)
        return buildState()
      }
      if (action === "redo") {
        if (!record.future.length) throw makeError("nothing_to_redo", "Nothing to redo.")
        record.past.push(JSON.stringify(record.flow))
        record.flow = readDraft(record.future.pop())
        record.selectedNodeIndex = null
        record.agentVersion++
        await this.saveRecord(record)
        return buildState()
      }
      throw makeError(
        "browser_not_connected",
        `UI action "${action}" requires an open browser tab connected to this session. Open the studioUrl in a browser first.`,
        record.origin ? { studioHint: `${record.origin}/?session=${record.sessionId}` } : undefined
      )
    }

    let outcome
    switch (command) {
      case "set_workflow": {
        const flow = normalizeFlow(args.flow)
        snapshot()
        record.flow = flow
        record.selectedNodeIndex = null
        record.agentVersion++
        await this.saveRecord(record)
        return buildState()
      }
      case "rename_workflow":
        outcome = applyRenameWorkflow(record.flow, args)
        break
      case "set_trigger":
        outcome = applySetTrigger(record.flow, args)
        break
      case "add_block":
        outcome = applyAddBlock(record.flow, args)
        break
      case "insert_pattern":
        outcome = applyInsertPattern(record.flow, allCards, args)
        break
      case "update_block":
        outcome = applyUpdateBlock(record.flow, args)
        break
      case "move_block":
        outcome = applyMoveBlock(record.flow, args)
        break
      case "duplicate_block":
        outcome = applyDuplicateBlock(record.flow, args)
        break
      case "delete_block":
        outcome = applyDeleteBlock(record.flow, args)
        break
      case "manage_lanes":
        outcome = applyManageLanes(record.flow, args)
        break
      case "connect_output":
        outcome = applyConnectOutput(record.flow, args)
        break
      default:
        if (isComponentCommand(command)) {
          outcome = applyComponentCommand(record.flow, command, args)
          break
        }
        throw makeError("unknown_command", `Unknown studio command "${command}".`)
    }
    snapshot()
    record.flow = outcome.flow
    record.selectedNodeIndex = outcome.selectedNodeIndex
    record.agentVersion++
    await this.saveRecord(record)
    return { ...buildState(), ...outcome.meta }
  }

  // `expectedRevision` pins a write to one revision when several clients share
  // a token. `peek` marks a read whose flow never reaches the agent.
  //
  // The token check, the revision check, and either the whole offline edit or
  // the outgoing browser frame share one critical section. The wait for the
  // tab's answer happens after the section ends.
  async invokeFromMcp(mcpSecret, command, rawArgs) {
    const { expectedRevision, peek, ...args } = rawArgs && typeof rawArgs === "object" ? rawArgs : {}
    const step = await this.exclusive(async () => {
      const record = await this.readVerified("mcpTokenHash", mcpSecret)
      if (!record) throw makeError("unauthorized", "Invalid, revoked, or expired Patterns MCP session token.")
      record.lastAgentActivityAt = new Date().toISOString()
      record.expiresAt = Date.now() + SESSION_TTL_MS
      await this.saveRecord(record)
      if (this.storage.setAlarm) await this.storage.setAlarm(record.expiresAt)

      const seen = record.agentReadHash
      const base = !isFlowWrite(command, args)
        ? undefined
        : seen && (expectedRevision === undefined || expectedRevision === seen) ? seen : ""
      // Takeover answers first: offline below, and in the tab when one is connected.
      if (base !== undefined && !record.ui.agent?.paused && base !== await flowRevision(record.flow)) {
        throw staleError()
      }

      const ws = this.getActiveBrowserSocket()
      if (ws) {
        const reply = this.sendBrowserCommand(ws, command, args, { base, read: !peek, tokenHash: record.mcpTokenHash })
        // Awaited below. This only keeps an early rejection from going unhandled.
        reply.catch(() => {})
        // Wrapped so the section does not adopt the promise and wait on the tab.
        return { reply, sessionId: record.sessionId, lastAgentActivityAt: record.lastAgentActivityAt }
      }
      const result = await this.executeOffline(record, command, args)
      if (peek) return { result }
      record.agentReadHash = await flowRevision(record.flow)
      await this.saveRecord(record)
      return { result: { ...result, revision: record.agentReadHash } }
    })
    if (!step.reply) return step.result
    const result = await step.reply
    return {
      sessionId: step.sessionId,
      browserConnected: true,
      lastAgentActivityAt: step.lastAgentActivityAt,
      ...(result && typeof result === "object" ? result : { result })
    }
  }

  alarm() {
    return this.exclusive(async () => {
      const record = await this.storage.get("session")
      if (!record || record.revoked || record.expiresAt <= Date.now()) {
        await this.storage.deleteAll()
        this.failAllPending("Session expired.")
        for (const ws of this.hooks.getSockets?.() ?? []) {
          try { ws.close(4003, "Session expired") } catch {}
        }
      } else if (this.storage.setAlarm) {
        await this.storage.setAlarm(record.expiresAt)
      }
    })
  }
}
