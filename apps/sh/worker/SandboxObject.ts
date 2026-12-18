import type {
  DriverLease,
  DriverPrincipal,
  Sandbox,
  TerminalClientMessage,
  TerminalServerMessage,
  User,
} from "../src/protocol/Schemas.ts"
import { claimDriver, emptyLease, isDriver, joinLease, leaveLease, releaseDriver } from "./DriverLease.ts"
import { canDriveSandbox, isMaintainer } from "./Policy.ts"

export interface ConnectedClient {
  readonly socket: {
    readonly send: (data: string) => void
    readonly close: (code?: number, reason?: string) => void
  }
  readonly principal: DriverPrincipal
  readonly user: User
  readonly canDrive: boolean
}

export interface SandboxPtySink {
  readonly write: (data: string) => void
  readonly resize: (cols: number, rows: number) => void
  readonly replay: () => { readonly data: string; readonly cols: number; readonly rows: number }
}

/**
 * Shared multiplayer terminal coordinator used by BOTH:
 * - Cloudflare `SandboxObject` Durable Object (wrapping `ShSandboxContainer` + `zmuxd`)
 * - Local / bare-metal server (`LocalServer.ts` wrapping local `zmuxd` or PTY)
 *
 * Enforces:
 * - Single driver at a time (`human` now, `agent` supported natively in the principal type).
 * - Everyone else attaches as read-only viewer and sees live output + driver status.
 * - Lossless initial replay on attach (`zmux` VT snapshot).
 */
export const MAX_CLIENTS_PER_SANDBOX = 64
export const MAX_CLIENTS_PER_USER = 16

export class SandboxSessionCoordinator {
  #lease: DriverLease = emptyLease()
  #stopped = false
  readonly #clients = new Map<string, ConnectedClient>()
  readonly #pty: SandboxPtySink
  readonly #onLeaseChange?: (lease: DriverLease) => void
  readonly #maxClientsPerSandbox: number
  readonly #maxClientsPerUser: number

  constructor(
    pty: SandboxPtySink,
    onLeaseChange?: (lease: DriverLease) => void,
    limits?: { readonly maxClientsPerSandbox?: number; readonly maxClientsPerUser?: number },
  ) {
    this.#pty = pty
    if (onLeaseChange) this.#onLeaseChange = onLeaseChange
    this.#maxClientsPerSandbox = limits?.maxClientsPerSandbox ?? MAX_CLIENTS_PER_SANDBOX
    this.#maxClientsPerUser = limits?.maxClientsPerUser ?? MAX_CLIENTS_PER_USER
  }

  get lease(): DriverLease {
    return this.#lease
  }

  get clientCount(): number {
    return this.#clients.size
  }

