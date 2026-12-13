/** Catalog: ContainerTerminal supplies scoped PTY transport/backpressure; the
 * application's existing coordinator remains the authority for every input. */
import { ContainerTerminal } from "@smthrs/platform-cloudflare"
import { TerminalProtocol } from "@smthrs/sandbox"
import { Cause, Deferred, Effect } from "effect"
import type { Sandbox, TerminalClientMessage, User } from "../src/protocol/Schemas.ts"
import { TerminalRedactor } from "./Redaction.ts"
import { SandboxSessionCoordinator } from "./SandboxObject.ts"
type Listener = (event: ContainerTerminal.SocketEvent) => void
interface HostedTerminalOptions {
  readonly name: string
  readonly user: string
  readonly env?: Readonly<Record<string, string>>
  readonly onActivity?: () => void
}
interface Attachment {
  readonly user: User
  readonly deliver: (data: unknown) => void
  readonly stop: () => void
  readonly done: Deferred.Deferred<void>
}
export class HostedTerminalSession<E = never, R = never> {
  readonly #container: ContainerTerminal.Container<E, R>
  readonly #options: HostedTerminalOptions
  readonly #attachments = new Map<string, Attachment>()
  readonly #authority = new Map<string, () => void>()
  readonly #coordinator: SandboxSessionCoordinator
  #stopped = false
  #activeClient: string | undefined
  #driver: string | null = null
  #epoch: object = {}
  #cols = 120
  #rows = 36
  constructor(container: ContainerTerminal.Container<E, R>, options: HostedTerminalOptions) {
    this.#container = container
    this.#options = options
    this.#coordinator = new SandboxSessionCoordinator({
      write: data => {
        this.#options.onActivity?.()
        const bytes = new TextEncoder().encode(data)
        for (let offset = 0; offset < bytes.length; offset += TerminalProtocol.maxFrameBytes) {
          this.#deliver(bytes.subarray(offset, offset + TerminalProtocol.maxFrameBytes))
        }
      },
      resize: (cols, rows) => {
        this.#cols = cols
        this.#rows = rows
        this.#deliver(TerminalProtocol.encodeResize(cols, rows))
      },
      // Native zmux attach supplies the authoritative VT replay per viewer.
      replay: () => ({ data: "", cols: this.#cols, rows: this.#rows }),
    }, lease => {
      const next = lease.driver?.id ?? null
      if (next !== this.#driver) {
        this.#driver = next
        this.#epoch = {}
        for (const notify of this.#authority.values())
          notify()
      }
    })
  }
  get dimensions() { return { cols: this.#cols, rows: this.#rows } }
  #deliver(data: unknown) {
    if (this.#activeClient)
      this.#attachments.get(this.#activeClient)?.deliver(data)
  }
  /** Revoke authority before acknowledging stop, without destroying the pane. */
  stop(): Effect.Effect<void, Cause.TimeoutError> {
    const self = this
    return Effect.gen(function* () {
      self.#stopped = true
      self.#epoch = {}
      self.#coordinator.stop("Sandbox stopping")
      const attachments = [...self.#attachments.values()]
      for (const attachment of attachments)
        attachment.stop()
      yield* Effect.all(attachments.map(attachment => Deferred.await(attachment.done)), { concurrency: "unbounded" })
    }).pipe(Effect.timeout("25 seconds"))
  }
  /** Explicit API input may use only an already attached current driver. */
  send(userId: string, data: string): boolean {
    if (this.#stopped || this.#driver !== userId || typeof data !== "string" || new TextEncoder().encode(data).byteLength > 1024 * 1024 - 2048)
      return false
    const client = [...this.#attachments].find(([, attachment]) => attachment.user.id === userId)
    if (!client)
      return false
    this.#receive(client[0], { type: "input", data })
    return true
  }
  #receive(clientId: string, message: TerminalClientMessage) {
    if (this.#stopped)
      return
    this.#activeClient = clientId
    try {
      this.#coordinator.handleClientMessage(clientId, message)
    } finally {
      this.#activeClient = undefined
    }
  }
  /** Runs for this ordinary accepted socket's lifetime; caller scopes its fiber
   * to the object instance. Disconnect kills only this native attach client. */
  attach(clientId: string, user: User, sandbox: Sandbox, socket: ContainerTerminal.Socket): Effect.Effect<ContainerTerminal.Report, never, R> {
    const self = this
    return Effect.gen(function* () {
      if (self.#stopped || sandbox.status === "stopped" || sandbox.status === "stopping") {
        socket.close(1000, "Sandbox stopped")
        return { outcome: "closed" as const, closeCode: null, bytes: { in: 0, out: 0, dropped: 0 } }
      }
      const done = yield* Deferred.make<void>()
      let disconnectLocal = () => {}
      const closeSocket = (code?: number, reason?: string) => {
        try { socket.close(code, reason) } finally { disconnectLocal() }
      }
      const listeners = new Map<string, Set<Listener>>()
      const decoder = new TextDecoder()
      const redactor = new TerminalRedactor()
      let ready = false
      const controls: string[] = []
      let controlBytes = 0
      const sendControl = (data: string) => {
        if (ready) {
          socket.send(data)
          return
        }
        controlBytes += new TextEncoder().encode(data).byteLength
        if (controlBytes > 1024 * 1024) {
          closeSocket(1009, "Terminal input buffer full")
          return
        }
        controls.push(data)
      }
      const pending: Array<{
        data: unknown
        epoch: object
      }> = []
      let pendingBytes = 0
      let closed: ContainerTerminal.SocketEvent | undefined
      const deliver = (data: unknown) => {
        const group = listeners.get("message")
        if (group?.size) {
          for (const listener of group)
            listener({ type: "message", data })
          return
        }
        pendingBytes += 64 + (data instanceof Uint8Array ? data.byteLength : typeof data === "string" ? new TextEncoder().encode(data).byteLength : 0)
        if (pendingBytes > 1024 * 1024) {
          closeSocket(1009, "Terminal input buffer full")
          return
        }
        pending.push({ data, epoch: self.#epoch })
      }
      const disconnected = (event: ContainerTerminal.SocketEvent) => {
        closed = event
        for (const listener of listeners.get(event.type) ?? [])
          listener(event)
      }
      disconnectLocal = () => disconnected({ type: "close" })
      const message = (event: ContainerTerminal.SocketEvent) => {
        try {
          if (typeof event.data !== "string" || event.data.length > 1024 * 1024) {
            closeSocket(1009, "Terminal frame refused")
            return
          }
          const parsed = JSON.parse(event.data) as TerminalClientMessage
          if (parsed.type === "input" && (typeof parsed.data !== "string" || new TextEncoder().encode(parsed.data).byteLength > 1024 * 1024 - 2048)) {
            closeSocket(1009, "Terminal input buffer full")
            return
          }
          if (parsed.type === "resize" && (!Number.isFinite(parsed.cols) || !Number.isFinite(parsed.rows)))
            return
          self.#receive(clientId, parsed)
        } catch { /* A malformed application frame grants no authority. */ }
      }
      const transport: ContainerTerminal.Socket = {
        send: frame => {
          const buffered = (socket as { readonly bufferedAmount?: unknown }).bufferedAmount
          if (typeof buffered === "number" && buffered > 2 * 1024 * 1024) { closeSocket(1013, "Terminal viewer is too slow"); return }
          // The native attach replays VT state and then streams actual PTY bytes.
          if (typeof frame === "string") {
            const control = TerminalProtocol.decodeServerControl(frame)
            if (control?.type === "ready") {
              ready = true
              for (const queued of controls.splice(0))
                socket.send(queued)
              controlBytes = 0
            } else if (control?.type === "ended")
              socket.send(JSON.stringify({ type: "status", status: "stopped", message: "Terminal session ended." }))
            return
          }
          const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame)
          const data = redactor.write(decoder.decode(bytes, { stream: true }))
          if (data)
            socket.send(JSON.stringify({ type: "output", data }))
        },
        close: (code, reason) => {
          if (code === 1011)
            socket.send(JSON.stringify({ type: "error", code: reason !== undefined && (ContainerTerminal.guestFailureCodes as readonly string[]).includes(reason) ? reason : "terminal_connection_failed", message: "Terminal connection failed. Reconnect to try again." }))
          closeSocket(code, reason)
        },
        addEventListener: (type, listener) => {
          let group = listeners.get(type)
          if (!group) {
            group = new Set()
            listeners.set(type, group)
          }
          group.add(listener)
          if (type === "message") {
            for (const frame of pending.splice(0))
              if (frame.epoch === self.#epoch)
                listener({ type: "message", data: frame.data })
            pendingBytes = 0
          }
          if (type === closed?.type)
            listener(closed)
        },
        removeEventListener: (type, listener) => { listeners.get(type)?.delete(listener) },
      }
      yield* Effect.acquireRelease(Effect.sync(() => {
        self.#attachments.set(clientId, {
          user, deliver, done, stop: () => {
            try {
              closeSocket(1000, "Sandbox stopping")
            } catch { } finally {
              disconnected({ type: "close" })
            }
          }
        })
        socket.addEventListener("message", message)
        socket.addEventListener("close", disconnected)
        socket.addEventListener("error", disconnected)
        self.#coordinator.attach(clientId, { socket: { send: sendControl, close: (code, reason) => closeSocket(code, reason) }, user, principal: { type: "human", id: user.id, label: user.login } }, sandbox)
      }), () => Effect.sync(() => {
        socket.removeEventListener("message", message)
        socket.removeEventListener("close", disconnected)
        socket.removeEventListener("error", disconnected)
        self.#attachments.delete(clientId)
        self.#authority.delete(clientId)
        self.#coordinator.detach(clientId)
        Deferred.doneUnsafe(done, Effect.void)
      }))
      return yield* ContainerTerminal.attach(self.#container, transport, {
        ...self.#options, backend: "zmux", access: self.#driver === user.id ? "write" : "read", ...self.dimensions,
        inputToken: () => !self.#stopped && self.#driver === user.id ? self.#epoch : undefined,
        onInputTokenChange: notify => { self.#authority.set(clientId, notify); return () => { self.#authority.delete(clientId) } },
      })
    }).pipe(Effect.scoped)
  }
}
