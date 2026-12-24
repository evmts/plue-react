// The declarative half of each control block: fields, words and SKILL.md
// round-trips. control-plan.mjs gives the same blocks their Smithers nodes.
import { checkLine, makeCheck, parseCheckLine, suiteProblem, validChecks } from "./checks.mjs"
import { parseCondition } from "./conditions.mjs"

const number = (label, value, min, max) => ({ label, value, min, max })
const choice = (label, value, options) => ({ label, value, options })

// A framed block has one body. `close` names the bar where its paths meet.
// A quiet block's text has no effect on a run, so the inspector hides it.
export const controlTypes = {
  map: {
    label: "Map", group: "Logic", color: "teal", field: "Items", text: "{{input}}",
    lanes: ["Each item"], framed: true, close: "Collect in order",
    settings: { limit: number("Maximum items", "6", 1, 12), concurrency: number("At once", "3", 1, 6) }
  },
  race: {
    label: "Race", group: "Logic", color: "teal", field: "Finish", text: "Keep the first successful result.",
    quiet: true, lanes: ["A", "B"], close: "First success", settings: {}
  },
  quorum: {
    label: "Quorum", group: "Logic", color: "teal", field: "How to combine results",
    text: "Combine the accepted results and note disagreements.", lanes: ["A", "B", "C"], join: "Quorum",
    settings: { need: number("Required successes", "2", 1, 6) }
  },
  retry: {
    label: "Retry", group: "Logic", color: "blue", field: "Retry", text: "Retry a failed attempt.",
    quiet: true, lanes: ["Attempt"], framed: true, close: "Retry",
    settings: {
      limit: number("Attempts", "3", 2, 6), delay: number("First wait (seconds)", "1", 0, 60),
      backoff: choice("Backoff", "exponential", { exponential: "Double each wait", fixed: "Same wait" })
    }
  },
  timeout: {
    label: "Timeout", group: "Logic", color: "blue", field: "Timeout", text: "Stop slow work.",
    quiet: true, lanes: ["Do", "On timeout"], close: "In time or fallback",
    settings: { seconds: number("Time limit (seconds)", "60", 1, 3600) }
  },
  catch: {
    label: "Try / catch", group: "Logic", color: "orange", field: "Recovery", text: "Recover from a failure.",
    quiet: true, lanes: ["Try", "Catch"], close: "Shared result", settings: {}
  },
  debate: {
    label: "Debate", group: "Patterns", color: "violet", field: "Referee",
    text: "Decide which argument is stronger. Cite the exchange that settled it.", lanes: ["For", "Against"], join: "Referee",
    settings: { limit: number("Rounds", "2", 1, 5) }
  },
  optimizer: {
    label: "Optimizer", group: "Patterns", color: "indigo", field: "Goal", text: "Improve the result until it reaches the target.",
    quiet: true, lanes: ["Propose", "Score"], close: "Best result",
    settings: { limit: number("Rounds", "3", 1, 8), threshold: number("Target score", "90", 0, 100) }
  },
  memory: {
    label: "Memory", group: "Data", color: "teal", field: "Key", text: "latest-result", lanes: [],
    settings: {
      mode: choice("Action", "read", { read: "Read", write: "Save" }),
      namespace: { label: "Namespace", value: "default" },
      retention: choice("Keep for", "30", { session: "This session", 7: "7 days", 30: "30 days", forever: "Until cleared" })
    }
  },
  suite: {
    label: "Eval suite", group: "Evaluators", color: "rose", field: "Context for judges",
    text: "Check the result against {{input}}.", lanes: [],
    settings: {
      threshold: number("Passing score", "80", 0, 100),
      scoring: choice("Pass when", "all", { all: "Required checks pass", weighted: "Weighted score passes" })
    }
  }
}

export const isControl = kind => Object.hasOwn(controlTypes, kind)
export const isFramed = kind => kind === "repeat" || !!controlTypes[kind]?.framed
export const settingsFor = kind => controlTypes[kind]?.settings ?? {}
export const settingKeys = [...new Set(["limit", "threshold", ...Object.values(controlTypes).flatMap(type => Object.keys(type.settings))])]
export const efforts = ["low", "medium", "high"]
export const takesModel = kind => ["agent", "output", "eval", "suite"].includes(kind)

// A quiet block, a memory key and a typed condition have no prose to extend.
export const acceptsText = step => !controlTypes[step.kind]?.quiet && step.kind !== "memory" &&
  !(["branch", "repeat"].includes(step.kind) && parseCondition(step.text))

