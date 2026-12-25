import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import * as path from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { invoker } from "../arms/arm.ts"
import * as Original from "../arms/original.ts"
import { flowSource, replace, temporary, write } from "../bench/trees.ts"
import { LiveCatalog } from "../src/live.ts"
import { fetchFrom, mcpFrom } from "../src/serve.ts"

const at = (file: string) => fileURLToPath(new URL(file, import.meta.url))

test("two flows that map to one tool name keep the catalog, and each other", async () => {
  const root = path.join(temporary(), "flows")
  write(root, "a/b/flow.ts", flowSource({ says: "nested" }))
  write(root, "a_b/flow.ts", flowSource({ says: "flat" }))
  const mcp = mcpFrom(new LiveCatalog({ root, invoker }))
  const { result } = await mcp({ id: 1, method: "tools/list" }) as { result: { tools: Array<{ name: string; _meta: { flow: string } }> } }
  assert.equal(new Set(result.tools.map(({ name }) => name)).size, 2)
  for (const { _meta, name } of result.tools) {
    assert.match(name, /^[A-Za-z0-9_-]{1,64}$/)
    const reply = await mcp({ id: 2, method: "tools/call", params: { name, arguments: { number: 1 } } }) as {
      result: { content: [{ text: string }] }
    }
    assert.equal(JSON.parse(reply.result.content[0].text).data.said, _meta.flow === "a_b" ? "flat" : "nested")
  }
  // What the shipped catalog does with the same tree.
  const original = await Original.open({ root })
  const response = await original.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    })
  ).then((reply) => reply.text(), (error: Error) => error.message)
  await original.close()
  assert.match(response, /Duplicate MCP tool name: a_b/)
})

test("an MCP client over standard input sees an edit on its next call", async () => {
  const root = path.join(temporary(), "flows")
  write(root, "review/flow.ts", flowSource({ says: "v1" }))
  const child = spawn(process.execPath, ["--import", at("../hooks.mjs"), at("../mcp.ts"), root], {
    stdio: ["pipe", "pipe", "inherit"]
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const ask = async (method: string, params: object = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`)
    const reply = JSON.parse((await lines.next()).value!)
    assert.equal(reply.id, id)
    return reply.result
  }
  assert.ok((await ask("initialize", { protocolVersion: "2025-06-18" })).capabilities.tools)
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
  assert.deepEqual(Object.keys((await ask("tools/list")).tools[0].inputSchema.properties), ["number"])
  const call = (input: object) => ask("tools/call", { name: "review", arguments: input })
  assert.match((await call({ number: 1 })).content[0].text, /"said":"v1"/)
  replace(root, "review/flow.ts", flowSource({ says: "v2", fields: "title: Schema.String" }))
  assert.match((await call({ number: 1, title: "t" })).content[0].text, /"said":"v2"/)
  assert.deepEqual(Object.keys((await ask("tools/list")).tools[0].inputSchema.properties), ["number", "title"])
  assert.equal((await call({ number: 1 })).isError, true)
  child.stdin.end()
  await new Promise((resolve) => child.on("close", resolve))
})

test("HTTP refuses what is not a call", async () => {
  const root = path.join(temporary(), "flows")
  write(root, "none/flow.ts", flowSource({ says: "x" }).replace(/Schema\.Struct\(\{ number: Schema\.Number \}\)/, "Schema.Struct({})"))
  const fetch = fetchFrom(new LiveCatalog({ root, invoker }))
  const post = async (name: string, body: string) =>
    (await fetch(new Request(`http://localhost/${name}`, { method: "POST", body }))).status
  assert.equal(await post("none", "{}"), 200)
  assert.equal(await post("none", `{"extra":1}`), 400)
  assert.equal(await post("none", "{"), 400)
  assert.equal(await post("../none", "{}"), 200, "the URL parser removes dot segments before the catalog sees them")
  assert.equal(await post("%2e%2e%2fnone", "{}"), 404)
  assert.equal((await fetch(new Request("http://localhost/none"))).status, 405)
})
