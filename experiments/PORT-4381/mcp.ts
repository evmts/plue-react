/** The live catalog as an MCP server on standard input and output: node --import ./hooks.mjs mcp.ts <flows-root> [index-file] */
import { createInterface } from "node:readline"
import { invoker } from "./arms/arm.ts"
import { LiveCatalog } from "./src/live.ts"
import { mcpFrom } from "./src/serve.ts"

const [root = ".", indexFile] = process.argv.slice(2)
const catalog = new LiveCatalog({ root, invoker, indexFile })
const answer = mcpFrom(catalog)
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue
  let reply: object | undefined
  try {
    reply = await answer(JSON.parse(line))
  } catch {
    reply = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }
  }
  if (reply !== undefined) process.stdout.write(`${JSON.stringify(reply)}\n`)
}
catalog.save()