export const controlFields = kind => isControl(kind) ? {
  ...Object.fromEntries(Object.entries(settingsFor(kind)).map(([key, field]) => [key, field.value])),
  ...(kind === "suite" ? { checks: [makeCheck("judge")] } : {})
} : {}

// Which steps ask an agent. The engine or the host decides the rest.
const modelFree = ["tool", "approve", "memory", "map", "race", "retry", "timeout", "catch", "optimizer"]
export function usesModel(step) {
  if (modelFree.includes(step.kind)) return false
  if (step.kind === "suite") return step.checks.some(check => check.kind === "judge")
  if (step.kind === "branch" || step.kind === "repeat") return !parseCondition(step.text)
  return true
}

export function invalidControl(step) {
  const line = (value, max) => value === undefined || (typeof value === "string" && value.length <= max && !/[\r\n]/.test(value))
  if (!line(step.model, 120) || !line(step.effort, 20) || (step.effort && !efforts.includes(step.effort))) return true
  if (step.kind === "suite" ? !validChecks(step.checks) : step.checks !== undefined) return true
  return Object.entries(settingsFor(step.kind)).some(([key, field]) => field.options && !Object.hasOwn(field.options, step[key]))
}

const slug = /^[a-z0-9][a-z0-9-]{0,63}$/
export function controlProblem(step) {
  for (const [key, field] of Object.entries(settingsFor(step.kind))) {
    if (field.min === undefined) continue
    if (!/^\d{1,4}$/.test(step[key]) || Number(step[key]) < field.min || Number(step[key]) > field.max) {
      return { message: `Set ${field.label.toLowerCase()} from ${field.min} to ${field.max} for ${step.name}.`, field: key }
    }
  }
  if (step.kind === "quorum" && Number(step.need) > step.lists.length) {
    return { message: `${step.name} has only ${step.lists.length} paths. Lower the required successes.`, field: "need" }
  }
  if (step.kind === "memory") {
    if (!slug.test(step.text)) return { message: "Use a memory key such as latest-result.", field: "text" }
    if (!slug.test(step.namespace)) return { message: "Use a namespace such as default.", field: "namespace" }
  }
  if (step.kind === "optimizer" && step.lists[1].length && !["eval", "suite"].includes(step.lists[1].at(-1).kind)) {
    return { message: `End the Score path in ${step.name} with an Eval or Eval suite.` }
  }
  const message = step.kind === "suite" && suiteProblem(step)
  if (message) return { message }
}

const plural = (count, word) => count + " " + word + (Number(count) === 1 ? "" : "s")
export function controlCaption(step) {
  switch (step.kind) {
    case "map": return `Up to ${plural(step.limit, "item")} · ${step.concurrency} at once`
    case "race": return `${step.lists.length} paths · First success`
    case "quorum": return `${step.need} of ${step.lists.length} must succeed`
    case "retry": return `${plural(step.limit, "attempt")} · ${step.delay} s ${step.backoff === "fixed" ? "wait" : "backoff"}`
    case "timeout": return `${step.seconds} s limit`
    case "catch": return "Recover from a failure"
    case "debate": return `${plural(step.limit, "round")} · ${step.lists.length} speakers`
    case "optimizer": return `Target ${step.threshold} · ${plural(step.limit, "round")}`
    case "memory": return `${step.mode === "read" ? "Read" : "Save"} · ${step.namespace}/${step.text}`
    case "suite": return `${plural(step.checks.length, "check")} · Pass ≥ ${step.threshold}`
  }
}

// The short fact on the bar where a control's paths meet.
export function closing(step) {
  switch (step.kind) {
    case "map": return `${step.concurrency} at once`
    case "quorum": return `${step.need} of ${step.lists.length}`
    case "retry": return plural(step.limit, "attempt")
    case "timeout": return `${step.seconds} s`
    case "debate": return plural(step.limit, "round")
    case "optimizer": return `Target ${step.threshold}`
    default: return `${step.lists.length} paths`
  }
}

