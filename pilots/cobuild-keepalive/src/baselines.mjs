/** Today's cooperative build, and a build that shares nothing. */
import { publish, readResult, sleep, startStep, timing } from "./common.mjs"

const aborted = { status: "cancelled" }

/** Runs the step in this process, as PackageRunner does, stopping it on cancellation. */
const runStep = async (request, signal) => {
  const step = startStep(request)
  const stop = () => step.stop()
  signal.addEventListener("abort", stop, { once: true })
  if (signal.aborted) stop()
  const result = await step.done
  signal.removeEventListener("abort", stop)
  return signal.aborted ? aborted : result
}

/** The real `openSession`, settled in the order PackageRunner settles a lease. */
export const runCurrent = async ({ cobuild, root, context, key, durationMs, fails, signal, onEvent }) => {
  const label = "//pilot:build"
  const session = cobuild.openSession({
    workspaceRoot: root,
    cacheDirectory: ".cache",
    environment: { SMITHERS_COBUILD_CONTEXT: context },
    remoteCache: undefined,
    log: () => undefined,
    warn: () => undefined,
    settings: { ...cobuild.defaultSettings, ...timing },
    signal
  })
  while (true) {
    const phase = session.phase(label, key)
    let decision
    if (typeof phase === "object" || phase === "fresh") {
      const hit = readResult(root, key)
      if (hit !== undefined) return { status: "green", output: hit }
    }
    if (typeof phase === "object") {
      decision = session.onFinishedWithoutHit({ label, mode: phase.mode, timeoutMs: 0 })
    } else {
      decision = await session.enter({ label, key, timeoutMs: 0, remotePublishable: false, signal })
      if (decision._tag === "finished") {
        const hit = readResult(root, key)
        if (hit !== undefined) return { status: "green", output: hit }
        decision = session.onFinishedWithoutHit({ label, mode: decision.mode, timeoutMs: 0 })
      }
    }
    if (decision._tag === "aborted") return aborted
    if (decision._tag === "failed") return { status: "failed" }
    if (decision._tag === "defer") {
      await sleep(decision.retryAfterMs)
      continue
    }
    const { lease } = decision
    if (phase === "waiting") {
      const hit = readResult(root, key)
      if (hit !== undefined) {
        await lease?.abandon()
        return { status: "green", output: hit }
      }
    }
    onEvent(lease === undefined ? "fail-open" : "started")
    const result = await runStep({ root, key, durationMs, fails }, signal)
    if (result.status === "green") {
      publish(root, key, result.output)
      if (lease?.isOwned()) await lease.finish()
      else await lease?.abandon()
    } else if (result.status === "failed" && lease?.isOwned()) await lease.fail()
    else await lease?.abandon()
    return result
  }
}

/** One branch alone. A build killed under it is rerun, which is all a solo user can do. */
export const runSolo = async ({ root, key, durationMs, fails, signal, onEvent }) => {
  while (true) {
    onEvent("started")
    const result = await runStep({ root, key, durationMs, fails }, signal)
    if (result.status === "crashed") continue
    if (result.status === "green") publish(root, key, result.output)
    return result
  }
}
