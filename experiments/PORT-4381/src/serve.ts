/**
 * The catalog over HTTP and over MCP.
 *
 * `POST /<flow>` takes the payload as its JSON body and answers `{ ok, data }` or `{ ok, error }`, as the CLI built by
 * `Incur.createCli` does; `/openapi.json` lists every flow that way. MCP `tools/list` carries every schema, so an agent
 * sees what a flow takes without a separate lookup. Every answer names the version that ran.
 */
import type { LiveCatalog, Listed } from "./live.ts"

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

export const fetchFrom = (catalog: LiveCatalog) => async (request: Request): Promise<Response> => {
  const url = new URL(request.url)
  const name = url.pathname.slice(1).split("/").map(decodeURIComponent).join("/")
  if (name === "openapi.json") {
    const paths: Record<string, unknown> = {}
    for (const flow of await catalog.list()) {
      paths[`/${flow.name}`] = {
        post: {
          summary: flow.description,
          "x-flow-version": flow.version,
          "x-flow-status": flow.status,
          ...flow.problem === undefined ? {} : { "x-flow-problem": flow.problem },
          requestBody: { content: { "application/json": { schema: inline(flow) } } }
        }
      }
    }
    return json({ openapi: "3.1.0", info: { title: "flows", version: "0" }, paths })
  }
  if (request.method !== "POST") return json({ ok: false, error: { code: "METHOD_NOT_ALLOWED" } }, 405)
  let input: unknown
  try {
    const text = await request.text()
    input = text === "" ? {} : JSON.parse(text)
  } catch {
    return json({ ok: false, error: { code: "decode_failed", message: "The request body is not JSON" } }, 400)
  }
  const answer = await catalog.call(name, input, { version: request.headers.get("x-flow-version") ?? undefined })
  return json(answer, answer.ok ? 200 : answer.error.code === "unknown_command" ? 404 : 400)
}

const inline = (flow: Listed): Record<string, unknown> => ({
  // Effect writes a struct without fields as "anything but null"; a caller needs to know it takes nothing.
  ...flow.input?.schema.not === undefined
    ? flow.input?.schema ?? {}
    : { type: "object", properties: {}, additionalProperties: false },
  ...flow.input === undefined || Object.keys(flow.input.definitions).length === 0
    ? {}
    : { $defs: flow.input.definitions }
})

/** MCP tool names allow no slash. Two flows that map to one tool name both keep a distinct one. */
const toolNames = (listed: ReadonlyArray<Listed>): ReadonlyMap<string, Listed> => {
  const names = new Map<string, Listed>()
  for (const flow of listed) {
    const base = flow.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60)
    const unique = listed.some((other) =>
      other !== flow && other.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) === base
    )
    names.set(unique ? `${base}_${Buffer.from(flow.name).toString("hex").slice(-8)}` : base, flow)
  }
  return names
}

interface Message {
  readonly id?: string | number
  readonly method?: string
  readonly params?: Record<string, any>
}

/** Answers one MCP message, or `undefined` for a notification. */
export const mcpFrom = (catalog: LiveCatalog) => async (message: Message): Promise<object | undefined> => {
  if (message.id === undefined) return undefined
  const reply = (result: object) => ({ jsonrpc: "2.0", id: message.id, result })
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "live-flows", version: "0" }
      })
    case "ping":
      return reply({})
    case "tools/list": {
      const tools = [...toolNames(await catalog.list())].map(([name, flow]) => ({
        name,
        description: flow.status === "ready"
          ? flow.description ?? flow.name
          : `Cannot run now: ${flow.problem?.message}. ${flow.description ?? ""}`.trim(),
        inputSchema: { type: "object", ...inline(flow) },
        _meta: { flow: flow.name, version: flow.version, status: flow.status }
      }))
      return reply({ tools })
    }
    case "tools/call": {
      const wanted = String(message.params?.name)
      // A name without rewritten characters is the flow itself, which spares listing the tree.
      const flow = /^[A-Za-z0-9-]+$/.test(wanted) ? wanted : toolNames(await catalog.list()).get(wanted)?.name ?? wanted
      const answer = await catalog.call(flow, message.params?.arguments ?? {})
      return reply({
        content: [{ type: "text", text: JSON.stringify(answer) }],
        ...answer.ok ? {} : { isError: true }
      })
    }
    default:
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unknown method ${message.method}` } }
  }
}