// Each entry writes one instruction and reads exactly that instruction back.
const rules = {
  map: {
    write: s => `Run these steps once for each item, up to ${s.concurrency} at a time and ${s.limit} items in total. Keep the results in item order. Items — ${s.text}`,
    pattern: /^Run these steps once for each item, up to (\d+) at a time and (\d+) items in total\. Keep the results in item order\. Items — ([\s\S]+)$/,
    read: m => ({ concurrency: m[1], limit: m[2], text: m[3] })
  },
  race: {
    write: () => "Race these paths. Keep the first successful result and stop the others.",
    pattern: /^Race these paths\. Keep the first successful result and stop the others\.$/,
    read: () => ({})
  },
  quorum: {
    write: s => `Run all paths at once. Continue when ${s.need} succeed and stop the others.`,
    pattern: /^Run all paths at once\. Continue when (\d+) succeed and stop the others\.$/,
    read: m => ({ need: m[1] })
  },
  retry: {
    write: s => `Try these steps up to ${s.limit} times. Wait ${s.delay} seconds before the first retry and ${s.backoff === "fixed" ? "every later retry" : "double each later wait"}. Never retry a declined approval.`,
    pattern: /^Try these steps up to (\d+) times\. Wait (\d+) seconds before the first retry and (every later retry|double each later wait)\. Never retry a declined approval\.$/,
    read: m => ({ limit: m[1], delay: m[2], backoff: m[3].startsWith("every") ? "fixed" : "exponential" })
  },
  timeout: {
    write: s => `Run the first path for at most ${s.seconds} seconds. When time runs out, stop it and run the second path.`,
    pattern: /^Run the first path for at most (\d+) seconds\. When time runs out, stop it and run the second path\.$/,
    read: m => ({ seconds: m[1] })
  },
  catch: {
    write: () => "Run the first path. If it fails, run the second path with the error. Never recover from a declined approval.",
    pattern: /^Run the first path\. If it fails, run the second path with the error\. Never recover from a declined approval\.$/,
    read: () => ({})
  },
  debate: {
    write: s => `Alternate between the speakers for ${s.limit} rounds. Give each speaker the transcript so far.`,
    pattern: /^Alternate between the speakers for (\d+) rounds\. Give each speaker the transcript so far\.$/,
    read: m => ({ limit: m[1] })
  },
  optimizer: {
    write: s => `Propose a candidate, then score it, for up to ${s.limit} rounds. Pass the score and feedback to the next proposal. Stop at a score of ${s.threshold} and keep the best candidate.`,
    pattern: /^Propose a candidate, then score it, for up to (\d+) rounds\. Pass the score and feedback to the next proposal\. Stop at a score of (\d+) and keep the best candidate\.$/,
    read: m => ({ limit: m[1], threshold: m[2] })
  },
  memory: {
    write: s => (s.mode === "read" ? "Read `" + s.text + "` from the `" : "Save the previous result as `" + s.text + "` in the `") +
      s.namespace + "` memory namespace. Retention: " + s.retention + ".",
    pattern: /^(Read|Save the previous result as) `([^`]+)` (?:from|in) the `([^`]+)` memory namespace\. Retention: (session|7|30|forever)\.$/,
    read: m => ({ mode: m[1] === "Read" ? "read" : "write", text: m[2], namespace: m[3], retention: m[4] })
  },
  suite: {
    write: s => `Run every check on the previous result. Return PASS when ${s.scoring === "all" ? "every required check passes and " : ""}the weighted score is at least ${s.threshold}, otherwise FAIL, with the score and evidence. A check that cannot run never passes. Context — ${s.text}\n${s.checks.map(checkLine).join("\n")}`,
    pattern: /^Run every check on the previous result\. Return PASS when (every required check passes and )?the weighted score is at least (\d+), otherwise FAIL, with the score and evidence\. A check that cannot run never passes\. Context — ([\s\S]+?)\n((?:- `[a-z]+` .*(?:\n|$))+)$/,
    read(m) {
      const checks = m[4].trim().split("\n").map(parseCheckLine)
      return checks.every(Boolean) ? { scoring: m[1] ? "all" : "weighted", threshold: m[2], text: m[3], checks } : undefined
    }
  }
}

export const controlInstruction = step => rules[step.kind].write(step)
export function parseControl(body) {
  for (const [kind, { pattern, read }] of Object.entries(rules)) {
    const match = pattern.exec(body)
    const fields = match && read(match)
    if (fields) return { kind, fields }
  }
}

export function modelHint(step) {
  const model = step.model?.trim()
  if (!takesModel(step.kind) || (!model && !step.effort)) return ""
  return " Run it" + (model ? " with the model `" + model + "`" : "") + (step.effort ? " at " + step.effort + " effort" : "") + "."
}

export function readModelHint(body) {
  const match = / Run it(?: with the model `([^`\n]{1,120})`)?(?: at (low|medium|high) effort)?\.$/.exec(body)
  if (!match || (!match[1] && !match[2])) return { body, fields: {} }
  return { body: body.slice(0, match.index), fields: { ...(match[1] ? { model: match[1] } : {}), ...(match[2] ? { effort: match[2] } : {}) } }
}
