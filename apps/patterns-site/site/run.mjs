import { lanes, problem, resolve } from "./flow.mjs"
import { complete } from "./local-model.mjs"

// A host supplies human interactions and receives progress. The Smithers
// engine is the only component that schedules or takes paths.
export async function play(flow, input, { execute, signal, emit, ask, manual = false, cache = false }) {
  const issue = problem(flow)
  if (issue) throw new Error(issue)
  if (!input.trim()) throw new Error("Provide trigger input for this run.")
  const event = (step, status, text) => emit({ step, status, text })
  const pass = new Map()
  signal.throwIfAborted()
  event(flow.trigger, "done", input)
  const action = async (step, phase, state, parts, active) => {
    const { kind, role, key } = step
    const text = resolve(step.text, state.values)
    const progress = msg => event(step, "running", msg)
    const stream = msg => event(step, "writing", msg)
    const infer = options => complete({ ...options, signal: active, cache, progress })
    const pause = (message, choices) => {
      event(step, "waiting", message)
      return ask({ step, message, choices, signal: active })
    }
    function done(value) {
      event(step, "done", value)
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
        const value = await pause(role + " · " + text + "\n\nInput\n" + state.value)
        if (!value?.trim()) throw new Error("A tool result is required.")
        return done(value)
      }
      if (kind === "branch" || phase === "test") {
        const labels = kind === "branch" ? lanes(step) : ["Yes", "No"]
        const message = text + "\n\n" + state.value
        progress("Evaluating condition…")
        const choice = manual ? await pause(message, labels) :
          Number(await infer({
            system: "Classify the data using the question. Reply only with the index of the best answer.",
            prompt: message + "\nQuestion: " + text + "\n" + labels.map((l, i) => i + " = " + l).join("\n"),
            grammar: "root ::= [0-" + (labels.length - 1) + "]", limit: 1
          }))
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
      progress("Waiting for local model…")
      const result = await infer({
        system: "You are " + (role || "an assistant") + ". Process supplied data only. You have no outside tools. Never claim external actions, research or tests were performed. Be concise.",
        prompt: "Data:\n" + data + "\n\nTask:\n" + text,
        stream
      })
      return done(result)
    } catch (error) {
      if (!active.aborted) event(step, "failed", error.message)
      throw error
    }
  }
  return execute(flow.steps, input, action, signal)
}
