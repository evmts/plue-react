/** Five questions a trace, answered from the trace itself. Fifteen across the three traces. */
import { FORMS, TRACE_NAMES, makeTrace } from "./traces.mjs"

/** The state each agent is in when the trace ends. */
export function finalStates(events) {
  const states = new Map()
  for (const event of events) if (event.kind !== "progress") states.set(event.agent, event.kind)
  return states
}

const rotate = (list, by) => list.map((_, index) => list[(index + by) % list.length])

/** `answer`, up to three others, in an order fixed by `by` so the answer isn't always first. */
const choose = (answer, others, by) => {
  const options = [answer, ...[...new Set(others)].filter((other) => other !== answer).slice(0, 3)]
  return { options: rotate(options, by % options.length), answer }
}

export function quizFor(name, form) {
  const events = makeTrace(name, form)
  const agents = [...new Set(events.map(({ agent }) => agent))]
  const of = (kind) => events.filter((event) => event.kind === kind)
  const failed = of("failed")
  const asked = of("needs_you")
  const states = finalStates(events)
  const done = agents.filter((agent) => states.get(agent) === "done")
  const waiting = agents.filter((agent) => states.get(agent) === "needs_you")
  if (waiting.length !== 1 || done.length === 0) throw new Error(`${name}/${form} can't be asked about`)
  const pool = (kind) => FORMS.flatMap((each) => TRACE_NAMES.flatMap((trace) =>
    makeTrace(trace, each).filter((event) => event.kind === kind).map(({ text }) => text)))
  const none = "None of these"
  const count = (n) => choose(String(n), [n + 1, n + 2, n > 0 ? n - 1 : n + 3].map(String), n)
  return [
    { id: "first-failure", ask: "Which task failed first?", ...choose(failed[0].agent, [...agents, none], 1) },
    { id: "why", ask: `Why did ${failed.at(-1).agent} last fail?`, ...choose(failed.at(-1).text, pool("failed"), 2) },
    { id: "requests", ask: "How many times were you asked to approve something?", ...count(asked.length) },
    { id: "finished", ask: "Which of these tasks finished?", ...choose(done[0], [...agents.filter((a) => !done.includes(a)), none], 3) },
    { id: "waiting", ask: "At the end, which task was still waiting for you?", ...choose(waiting[0], [...agents, none], 2) },
  ].map((question) => ({ ...question, id: `${name}-${form}-${question.id}` }))
}
