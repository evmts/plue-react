import { liveRequest } from "./live-request.mjs"

export const liveModes = () => `
  <div class="modes" role="group" aria-label="Execution host">
    <button data-run-mode="browser" aria-pressed="true">This browser</button>
    <button data-run-mode="cloud" aria-pressed="false">Smithers Cloud</button>
    <button data-run-mode="dry" aria-pressed="false">Dry run</button>
  </div>
  <div data-mode-panel="dry" hidden><p class="muted">Preview the prompts without executing.</p></div>
  <div data-mode-panel="browser">
    <p class="muted">Runs on this device. No model or sign-in needed.</p>
  </div>
  <div data-mode-panel="cloud" hidden>
    <label>Running Cloud workspace<input id="cloud-workspace" autocomplete="off" placeholder="cloud-…" maxlength="126"></label>
    <label>Smithers token<input id="cloud-token" type="password" autocomplete="off" maxlength="4096"></label>
    <p class="muted">Uses your active <a target="_blank" rel="noopener noreferrer" href="https://smithers.sh/cloud">Cloud session</a>. Input goes to the workspace. The token is used once.</p>
  </div>`

// What each execution host uses to run. An embedding page may replace any of
// them; the defaults are the bundled runtime and the browser's transport.
export const liveServices = ({ browser, cloud } = {}) => ({
  browser: {
    runCatalog: async (...args) => (await import("./smithers-runtime.mjs")).runCatalog(...args),
    ...browser
  },
  cloud: { fetch: globalThis.fetch, ...cloud }
})

export async function runLive(definition, rawInput, host, dialog, signal, services) {
  const payload = liveRequest(definition.id, rawInput)
  const { browser: { runCatalog }, cloud: { fetch } } = liveServices(services)
  if (host === "browser") {
    return { host, ...await runCatalog(payload.id, payload.input, signal) }
  }
  if (host !== "cloud") throw new Error("Choose an execution host.")
  const workspace = dialog.querySelector("#cloud-workspace").value.trim()
  const token = dialog.querySelector("#cloud-token")
  const authorization = "Bearer " + token.value.trim()
  token.value = ""
  const response = await fetch("/api/sessions/cloud/run", {
    method: "POST", redirect: "error", credentials: "omit", signal,
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ ...payload, workspace })
  })
  if (!response.ok) {
    const messages = {
      401: "Check your Smithers token.",
      403: "You need access to run this workspace.",
      404: "Cloud workspace unavailable.",
      409: "Check that the Cloud workspace is running.",
      429: "Cloud rate limit reached."
    }
    throw new Error(messages[response.status] ?? "Cloud run failed. Check the workspace and runtime version.")
  }
  const { result, executionId, childExecutionId, timer, durationMs, lanes, branch, rounds, exhausted } = await response.json()
  if (typeof result !== "string" || typeof executionId !== "string" || !Number.isFinite(durationMs)) {
    throw new Error("Missing Cloud execution receipt.")
  }
  return { host, workspace, result, executionId, childExecutionId, timer, durationMs, lanes, branch, rounds, exhausted }
}
