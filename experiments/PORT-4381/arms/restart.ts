/**
 * Today with a new process for every request: the only way the shipped code answers from the files as they are. It is
 * the reference the expected answers are checked against, and it shows what that costs.
 */
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { Arm, ArmOptions } from "./arm.ts"

const hooks = fileURLToPath(new URL("../hooks.mjs", import.meta.url))
const once = fileURLToPath(new URL("./once.ts", import.meta.url))

export const open = async ({ root }: ArmOptions): Promise<Arm> => ({
  close: async () => {},
  fetch: async (request) => {
    const input = JSON.stringify({ root, url: request.url, method: request.method, body: await request.text() })
    const child = spawn(process.execPath, ["--import", hooks, once], { stdio: ["pipe", "pipe", "inherit"] })
    child.stdin.end(input)
    let output = ""
    for await (const chunk of child.stdout) output += chunk
    return new Response(output, { headers: { "content-type": "application/json" } })
  }
})
