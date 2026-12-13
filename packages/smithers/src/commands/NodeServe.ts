/**
 * `smthrs node serve`: one local node over a SQLite shard, serving stdio MCP to
 * a local agent and loopback HTTP for hub replication.
 *
 * @since 1.0.0
 */

import { Core, McpAdapter, Principal } from "@smthrs/app-core"
import { ShardClient, ShardProtocol, ShardServer } from "@smthrs/sync"
import { Effect, Schema } from "effect"
import { Cli, z } from "incur"
import { once } from "node:events"
import { createServer, type IncomingMessage } from "node:http"
import { DatabaseSync } from "node:sqlite"
import type { Readable, Writable } from "node:stream"
import { normalizeOrigin } from "../cli/McpRemote.ts"
import * as McpStdio from "../cli/McpStdio.ts"
import * as CliError from "../CliError.ts"

const appendCapability = "shard:append"
const scopedCapability = (operation: "read" | "sync" | "replicate", shard: string) => `shard:${operation}:${shard}`
const decodeShard = Schema.decodeUnknownSync(ShardProtocol.ShardId)
const decodeStream = Schema.decodeUnknownSync(ShardProtocol.StreamId)
const decodeSubmit = Schema.decodeUnknownSync(ShardProtocol.SubmitRequest)
const bodyLimit = 1_048_576
const refused = (fault: CliError.Fault, code: string, message: string) => new CliError.Refused({ fault, code, message })

class RequestTooLarge extends Error {}

const readBody = async (request: IncomingMessage): Promise<string> => {
  if (Number(request.headers["content-length"]) > bodyLimit) throw new RequestTooLarge()
  const chunks: Array<Buffer> = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer
    bytes += buffer.byteLength
    if (bytes > bodyLimit) throw new RequestTooLarge()
    chunks.push(buffer)
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))
}

/**
 * A hub shard transport and the normalized origin it talks to.
 * @category models
 * @since 1.0.0
 */
export interface NodeHub extends ShardClient.Transport {
  readonly origin: string
}

/**
 * Talks to a hub over HTTP with a bearer token; redirects are refused.
 * @category constructors
 * @since 1.0.0
 */
export const httpTransport = (origin: string, token: string): NodeHub => {
  const base = normalizeOrigin(origin)
  const request = <A>(path: string, decode: (input: unknown) => A, body?: unknown) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(new URL(path, base), {
          signal,
          redirect: "error",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
        })
        if (!response.ok) throw refused("dependency", "hub_shard_refused", "Hub refused shard request")
        return decode(await response.json())
      },
      catch: () => new ShardProtocol.ShardError({ reason: "out_of_range", message: "Hub shard request failed" })
    })
  return {
    origin: base,
    submit: (command) => request("/api/shard/submit", Schema.decodeUnknownSync(ShardProtocol.SubmitResponse), command),
    pull: (pull) =>
      request(`/api/shard/pull?${ShardProtocol.pullQuery(pull)}`, Schema.decodeUnknownSync(ShardProtocol.PullResponse)),
    snapshot: (shard) =>
      request(
        `/api/shard/snapshot?${new URLSearchParams({ shard })}`,
        Schema.decodeUnknownSync(ShardProtocol.SnapshotResponse)
      )
  }
}

type AuthorityRun = Core.Requested & { readonly position: ShardProtocol.ShardPosition }

interface Data {
  readonly shard: string
  readonly node: string
  readonly mode: "authority" | "replica"
  readonly head: ShardServer.Head
  readonly entries: ReadonlyArray<ShardProtocol.Entry>
  readonly receipts: Readonly<Record<string, ShardServer.Receipt>>
  readonly authorityRuns?: Readonly<Record<string, AuthorityRun>>
  readonly client: ShardClient.ClientState
}

/**
 * What `startNode` serves: the SQLite file, the shard and node ids, and the agent token.
 * @category models
 * @since 1.0.0
 */
export interface NodeOptions {
  readonly file: string
  readonly shard: string
  readonly node: string
  readonly token: string
  readonly verify?: Principal.Verify
  readonly hub?: NodeHub
  readonly commandId?: Effect.Effect<string>
  readonly port?: number
  /** Flows the node hosts beside `shard/append`. A person-only flow is absent from `tools/list` and refused on call. */
  readonly flows?: ReadonlyArray<Core.Flow>
}

/**
 * The streams one local agent speaks MCP over. `maxBytes` bounds an unterminated frame (McpStdio's default).
 * @category models
 * @since 1.0.0
 */
