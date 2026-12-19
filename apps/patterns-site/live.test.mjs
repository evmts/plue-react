// Run with node --test live.test.mjs. Uses a real local HTTP server and Node child.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { test } from "node:test"
import { promisify } from "node:util"
import { bundle } from "./build.mjs"
import { cloudCommand, parseExecution } from "./cloud-run.mjs"

test("Cloud runner downloads and executes the pinned browser artifact and rejects changed bytes", async t => {
  await bundle()
  const bytes = readFileSync(new URL("./site/smithers-runtime.mjs", import.meta.url))
  const hash = createHash("sha256").update(bytes).digest("hex")
  const server = createServer((_request, response) => response.end(bytes))
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const input = "Ada ' \" $HOME & 李"
  const run = async digest => {
    const command = cloudCommand({ id: "simple-workflow", input }, digest)
    assert.ok(!command.includes(input))
    const match = command.match(/^\/usr\/bin\/timeout 25s \/usr\/local\/bin\/node --input-type=module -e '([^']+)' ([a-f0-9]{64}) ([A-Za-z0-9+/=]+)$/)
    assert.ok(match)
    const code = match[1].replace("https://flows.smithers.sh", "http://127.0.0.1:" + server.address().port)
    const started = performance.now()
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, match[2], match[3]])
    return parseExecution({ exitCode: 0, durationMs: performance.now() - started, output: stdout })
  }
  const receipt = await run(hash)
  assert.equal(receipt.result, "Hello, " + input + ".")
  assert.ok(receipt.durationMs > 0)
  await assert.rejects(run("0".repeat(64)), /Bundle changed/)
  assert.throws(() => parseExecution({ exitCode: 1, output: "private diagnostic" }), /Cloud execution failed/)
  assert.throws(() => parseExecution({ exitCode: 0, output: "{}", durationMs: 1 }), /Invalid Cloud result/)
})
