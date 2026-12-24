// Same session and /exec boundary as apps/sh/worker/Router.ts. The browser
// supplies data only. Never accept a command, program URL or digest from it.
import { liveRequest } from "./site/live-request.mjs"

const asset = "https://flows.smithers.sh/smithers-runtime.mjs"
const runner = `
import { createHash } from "node:crypto"
const [digest, encoded] = process.argv.slice(1)
const response = await fetch("${asset}", { redirect: "error", signal: AbortSignal.timeout(15000) })
if (!response.ok) throw Error("Bundle unavailable")
const bytes = Buffer.from(await response.arrayBuffer())
if (createHash("sha256").update(bytes).digest("hex") !== digest) throw Error("Bundle changed")
const { runCatalog } = await import("data:text/javascript;base64," + bytes.toString("base64"))
const { id, input } = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
console.log(JSON.stringify(await runCatalog(id, input)))
`

export function cloudCommand(request, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Missing runtime digest.")
  const data = new TextEncoder().encode(JSON.stringify(liveRequest(request.id, request.input)))
  const encoded = btoa(String.fromCharCode(...data))
  // Only a fixed program, hexadecimal digest and base64 argument reach the shell.
  return `/usr/bin/timeout 25s /usr/local/bin/node --input-type=module -e '${runner}' ${digest} ${encoded}`
}

export function parseExecution(value) {
  if (value?.exitCode !== 0 || !Number.isFinite(value.durationMs) || value.durationMs < 0 ||
    typeof value.output !== "string" || value.output.length > 65536) throw new Error("Cloud execution failed.")
  const { executionId, childExecutionId, timer, result, lanes, branch, rounds, exhausted } = JSON.parse(value.output)
  if (typeof executionId !== "string" || !/^[0-9a-f-]{36}$/.test(executionId) || typeof result !== "string") {
    throw new Error("Invalid Cloud result.")
  }
  if (timer !== undefined && (!Number.isSafeInteger(timer?.until) || timer.until < 0 ||
    !Number.isSafeInteger(timer.firedAt) || timer.firedAt < timer.until || timer.firedAt > 8640000000000000)) {
    throw new Error("Invalid timer receipt.")
  }
  if (childExecutionId !== undefined &&
    (typeof childExecutionId !== "string" || !/^[a-f0-9]{64}$/.test(childExecutionId))) {
    throw new Error("Invalid child execution ID.")
  }
  if (lanes !== undefined && (!Array.isArray(lanes) || lanes.length > 6 ||
    lanes.some(item => typeof item !== "string" || item.length > 80))) throw new Error("Invalid lane receipt.")
  if (branch !== undefined && (!Number.isInteger(branch) || branch < 0 || branch > 5)) {
    throw new Error("Invalid branch receipt.")
  }
  if (rounds !== undefined || exhausted !== undefined) {
    if (!Array.isArray(rounds) || !rounds.length || rounds.length > 10 ||
      rounds.some(item => typeof item !== "string" || item.length > 256) || typeof exhausted !== "boolean") {
      throw new Error("Invalid iteration receipt.")
    }
  }
  return {
    executionId, result, durationMs: value.durationMs,
    ...(timer ? { timer: { until: timer.until, firedAt: timer.firedAt } } : {}),
    ...(childExecutionId ? { childExecutionId } : {}),
    ...(rounds ? { rounds, exhausted } : {}),
    ...(lanes ? { lanes } : {}), ...(branch !== undefined ? { branch } : {})
  }
}

export async function runCloud(env, authorization, workspace, request, signal) {
  const bundle = await env.ASSETS.fetch(new Request(asset))
  if (!bundle.ok) throw new Error("Runtime unavailable.")
  const hash = await crypto.subtle.digest("SHA-256", await bundle.arrayBuffer())
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
  const response = await fetch(`https://smithers.sh/api/sandboxes/${workspace}/exec`, {
    method: "POST", redirect: "error",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ command: cloudCommand(request, digest), timeoutMs: 30000 }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(35000)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    return { status: [401, 403, 404, 409, 429].includes(response.status) ? response.status : 502 }
  }
  return { status: 200, receipt: parseExecution(await response.json()) }
}