export interface NodeStdio {
  readonly input: Readable
  readonly output: Writable
  readonly signal?: AbortSignal | undefined
  readonly maxBytes?: number | undefined
}

/**
 * How a stdio session ended: the agent closed its input, or a frame passed the bound and the session was refused.
 * @category models
 * @since 1.0.0
 */
export type StdioEnd = "closed" | "mcp_input_too_large"

/**
 * Opens the SQLite shard, starts the engine and binds the loopback HTTP listener.
 * @category constructors
 * @since 1.0.0
 */
export const startNode = async (options: NodeOptions) => {
  if (options.token.length < 24) {
    throw refused("user", "node_token_too_short", "Node requires an agent token of at least 24 characters")
  }
  const shard = decodeShard(options.shard)
  const stream = decodeStream(options.shard)
  const hubOrigin = options.hub === undefined ? null : normalizeOrigin(options.hub.origin)
  const db = new DatabaseSync(options.file)
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE")
    db.exec("BEGIN EXCLUSIVE; COMMIT")
    db.exec("CREATE TABLE IF NOT EXISTS node_shard (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)")
    db.exec(
      "CREATE TABLE IF NOT EXISTS node_replica_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), hub_origin TEXT NOT NULL)"
    )
    const select = db.prepare("SELECT state FROM node_shard WHERE id = 1")
    const write = db.prepare("INSERT OR REPLACE INTO node_shard (id, state) VALUES (1, ?)")
    const saved = select.get() as { state: string } | undefined
    const mode = options.hub === undefined ? "authority" : "replica"
    let data: Data = saved === undefined
      ? {
        shard,
        node: options.node,
        mode,
        head: { epoch: 0, head: 0, floor: 0, snapshot: null },
        entries: [],
        receipts: {},
        client: ShardClient.initialState
      }
      : JSON.parse(saved.state) as Data
    if (data.shard !== shard || data.node !== options.node || data.mode !== mode) {
      throw refused("user", "node_sqlite_mismatch", "SQLite belongs to a different shard, node or mode")
    }
    const metadata = db.prepare("SELECT hub_origin FROM node_replica_metadata WHERE id = 1")
      .get() as { hub_origin: string } | undefined
    if (mode === "replica" && saved !== undefined && metadata?.hub_origin !== hubOrigin) {
      throw refused(
        "user",
        "node_replica_hub_mismatch",
        "SQLite replica belongs to another hub or has no recorded hub identity"
      )
    }
    if (saved === undefined) {
      db.exec("BEGIN IMMEDIATE")
      write.run(JSON.stringify(data))
      if (hubOrigin !== null) {
        db.prepare("INSERT INTO node_replica_metadata (id, hub_origin) VALUES (1, ?)").run(hubOrigin)
      }
      db.exec("COMMIT")
    }
    const atomic = <A>(body: () => A): A => {
      const previous = data
      db.exec("BEGIN IMMEDIATE")
      try {
        const value = body()
        if (data !== previous) write.run(JSON.stringify(data))
        db.exec("COMMIT")
        return value
      } catch (error) {
        data = previous
        db.exec("ROLLBACK")
        throw error
      }
    }
    const keyOf = (key: ShardProtocol.CommandKey) => JSON.stringify(key)
    const local = ShardServer.make({
      shard,
      store: {
        atomic,
        head: () => data.head,
        setHead: (head) => {
          data = { ...data, head }
        },
        receipt: (key) => data.receipts[keyOf(key)],
        putReceipt: (key, receipt) => {
          data = { ...data, receipts: { ...data.receipts, [keyOf(key)]: receipt } }
        },
        append: (entry) => {
          data = { ...data, entries: [...data.entries, entry] }
        },
        read: (after, limit) => data.entries.filter((entry) => entry.seq > after).slice(0, limit),
        dropThrough: (seq) => {
          data = { ...data, entries: data.entries.filter((entry) => entry.seq > seq) }
        }
      }
    })
    const replica = options.hub === undefined ? undefined : await Effect.runPromise(ShardClient.make({
      shard,
      node: options.node,
      transport: options.hub,
      store: {
        load: Effect.sync(() => data.client),
        modify: (f) =>
          Effect.sync(() =>
            atomic(() => {
              const [value, client] = f(data.client)
              data = { ...data, client }
              return value
            })
          )
      },
      apply: (delivery) =>
        Effect.sync(() =>
          atomic(() => {
            if (delivery._tag === "Reset") {
              const { position, state } = delivery.snapshot
              data = {
                ...data,
                head: { epoch: position.epoch, head: position.seq, floor: position.seq, snapshot: state },
                entries: []
              }
            } else {
              data = {
                ...data,
                head: { ...data.head, head: delivery.through.seq, epoch: delivery.through.epoch },
                entries: [...data.entries.filter((entry) => entry.seq < delivery.entries[0]!.seq), ...delivery.entries]
              }
            }
          })
        )
    }))
    const sync = Effect.gen(function*() {
      const position = yield* (replica?.sync ?? local.head)
      return { position, terminalFailures: data.client.terminalFailures ?? [] }
    })
    const verify = options.verify ?? Principal.sessions({
      [options.token]: { kind: "mcp", subject: options.node, session: options.node, capabilities: [appendCapability] }
    })
    const credentials = Principal.make({ verify })
    const commandId = options.commandId ?? Effect.sync(() => globalThis.crypto.randomUUID())
    const commitRefused = () =>
      new Core.CoreError({
        reason: "operation_failed",
        target: "shard/append",
        code: "shard_commit_refused",
        detail: "The shard did not commit the command."
      })
    const commitAuthority = (payload: Core.Json, atSequence: (seq: number) => Core.Requested) =>
      Effect.gen(function*() {
        const key = [options.node, yield* commandId] as const
        const { epoch } = yield* local.head
        const result = yield* local.submit({
          version: 2,
          shard,
          epoch,
          command: { key, stream, payload }
        }, (position) => {
          const run = { ...atSequence(position.seq), position }
          data = { ...data, authorityRuns: { ...data.authorityRuns, [keyOf(key)]: run } }
        }).pipe(Effect.mapError(commitRefused))
        // Duplicate is returned only after checking the stored command hash.
        if (
          (result._tag !== "Accepted" && result._tag !== "Duplicate") ||
          result.key[0] !== key[0] || result.key[1] !== key[1] || result.position.shard !== shard
        ) return yield* commitRefused()

        const saved = data.authorityRuns?.[keyOf(key)]
        if (saved !== undefined) {
          return { _tag: result._tag === "Accepted" ? "Committed" : "Duplicate", run: saved } as const
        }
        if (result._tag === "Accepted") return yield* commitRefused()
        // Older files retained the command hash and position. The append output
        // is the verified payload, and its cause is determined by that position.
        return { _tag: "Duplicate", run: { ...atSequence(result.position.seq), position: result.position } } as const
      })
    const engine = await Effect.runPromise(Core.make({
      credentials,
      initialJournalSeq: replica === undefined ? data.head.head : data.client.nextCommand,
      ...(replica === undefined
        ? {
          commit: commitAuthority,
          initialReceipts: Object.values(data.authorityRuns ?? {}).map(({ cause }) => ({ receipt: cause }))
        }
        : { persist: (run: Core.Requested) => Effect.asVoid(replica.enqueue(stream, run.output)) }),
      flows: [{
        tag: "shard/append",
        title: "Append shard event",
        capabilities: [appendCapability],
        payload: { type: "object", properties: {}, additionalProperties: true },
        run: (payload) => payload
      }, ...(options.flows ?? [])]
    }))
    // Decision 0173 §1: a local agent speaks MCP over stdio straight to this engine. MCP evidence always mints an
    // `act: "agent"` principal, so person-only flows are left out of `tools/list` and refused on `tools/call`.
    const serveStdio = async (io: NodeStdio): Promise<StdioEnd> => {
      const opened = await Effect.runPromise(Effect.result(McpAdapter.make({
        engine,
        evidence: { kind: "mcp", transport: "stdio", tokenRef: options.token },
        name: "smithers-node"
      })))
      if (opened._tag === "Failure") {
        throw refused("bug", "node_agent_token_refused", "The node refused its own agent token")
      }
      const server = opened.success
      const write = async (line: string) => {
        if (!io.output.write(`${line}\n`)) await once(io.output, "drain")
      }
      // McpStdio answers syntax errors itself and forwards only complete, parseable lines.
      const framed = McpStdio.input(io.output, io.maxBytes)
      const onError = (cause: Error) => framed.destroy(cause)
      const stop = () => {
        io.input.unpipe(framed)
        framed.end()
      }
      io.input.on("error", onError)
      io.signal?.addEventListener("abort", stop, { once: true })
      if (io.signal?.aborted) stop()
      else io.input.pipe(framed)
      let pending = Buffer.alloc(0)
      try {
        for await (const chunk of framed) {
          pending = Buffer.concat([pending, chunk as Buffer])
          for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
            const line = pending.subarray(0, end).toString("utf8")
            pending = pending.subarray(end + 1)
            const reply = await Effect.runPromise(server.handle(line))
            if (reply !== undefined) await write(reply)
          }
        }
        return "closed"
      } catch (error) {
        if (!(error instanceof CliError.Refused) || error.code !== "mcp_input_too_large") throw error
        await write(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: error.message, data: { code: error.code } }
        }))
        return "mcp_input_too_large"
      } finally {
        io.input.unpipe(framed)
        io.input.off("error", onError)
        io.signal?.removeEventListener("abort", stop)
        framed.destroy()
      }
    }
    const server = createServer(async (request, response) => {
      try {
        const host = request.headers.host?.toLowerCase()
        const port = request.socket.localPort
        const origin = request.headers.origin
        if (
          request.headersDistinct.host?.length !== 1 ||
          !["localhost", "127.0.0.1", `localhost:${port}`, `127.0.0.1:${port}`].includes(host ?? "") ||
          (origin !== undefined && origin !== `http://localhost:${port}` && origin !== `http://127.0.0.1:${port}`)
        ) {
          response.writeHead(403).end()
          return
        }
        const path = request.url ?? "/"
        if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
          response.writeHead(400).end()
          return
        }
        const url = new URL(path, "http://localhost")
        const tokenRef = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? "")?.[1]
        if (tokenRef === undefined) {
          response.writeHead(401).end()
          return
        }
        const evidence = { kind: "mcp", transport: "http", tokenRef } as const
        const json = (value: unknown) =>
          response.writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(value))
        if (request.method === "POST" && url.pathname === "/mcp") {
          const connection = await Effect.runPromise(Effect.result(McpAdapter.make({ engine, evidence })))
          if (connection._tag === "Failure") {
            response.writeHead(401).end()
            return
          }
          const message = await Effect.runPromise(connection.success.handle(await readBody(request)))
          if (message === undefined) response.writeHead(202).end()
          else response.writeHead(200, { "content-type": "application/json" }).end(message)
          return
        }
        const principal = await Effect.runPromise(Effect.result(credentials.mint(evidence)))
        if (principal._tag === "Failure") {
          response.writeHead(401).end()
          return
        }
        const authority = credentials.authority(principal.success)
        if (authority?.act !== "agent") {
          response.writeHead(403).end()
          return
        }
        const holds = (capability: "replicate" | "read" | "sync") =>
          authority.capabilities.includes(scopedCapability(capability, shard))
        if (request.method === "POST" && url.pathname === "/api/shard/submit" && replica === undefined) {
          if (!holds("replicate")) {
            response.writeHead(403).end()
            return
          }
          const submit = decodeSubmit(JSON.parse(await readBody(request)))
          if (
            submit.command.key[0] !== authority.subject || submit.command.stream !== stream || submit.shard !== shard
          ) {
            response.writeHead(403).end()
            return
          }
          json(await Effect.runPromise(local.submit(submit)))
        } else if (request.method === "GET" && url.pathname === "/api/shard/pull") {
          if (!holds("read") || url.searchParams.get("shard") !== shard) {
            response.writeHead(403).end()
            return
          }
          json(
            await Effect.runPromise(
              local.pull(await Effect.runPromise(ShardProtocol.decodePullQuery(url.searchParams)))
            )
          )
        } else if (request.method === "GET" && url.pathname === "/api/shard/snapshot") {
          if (!holds("read") || url.searchParams.get("shard") !== shard) {
            response.writeHead(403).end()
            return
          }
          json(await Effect.runPromise(local.snapshot(shard)))
        } else if (request.method === "POST" && url.pathname === "/api/shard/sync") {
          if (!holds("sync")) {
            response.writeHead(403).end()
            return
          }
          json(await Effect.runPromise(sync))
        } else {
          response.writeHead(404).end()
        }
      } catch (error) {
        if (error instanceof RequestTooLarge) {
          response.writeHead(413, { connection: "close" }).end()
        } else {
          response.writeHead(400).end()
        }
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(options.port ?? 0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (address === null || typeof address === "string") {
      throw refused("infra", "node_tcp_bind_failed", "Node failed to bind TCP")
    }
    return {
      origin: `http://127.0.0.1:${address.port}`,
      /** The node's one engine. In-process CLI, SDK and GUI adapters open their doors on it beside stdio MCP. */
      engine,
      sync: () => Effect.runPromise(sync),
      serveStdio,
      close: () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => {
            db.close()
            if (error === undefined) resolve()
            else reject(error)
          })
        )
    }
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * The `node serve` command, reading its tokens from `environment`.
 * @category constructors
 * @since 1.0.0
 */
