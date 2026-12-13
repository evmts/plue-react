import { PassThrough } from "node:stream"
import { expect, test } from "vitest"
import { registerNode } from "../src/commands/NodeServe.ts"

test("node serve closes when the host cancels during startup", { timeout: 5000 }, async () => {
  const controller = new AbortController()
  const input = new PassThrough()
  const cli = registerNode({
    get SMITHERS_NODE_AGENT_TOKEN() {
      // Cancel on the first yield from startNode, before its listener is ready.
      queueMicrotask(() => controller.abort())
      return "test-only-node-agent-token-never-deployed"
    }
  }, { signal: controller.signal, input, output: new PassThrough() })
  const errors: Array<number> = []
  await cli.serve(["serve", "--file", ":memory:", "--shard", "repo:example/project", "--node", "local"], {
    exit: (code) => {
      if (code) errors.push(code)
    }
  })
  expect(errors).toEqual([])
  expect(controller.signal.aborted).toBe(true)
  expect(input.isPaused()).toBe(true)
})
