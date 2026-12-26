/** One simulated branch: a real process that asks for a build, and can be cancelled or killed. */
import * as cobuild from "../generated/cobuild.mjs"
import { runCurrent, runSolo } from "./baselines.mjs"
import { idleKeeper, runShared } from "./shared.mjs"

const arms = { shared: runShared, current: runCurrent, solo: runSolo }
const cancellation = new AbortController()
const keeper = process.argv[2] === "shared" ? idleKeeper() : undefined
process.on("message", async (message) => {
  if (message.type === "cancel") return cancellation.abort()
  const began = performance.now()
  const result = await arms[message.arm]({
    ...message.request,
    cobuild,
    keeper,
    signal: cancellation.signal,
    onEvent: (event) => process.send({ type: "event", event })
  }).catch((cause) => ({ status: "error", detail: String(cause?.stack ?? cause) }))
  process.send({ type: "settled", elapsedMs: performance.now() - began, ...result }, () => process.exit(0))
})
process.on("disconnect", () => process.exit(0))
if (keeper === undefined) process.send({ type: "ready" })
else keeper.once("message", () => process.send({ type: "ready" }))