export const registerNode = (
  environment: Record<string, string | undefined>,
  host: Partial<Pick<NodeStdio, "input" | "output" | "signal">> = {}
) =>
  Cli.create("node", { description: "Local Smithers node" }).command("serve", {
    description: "Serve a local SQLite shard and stdio MCP",
    options: z.object({
      file: z.string(),
      shard: z.string(),
      node: z.string(),
      port: z.coerce.number().int().min(0).max(65_535).default(0),
      hub: z.string().optional().describe("Hub URL with the origin approved by SMITHERS_HUB_ORIGIN"),
      replicationNode: z.string().min(1).optional()
    }),
    run: async ({ options }) => {
      const token = environment["SMITHERS_NODE_AGENT_TOKEN"] ?? ""
      const hubToken = environment["SMITHERS_HUB_AGENT_TOKEN"] ??
        environment["SMITHERS_HUB_TOKEN"] ?? environment["SMITHERS_TOKEN"]
      const replicationToken = environment["SMITHERS_NODE_REPLICATION_TOKEN"]
      const syncToken = environment["SMITHERS_NODE_SYNC_TOKEN"]
      const { hub, replicationNode, ...local } = options
      let transport: NodeHub | undefined
      if (hub !== undefined) {
        if (!hubToken) throw refused("user", "hub_token_required", "A hub replication token is required")
        const approved = environment["SMITHERS_HUB_ORIGIN"]
        if (!approved) throw refused("user", "hub_origin_required", "Hub replication requires SMITHERS_HUB_ORIGIN")
        const origin = normalizeOrigin(hub)
        if (origin !== normalizeOrigin(approved)) {
          throw refused("user", "hub_origin_mismatch", "--hub must match SMITHERS_HUB_ORIGIN")
        }
        transport = httpTransport(origin, hubToken)
      }
      if ((replicationToken === undefined) !== (replicationNode === undefined) || replicationNode === local.node) {
        throw refused(
          "user",
          "node_replication_config_invalid",
          "Configure a dedicated node replication token and a distinct replication node ID"
        )
      }
      const tokens = [token, replicationToken, syncToken].filter((value): value is string => value !== undefined)
      if (tokens.some((value) => value.length < 24) || new Set(tokens).size !== tokens.length) {
        throw refused("user", "node_tokens_invalid", "Local node tokens must be distinct and at least 24 characters")
      }
      const grants: Record<string, Principal.Grant> = {
        [token]: { kind: "mcp", subject: local.node, session: local.node, capabilities: [appendCapability] }
      }
      if (replicationToken !== undefined && replicationNode !== undefined) {
        grants[replicationToken] = {
          kind: "mcp",
          subject: replicationNode,
          session: replicationNode,
          capabilities: [scopedCapability("replicate", local.shard), scopedCapability("read", local.shard)]
        }
      }
      if (syncToken !== undefined) {
        grants[syncToken] = {
          kind: "mcp",
          subject: local.node,
          session: local.node,
          capabilities: [scopedCapability("read", local.shard), scopedCapability("sync", local.shard)]
        }
      }
      const node = await startNode({
        ...local,
        token,
        verify: Principal.sessions(grants),
        ...(transport === undefined ? {} : { hub: transport })
      })
      const abort = new AbortController()
      const stopped = new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true })
      )
      const stop = () => abort.abort()
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      host.signal?.addEventListener("abort", stop, { once: true })
      if (host.signal?.aborted) stop()
      const input = host.input ?? process.stdin
      try {
        process.stderr.write(`Smithers node listening on ${node.origin}\n`)
        const ended = await node.serveStdio({ input, output: host.output ?? process.stdout, signal: abort.signal })
        if (ended === "mcp_input_too_large") {
          // The agent already holds the typed JSON-RPC refusal on its channel, so the session ends cleanly (exit 0).
          // stdout carries only MCP frames, so the diagnostic goes to stderr and the CLI envelope stays off stdout.
          process.stderr.write("MCP stdio input exceeds its buffer limit (mcp_input_too_large)\n")
          return
        }
        // The agent closed stdio. The loopback HTTP listener keeps serving replication until a signal stops it.
        await stopped
      } finally {
        input.pause()
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        host.signal?.removeEventListener("abort", stop)
        await node.close()
      }
    }
  })
