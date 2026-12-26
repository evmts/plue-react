/** The host as a real process, killed with SIGKILL in the middle of an answer and started again. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { isOneAnswer } from "../bench/designs.ts"
import { listen } from "../bench/http.ts"
import { spawnHost } from "../bench/processes.ts"
import { makeProvider } from "../bench/provider.ts"
import { freshDir, hear, retries, sleep, textOf } from "./kit.ts"

for (const [kind, calls, retried] of [["openai", 1, 0], ["anthropic", 2, 1]] as const) {
  test(`${kind}: a killed host costs ${calls - 1} more provider calls and ${retried} retries`, async () => {
    const provider = makeProvider()
    const upstream = await listen(provider.handler)
    const start = (port?: number) =>
      spawnHost({ design: "log", kind, provider: `http://127.0.0.1:${upstream.port}`, dir, background: true, port })
    const dir = freshDir()
    const host = await start()
    const url = `http://127.0.0.1:${host.port}/model`
    const answer = hear({ design: "log", url, modelId: "syn-n800-r400", id: "a" })
    await sleep(700)
    await host.kill()
    const next = await start(host.port)
    const heard = await answer
    await next.kill()
    upstream.close()
    assert.deepEqual([isOneAnswer(textOf(heard.events), 800), heard.error], [true, undefined])
    assert.deepEqual([provider.countsOf("none").calls, retries(heard.events)], [calls, retried])
  })
}
