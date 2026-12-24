import { block, days, problem, readDraft, walk } from "./flow.mjs"
import { patternFlow } from "./patterns.mjs"
import { complete } from "./local-model.mjs"

const clean = text => text.trim().replace(/^[,.:;\s]+|[,.;\s]+$/g, "")
const title = text => {
  const line = clean(text).replace(/\s+/g, " ")
  return line.charAt(0).toUpperCase() + line.slice(1, 46).replace(/\s+\S*$/, word => line.length > 46 ? "" : word)
}
const task = text => block("agent", title(text), { text })
const output = text => block("output", title(text), { text })

function extractTrigger(description) {
  const schedule = /^(?:on\s+|every\s+|each\s+)?(weekday|sunday|monday|tuesday|wednesday|thursday|friday|saturday|daily|weekly|day|week|morning)s?\b(?:\s+morning)?(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?(?:\s+utc\b)?)?/i
  description = description.replace(/\bat noon\b/i, "at 12:00").replace(/\bat midnight\b/i, "at 00:00")
  const match = description.match(schedule)
  if (match) {
    const [, day, hour, minute, clock] = match
    const hour24 = clock ? Number(hour) % 12 + (clock.toLowerCase() === "pm" ? 12 : 0) : Number(hour ?? 9)
    if (hour24 > 23 || Number(minute) > 59 || (clock && (Number(hour) < 1 || Number(hour) > 12))) {
      throw new Error("Choose a valid time such as 09:30 UTC.")
    }
    const key = Object.keys(days).find(k => days[k].toLowerCase() === day.toLowerCase()) ??
      (/^weekday/i.test(day) ? "1-5" : /^week/i.test(day) ? "1" : "*")
    const tail = description.slice(match[0].length).trimStart()
    if (/^(?:at\s+|[:+\d]|-\d|(?:[pmce][ds]?t|[a-z]{2,4}(?:st|dt)|cet|ist|jst|bst|pacific|eastern|mountain|central|gmt|local time)\b|[a-z]+\/[a-z_]+)/i.test(tail)) {
      throw new Error("Use a schedule in UTC, such as Every Friday at 15:00 UTC, run tests.")
    }
    const text = clean(tail).replace(/^then\s+/i, "")
    return { text, trigger: block("schedule", title(match[0]), {
      days: key, time: String(hour24).padStart(2, "0") + ":" + (minute ?? "00"), text: text || description
    }) }
  }
  const github = description.match(/^(?:on|when|for)\s+(?:(?:each|every|a|an|new|the)\s+)*(pull request|pr|push)(?:s|es)?\b(?:\s+(?:is\s+)?(opened|updated|closed|reopened))?(?:\s+(?:to|on|targeting|into)\s+(?:branch\s+)?([\w./*-]+))?/i)
  if (github) {
    const [, event, activity, branch] = github
    const push = event.toLowerCase() === "push"
    const trigger = block(push ? "push" : "pull", push ? "On push" : "On pull request", { text: branch?.replace(/\.$/, "") || "main" })
    if (!push && activity) trigger.event = activity.toLowerCase() === "updated" ? "synchronize" : activity.toLowerCase()
    const tail = description.slice(github[0].length).trimStart()
    if (/^(?:is|gets|was|merged|closed|updated|opened|reopened|approved|synchronized|created)\b/i.test(tail) || (push && activity)) {
      throw new Error("Choose a push or a pull request being opened, updated, reopened or closed.")
    }
    return { text: clean(tail).replace(/^then\s+/i, ""), trigger }
  }
  if (/^(?:when|whenever|every|each|on)\s/i.test(description) || /\b(?:each|every) (?:pr|pull request)\b/i.test(description)) {
    throw new Error("Unsupported trigger. Use a GitHub push, pull request or UTC schedule, or remove the event to start manually.")
  }
  return { text: description, trigger: block("manual", "Start") }
}

function simple(text) {
  if (/^(?:eval|evaluate|score)\b/i.test(text)) return block("eval", title(text), { text })
  if (/\b(approval|approve|sign[ -]?off|human review)\b/i.test(text)) return block("approve", "Human approval", { text })
  if (/^(?:send|post|publish|notify|deploy|run |fetch|collect|search|look up|open |create (?:a )?(?:ticket|issue|pull request)|use )/i.test(text)) {
    const tool = text.match(/\b(?:GitHub|Slack|Linear|Notion|Jira|Email|Git|Calendar)\b/i)
    return block("tool", title(text), { text, role: tool?.[0] || "Authorized tool" })
  }
  if (/^(?:return|output|present|report|deliver|show)\b/i.test(text)) return output(text)
  return task(text)
}

function parse(text) {
  const condition = text.match(/^if\s+(.+?)(?:,|\s+then\b)\s*(.+?)(?:,?\s+(?:otherwise|else)\b[ ,]*(.+))?$/i)
  if (condition) {
    const [, question, yes, no] = condition
    return [block("branch", title(question), { text: question, lists: [
      [simple(clean(yes))], [no ? simple(no) : output("Report that the condition was not met.")]
    ] })]
  }
  const wait = text.match(/^(.+?)(?:,\s*(?:and\s+)?|\s+and\s+)wait for (?:my|our|human) (?:ok|approval|sign[ -]?off) before (.+)$/i)
  if (wait) return [...parse(wait[1]), ...parse("Ask for approval before " + wait[2])]
  const parallel = /\bin parallel\b|\bconcurrently\b|\bat the same time\b/i
  if (parallel.test(text)) {
    const items = clean(text.replace(parallel, "")).split(/\s*,\s*(?:and\s+)?|\s+and\s+|\s*\+\s*/i).filter(Boolean)
    if (items.length > 6) throw new Error("Use up to six parallel paths at a time.")
    if (items.length >= 2) return [block("parallel", "Work in parallel", {
      labels: items.map((_, i) => "Path " + (i + 1)),
      lists: items.map(item => {
        const verb = items[0].match(/^(fetch|collect|search)\b/i)
        return [simple(verb && !/^(?:fetch|collect|search)\b/i.test(item) && /\bfrom\b/i.test(item)
          ? verb[0] + " " + item : item)]
      })
    })]
  }
  const repeat = text.match(/^(?:repeat\s+)?(.+?)\s+until\s+(.+?)(?:,?\s+up to\s+(\d+)\s+times)?$/i)
  if (repeat) {
    const [, body, until, limit] = repeat
    return [block("repeat", "Repeat until ready", { text: until, limit: limit ?? "3", lists: [[simple(body)]] })]
  }
  const approval = text.match(/^(.+?\b(?:approval|sign[ -]?off))\s+before\s+(.+)$/i)
  if (approval) return [simple(approval[1]), simple(approval[2].replace(/^sending\b/i, "Send").replace(/^posting\b/i, "Post"))]
  return [simple(text)]
}

function validate(flow) {
  const draft = readDraft(JSON.stringify(flow))
  const error = problem(draft)
  if (error) throw new Error(error)
  return draft
}

export function describe(request, cards = []) {
  const description = clean(request).replace(/^(?:please\s+)?(?:build|make|create|generate) (?:me )?(?:an? )?(?:agent )?(?:work)?flow (?:that |to )?/i, "")
  if (!description || description.length > 2000) throw new Error("Describe a workflow in 1 to 2,000 characters.")
  const exact = cards.find(card => card.name.toLowerCase() === description.toLowerCase())
  if (exact) return validate(patternFlow(exact))
  const { text, trigger } = extractTrigger(description)
  const pattern = text.replace(/^(?:use |start with )?(?:the )?/i, "").replace(/ pattern$/i, "")
  const card = cards.find(c => c.name.toLowerCase() === pattern.toLowerCase())
  if (card) {
    const flow = patternFlow(card)
    if (trigger.kind !== "manual") flow.trigger = trigger
    return validate(flow)
  }
  if (!text) throw new Error("Add at least one task after the trigger.")
  const clauses = text.split(/(?:[;\n]+|\.\s+|,?\s+(?:and\s+)?then\s+|\s*(?:→|->)\s*)/i)
    .map(clean).filter(Boolean)
  const steps = []
  for (let i = 0; i < clauses.length; i++) {
    let clause = clauses[i]
    if (/^if\s/i.test(clause) && !clause.includes(",") && clauses[i + 1]) clause += " then " + clauses[++i]
    steps.push(...parse(clause))
  }
  if (!steps.length || steps.length > 32) throw new Error("Describe 1 to 32 steps.")
  const last = steps.at(-1)
  if (last.kind === "agent" && steps.length > 1 && /^(?:write|summarize|draft|format|produce|prepare)\b/i.test(last.text)) {
    steps[steps.length - 1] = output(last.text)
  } else if (!["output", "branch"].includes(last.kind)) {
    steps.push(output("Return the result and any unresolved questions."))
  }
  return validate({ name: steps[0].name, trigger, steps })
}

// Bound the model to plain instructions. Only the local, validated block
// constructors can turn these lines into a draft. No code or tools are run.
export function proposal(seed, text) {
  const steps = []
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/^(?:[-*#]+|\d+[.)])\s*/, "").replaceAll("**", "")
    const match = line.match(/^(Agent|Approval|Tool|Output)\s*:\s*(.+)$/i)
    if (!match) {
      if (/^(?:[-*]|\d+[.)])\s+/.test(raw.trim()) && line && line.length <= 500) steps.push(simple(line))
      if (steps.length >= 8) break
      continue
    }
    const body = match[2].trim()
    if (!body || body.length > 500) continue
    switch (match[1].toLowerCase()) {
      case "approval": steps.push(block("approve", "Human approval", { text: body })); break
      case "tool": steps.push(block("tool", title(body), { text: body, role: "Authorized tool" })); break
      case "output": steps.push(output(body)); break
      default: steps.push(task(body))
    }
    if (steps.length === 8) break
  }
  if (!steps.length) throw new Error("No usable plan returned. Uncheck local AI for a quick draft or shorten your request.")
  if (steps.at(-1).kind !== "output") steps.push(output("Return the final result with supporting evidence."))
  if ([...walk(seed.steps)].some(s => s.kind === "approve") && !steps.some(s => s.kind === "approve")) {
    throw new Error("The proposed plan omitted a requested approval. Use the quick draft or add an explicit Approval step.")
  }
  return validate({ name: steps[0].name, trigger: seed.trigger, steps })
}

export async function generate(request, { execute, signal, cache, progress }) {
  const seed = describe(request)
  const instruction = block("agent", "Plan workflow")
  const text = await execute([instruction], request, async (_, __, state, ___, active) => ({
    value: await complete({
      signal: active, cache, progress, limit: 200,
      system: "Plan a workflow as 2 to 5 short imperative steps. One step per line. Use Agent for analysis, Tool for external work, Approval for human decisions and Output for the final response. No commentary.",
      prompt: "Example request: Review an article and get approval.\nAgent: Check the article for factual errors.\nApproval: Ask the author to approve the revision.\nOutput: Return the approved article.\n\nRequest: " + state.value,
      stream: value => progress(value)
    })
  }), signal)
  return proposal(seed, text)
}
