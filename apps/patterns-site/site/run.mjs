import { formatHint, lanes, problem, resolve } from "./flow.mjs"
import { complete } from "./local-model.mjs"

async function completeApi({ system, prompt, api, signal, progress }) {
  const base = (api?.url || "").trim().replace(/\/+$/, "")
  const model = (api?.model || "").trim()
  if (!base || !model) throw new Error("Enter an API base URL and model name.")
  progress(`Calling ${model}…`)
  const headers = { "Content-Type": "application/json" }
  if (api.key?.trim()) headers.Authorization = `Bearer ${api.key.trim()}`
  const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt }
      ]
    })
  })
  // A server may reflect request credentials in diagnostics. Never record its body.
  if (!response.ok) throw new Error(`API error (${response.status}). Check the endpoint and settings.`)
  const data = await response.json().catch(() => null)
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("The API returned an empty response.")
  }
  const key = api.key?.trim()
  return key ? content.trim().replaceAll(key, "[redacted]") : content.trim()
}

function dryRunOutput(step, system, prompt) {
  return `[Dry run · ${step.name}]\n\n--- System ---\n${system}\n\n--- Prompt ---\n${prompt}`
}

// A host supplies human interactions and receives progress. The Smithers
// engine is the only component that schedules or takes paths.
export async function play(flow, input, {
  execute,
  signal,
  emit,
  ask,
  manual = false,
  cache = false,
  mode = "local",
  inputs = {},
  api = null,
  runModelStep = null,
  stepThrough = false
}) {
  const issue = problem(flow)
  if (issue) throw new Error(issue)
  const namedDefs = flow.trigger.inputs ?? []
  const cleanedInputs = {}
  for (const def of namedDefs) {
    const val = String(inputs?.[def.key] ?? "").trim()
    if (!val) throw new Error(`Provide “${def.label}” for this run.`)
    cleanedInputs[def.key] = val
  }
  const effectiveInput = input.trim() || Object.entries(cleanedInputs).map(([k, v]) => `${k}: ${v}`).join("\n")
  if (!effectiveInput) throw new Error("Provide trigger input for this run.")
  const event = (step, status, text) => emit({ step, status, text })
  const pass = new Map()
  signal.throwIfAborted()
  event(flow.trigger, "done", effectiveInput)

  const action = async (step, phase, state, parts, active) => {
    const { kind, role, key } = step
    const text = resolve(step.text, state.values)
    const hint = formatHint(step)
    const taskText = hint ? `${text}\n\nOutput format: ${hint}` : text
    const progress = msg => event(step, "running", msg)
    const stream = msg => event(step, "writing", msg)
    const infer = async options => {
      if (mode === "mcp" && typeof runModelStep === "function") {
        progress("Running via connected agent…")
        return String(await runModelStep({ step, ...options, signal: active }))
      }
      if (mode === "api") {
        return completeApi({ ...options, api, signal: active, progress })
      }
      return complete({ ...options, signal: active, cache, progress })
    }
    const pause = (message, choices, extra = {}) => {
      event(step, "waiting", message)
      return ask({ step, message, choices, signal: active, ...extra })
    }
    function done(value, display = value) {
      event(step, "done", display)
      return { value, values: key ? { ...state.values, [key]: value } : state.values }
    }
    try {
      if (phase === "finish") return done(state.value)
      if (phase === "run" && (kind === "parallel" || kind === "repeat")) {
        pass.set(step, 0)
        progress(kind === "parallel" ? "Running " + step.lists.length + " paths" : "Starting loop")
        return state
      }
      if (kind === "approve") {
        const answer = await pause(text + "\n\n" + state.value, ["Approve", "Decline"])
        if (answer !== 0) throw new Error("Approval declined. Run stopped.")
        return done(state.value)
      }
      if (kind === "tool") {
        const value = await pause(role + " · " + taskText + "\n\nInput\n" + state.value)
        if (!value?.trim()) throw new Error("A tool result is required.")
        return done(value)
      }
      if (kind === "branch" || phase === "test") {
        const labels = kind === "branch" ? lanes(step) : ["Yes", "No"]
        const message = text + "\n\n" + state.value
        progress("Evaluating condition…")
        const useManual = manual || mode === "dry"
        let choice
        if (useManual) {
          choice = await pause(message, labels)
        } else {
          const raw = await infer({
            system: "Classify the data using the question. Reply only with the index number of the best answer.",
            prompt: message + "\nQuestion: " + text + "\n" + labels.map((l, i) => i + " = " + l).join("\n"),
            grammar: "root ::= [0-" + (labels.length - 1) + "]", limit: 1
          })
          if (/^\d$/.test(raw.trim())) choice = Number(raw)
        }
        if (!Number.isInteger(choice) || !labels[choice]) throw new Error("Could not determine a path.")
        const iteration = (pass.get(step) ?? 0) + 1
        pass.set(step, iteration)
        const label = kind === "branch" ? "Taking " + labels[choice] :
          "Pass " + iteration + " of " + step.limit + " · " + (choice === 0 ? "Stop condition met" :
            iteration >= Number(step.limit) ? "Limit reached" : "Continue")
        event(step, "decision", label)
        return { ...state, choice }
      }
      const data = phase === "join" ? parts.map((v, i) => lanes(step)[i] + "\n" + v).join("\n\n") : state.value
      const system = "You are " + (role || "an assistant") + ". Process supplied data only. You have no outside tools. Never claim external actions, research or tests were performed. Be concise."
      const prompt = "Data:\n" + data + "\n\nTask:\n" + taskText
      if (mode === "dry") {
        const preview = dryRunOutput(step, system, prompt)
        if (stepThrough) {
          const supplied = await pause(preview, undefined, {
            placeholder: "Optional mock output (leave as-is or edit to test downstream steps)…",
            initialValue: `Simulated result from ${step.name}`
          })
          return done(supplied?.trim() ? supplied : `Simulated result from ${step.name}`)
        }
        // A later step can use the same result as data and in multiple chips.
        // Keep the trace complete without recursively embedding prior previews.
        return done(`Simulated result from ${step.name}`, preview)
      }
      progress(mode === "api" ? "Calling API model…" : mode === "mcp" ? "Waiting for connected agent…" : "Waiting for local model…")
      const result = await infer({ system, prompt, stream })
      return done(result)
    } catch (error) {
      if (!active.aborted) event(step, "failed", error.message)
      throw error
    }
  }
  return execute(flow.steps, effectiveInput, action, signal, cleanedInputs)
}
