import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { type Message, parseEvent } from "../claude-sync/transcript.ts"

const session = randomUUID()
const line = (content: unknown, role = "user") =>
  JSON.stringify({
    sessionId: session,
    uuid: randomUUID(),
    type: role,
    message: { role, content },
    timestamp: new Date().toISOString()
  }) + "\n"

test("Claude text projection drops sensitive events and bounds even multi-part Unicode", () => {
  assert.equal(parseEvent(line("password: fakeCredential"), session), "withheld")
  assert.equal(parseEvent(line("-----BEGIN PRIVATE KEY-----"), session), "withheld")
  assert.equal(parseEvent(line("hi"), randomUUID()), "invalid")
  assert.deepEqual(parseEvent(line([{ type: "tool_result", content: "private" }]), session), [])
  const policy = "ElizaOS policy at https://example.org/very/long/path/to/public/installation/docs/" + "a".repeat(65)
  const projected = parseEvent(line(policy), session)
  assert.ok(Array.isArray(projected))
  assert.equal(projected[0]?.text, policy.slice(0, -65) + "[redacted]")
  const text = "x ".repeat(7999) + " 🍉 after"
  const parts = parseEvent(line(text), session)
  assert.ok(Array.isArray(parts))
  assert.equal(parts.length, 2)
  assert.notEqual(parts[0]?.id, parts[1]?.id)
  assert.equal(parts.map((p) => p.text).join(""), text)
  assert.equal(parts[0]?.text.length, 15999)
})

test("one project through the Smithers host, restart after lost ack and independent destinations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "claude-sync-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, "projects", "demo")
  const folder = join(root, "export")
  const state = join(root, "state")
  const file = join(project, session + ".jsonl")
  mkdirSync(project, { recursive: true })
  writeFileSync(
    file,
    line("question") + line([
      { type: "text", text: "answer" },
      { type: "thinking", thinking: "private" },
      { type: "tool_use", input: "private" }
    ], "assistant") + line("token=fakeCredential") + line("partial").trimEnd()
  )
  symlinkSync(file, join(project, randomUUID() + ".jsonl"))
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import=vibelang/register",
      join(import.meta.dirname, "../claude-sync/run.mjs"),
      "--project",
      project,
      "--state",
      state,
      ...args
    ], { env: { ...process.env, CLAUDE_CONFIG_DIR: root, SMITHERS_SYNC_TOKEN: "test-only" } })
    return JSON.parse(stdout)
  }
  assert.deepEqual(await run("--dry-run"), { files: 1, eligible: 2, withheld: 1, invalid: 0, delivered: 0 })
  assert.equal(existsSync(state), false)
  assert.equal((await run("--folder", folder)).delivered, 2)
  const bodies: Message[][] = []
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer test-only")
    let data = ""
    for await (const chunk of req) data += chunk
    assert.ok(Buffer.byteLength(data) <= 256 * 1024)
    const batch = JSON.parse(data).messages
    assert.ok(batch.length <= 20)
    bodies.push(batch)
    res.end(JSON.stringify({ ok: bodies.length !== 1 }))
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const send = () => run("--url", "http://127.0.0.1:" + address.port)
  await assert.rejects(send())
  writeFileSync(file, "")
  assert.equal((await send()).delivered, 2)
  assert.deepEqual(bodies[0], bodies[1])
  assert.deepEqual(bodies[0]!.map((m) => m.text), ["question", "answer"])
  assert.equal(readdirSync(folder).length, 2)
  for (const m of bodies[0]!) {
    assert.deepEqual(JSON.parse(readFileSync(join(folder, m.id + ".json"), "utf8")), m)
  }
  appendFileSync(file, Array.from({ length: 25 }, () => line("🙂 ".repeat(4800))).join(""))
  assert.equal((await send()).delivered, 25)
  assert.equal((await send()).delivered, 0)
  assert.equal(bodies.flat().length, 29)
})