  #evictClient(victimId: string, reason: string): void {
    const victim = this.#clients.get(victimId)
    if (!victim) return
    this.detach(victimId)
    try {
      victim.socket.close(1008, reason)
    } catch { }
  }

  attach(
    clientId: string,
    client: Omit<ConnectedClient, "canDrive">,
    sandbox: Sandbox,
    now = Date.now(),
  ): void {
    if (this.#stopped || sandbox.status === "stopped" || sandbox.status === "stopping" || sandbox.status === "recovery-required") { client.socket.close(1000, "Sandbox stopping"); return }

    // Enforce per-user socket cap (prefer evicting the user's oldest non-driver connection first).
    while (!this.#clients.has(clientId)) {
      let userCount = 0
      let oldestUserViewer: string | undefined
      let oldestUserClient: string | undefined
      for (const [id, existing] of this.#clients) {
        if (existing.user.id !== client.user.id) continue
        userCount += 1
        oldestUserClient ??= id
        if (!isDriver(this.#lease, existing.principal.id)) oldestUserViewer ??= id
      }
      if (userCount < this.#maxClientsPerUser) break
      const victimId = oldestUserViewer ?? oldestUserClient
      if (!victimId) break
      this.#evictClient(victimId, "Too many terminal connections for user")
    }

    // Enforce per-sandbox total socket cap (evict oldest non-driver viewer).
    while (!this.#clients.has(clientId) && this.#clients.size >= this.#maxClientsPerSandbox) {
      let victimId: string | undefined
      for (const [id, existing] of this.#clients) {
        if (!isDriver(this.#lease, existing.principal.id)) {
          victimId = id
          break
        }
      }
      if (!victimId) {
        try {
          client.socket.close(1008, "Sandbox viewer capacity reached")
        } catch { }
        return
      }
      this.#evictClient(victimId, "Sandbox viewer capacity reached")
    }

    const canDrive = canDriveSandbox(client.user, sandbox)
    const connected: ConnectedClient = { ...client, canDrive }
    this.#clients.set(clientId, connected)
    this.#lease = joinLease(this.#lease, client.principal, canDrive, now)
    this.#onLeaseChange?.(this.#lease)

    const snap = this.#pty.replay()
    this.#send(connected, {
      type: "replay",
      data: snap.data,
      cols: snap.cols,
      rows: snap.rows,
    })
    this.#broadcastLease()
  }

  detach(clientId: string): void {
    const client = this.#clients.get(clientId)
    if (!client) return
    this.#clients.delete(clientId)
    // A browser reconnect may overlap its previous socket. The principal owns
    // the lease until its final live attachment leaves.
    if ([...this.#clients.values()].some(other => other.principal.id === client.principal.id && other.principal.type === client.principal.type)) {
      this.#broadcastLease()
      return
    }
    this.#lease = leaveLease(this.#lease, client.principal)
    this.#onLeaseChange?.(this.#lease)
    this.#broadcastLease()
  }

  stop(reason = "Sandbox stopping"): void {
    this.#stopped = true
    this.#lease = emptyLease()
    this.#onLeaseChange?.(this.#lease)
    this.#broadcastLease()
    for (const client of this.#clients.values()) {
      try { client.socket.close(1000, reason) } catch { }
    }
    this.#clients.clear()
  }

  handleClientMessage(clientId: string, msg: TerminalClientMessage, now = Date.now()): void {
    if (this.#stopped) return
    const client = this.#clients.get(clientId)
    if (!client) return

    switch (msg.type) {
      case "ping":
        this.#send(client, { type: "pong", ts: msg.ts })
        return

      case "claim_driver": {
        const res = claimDriver(this.#lease, client.principal, client.canDrive, now, {
          force: isMaintainer(client.user),
        })
        if (!res.granted) {
          this.#send(client, {
            type: "error",
            code: client.canDrive ? "driver_busy" : "read_only",
            message: client.canDrive
              ? `Driven by ${this.#lease.driver?.label ?? "another user"}.`
              : "You have read-only access to this sandbox. Fork it to drive your own copy.",
          })
          return
        }
        this.#lease = res.lease
        this.#onLeaseChange?.(this.#lease)
        this.#broadcastLease()
        return
      }

      case "release_driver": {
        this.#lease = releaseDriver(this.#lease, client.principal)
        this.#onLeaseChange?.(this.#lease)
        this.#broadcastLease()
        return
      }

      case "input": {
        if (!isDriver(this.#lease, client.principal.id)) {
          this.#send(client, {
            type: "error",
            code: "not_driver",
            message: this.#lease.driver
              ? `Read-only: ${this.#lease.driver.label} is driving.`
              : "Click Drive to take control of this terminal.",
          })
          return
        }
        this.#pty.write(msg.data)
        return
      }

      case "resize": {
        if (!isDriver(this.#lease, client.principal.id)) return
        const cols = Math.max(10, Math.min(400, Math.floor(msg.cols)))
        const rows = Math.max(4, Math.min(200, Math.floor(msg.rows)))
        this.#pty.resize(cols, rows)
        return
      }
    }
  }

  broadcastOutput(data: string): void {
    const payload = JSON.stringify({ type: "output", data } satisfies TerminalServerMessage)
    for (const client of this.#clients.values()) {
      try {
        client.socket.send(payload)
      } catch {
        // Ignore broken sockets; detach handles cleanup on close.
      }
    }
  }

  broadcastCommit(sandboxId: string, commit: NonNullable<Sandbox["headCommit"]>): void {
    const payload = JSON.stringify({
      type: "commit",
      sandboxId,
      commit,
    } satisfies TerminalServerMessage)
    for (const client of this.#clients.values()) {
      try {
        client.socket.send(payload)
      } catch {
        // Ignore broken sockets.
      }
    }
  }

  #broadcastLease(): void {
    for (const client of this.#clients.values()) {
      this.#send(client, {
        type: "lease",
        lease: this.#lease,
        youAreDriver: isDriver(this.#lease, client.principal.id),
        canDrive: client.canDrive,
      })
    }
  }

  #send(client: ConnectedClient, msg: TerminalServerMessage): void {
    try {
      client.socket.send(JSON.stringify(msg))
    } catch {
      // Ignore closed socket
    }
  }
}
