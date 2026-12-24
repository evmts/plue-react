// Smithers TypeScript for the control blocks, with the same topology as
// control-plan.mjs. A path that runs more than once is one hoisted child flow,
// so a limit changes how often it is called and never how often it is written.
import { parseCondition } from "./conditions.mjs"
import { isControl } from "./controls.mjs"

const hoisted = { map: ["Item"], retry: ["Attempt"], optimizer: ["Proposal", "Score"] }
const hoists = step => step.kind === "debate" ? step.lists.map((_, i) => "Turn " + (i + 1)) : hoisted[step.kind]

// A decision on a typed score needs no action: the plan reads the verdict.
export const typedCondition = step => ["branch", "repeat"].includes(step.kind) ? parseCondition(step.text) : undefined
export const hasAction = step => !["map", "race", "retry", "timeout", "catch", "optimizer"].includes(step.kind) && !typedCondition(step)
const sleeps = step => step.kind === "retry" && Number(step.delay) > 0
// A durable sleep parks a run, so it cannot interrupt work in progress. A time
// limit races one timer action instead. No step tag can contain "@".
const limits = step => step.kind === "timeout"
const limitTag = slug => JSON.stringify(slug + "/@time-limit")

function* inside(list) {
  for (const step of list) {
    yield step
    for (const sub of step.lists) yield* inside(sub)
  }
}

// Recovery only sees typed errors, so actions on a protected path declare one.
export function protectedSteps(steps) {
  const found = new Set()
  for (const step of inside(steps)) {
    const lists = ["race", "quorum", "retry"].includes(step.kind) ? step.lists : step.kind === "catch" ? [step.lists[0]] : []
    for (const list of lists) for (const child of inside(list)) found.add(child)
  }
  return found
}
export const canFail = (list, guarded) => [...inside(list)].some(step => step.kind === "approve" || guarded.has(step) ||
  (isControl(step.kind) && !["memory", "suite"].includes(step.kind)))

// Steps planned by the flow that owns `list`. Repeats and hoisted paths plan
// their own.
export function* direct(list) {
  for (const step of list) {
    if (step.kind === "repeat") continue
    yield step
    if (!hoists(step)) for (const sub of step.lists) yield* direct(sub)
  }
}
export const requirements = (list, tag, slug) => [...new Set([...direct(list)].flatMap(step => [
  ...(hasAction(step) ? [`Action.Requirement<${JSON.stringify(tag(step))}>`] : []),
  ...(limits(step) ? [`Action.Requirement<${limitTag(slug)}>`] : []),
  ...(sleeps(step) ? ["Action.Requirement<typeof Sleep.action._tag>"] : [])
]))]

export function controlImports(imports, steps) {
  const all = [...inside(steps)]
  const base = all.some(sleeps) ? imports.map(line => line.replace("{ Action, Flow }", "{ Action, Flow, Sleep }")) : imports
  return all.some(limits) ? [...base, `import * as Effect from "effect/Effect"`] : base
}
// Names the generated scaffold adds only when these blocks are present.
export function reservedNames(steps) {
  const all = [...inside(steps)]
  return [
    ...(all.some(step => isControl(step.kind) || typedCondition(step)) ? ["Number", "Array"] : []),
    ...(all.some(sleeps) ? ["Sleep"] : []),
    ...(all.some(limits) ? ["Effect", "TimeLimit", "TimeLimitLive"] : [])
  ]
}
export const needsRounds = steps => [...inside(steps)].some(step => step.kind === "repeat" || hoists(step))

export function controlHelpers(steps, slug) {
  const all = [...inside(steps)], lines = []
  if (all.some(limits)) lines.push(
    `/** Races work against its time limit. Provide TimeLimitLive with the other actions. A restart begins the limit again. */`,
    `export const TimeLimit = Action.make(${limitTag(slug)}, { payload: { millis: Schema.Number }, success: Schema.Void })`,
    `export const TimeLimitLive = TimeLimit.toLayer(({ millis }) => Effect.sleep(millis))`,
    ``)
  if (all.some(step => typedCondition(step) || step.kind === "optimizer")) lines.push(
    `const readVerdict = (value: string | undefined) => {`,
    `  const match = /^(PASS|FAIL) · (\\d+)\\/100/.exec(value ?? "")`,
    `  if (!match) throw new Error("The connected evaluation has no verdict.")`,
    `  return { passed: match[1] === "PASS", score: Number(match[2]) }`,
    `}`, ``)
  if (all.some(step => step.kind === "map")) lines.push(
    `// A JSON array, or one item per line.`,
    `const readItems = (text: string): ReadonlyArray<string> => {`,
    `  let items: ReadonlyArray<string> | undefined`,
    `  try {`,
    `    const parsed: unknown = JSON.parse(text)`,
    `    if (Array.isArray(parsed)) items = parsed.map(item => typeof item === "string" ? item : JSON.stringify(item))`,
    `  } catch { /* Use lines. */ }`,
    `  items ??= text.split(/\\r?\\n/).map(item => item.replace(/^\\s*(?:[-*]|\\d+[.)])\\s+/, ""))`,
    `  return items.map(item => item.trim()).filter(Boolean)`,
    `}`, ``)
  return lines
}

export const conditionExpr = (condition, values) => {
  const read = `readVerdict(${values}[${JSON.stringify(condition.key)}])`
  return condition.pin === "verdict" ? `${condition.value === "pass" ? "" : "!"}${read}.passed`
    : `${read}.score ${condition.op === "below" ? "<" : ">="} ${condition.value}`
}

const comment = text => text.replaceAll("*/", "* /")

// The declarations of the actions a host supplies for these blocks.
export function controlAction(step) {
  if (step.kind === "memory") {
    return {
      doc: `Memory: ${step.mode === "read" ? "Read" : "Save"} ${step.namespace}/${step.text}.`,
      payload: "{ state: FlowState, namespace: Schema.String, key: Schema.String, retention: Schema.String }",
      success: "Schema.String",
      call: `{ state, namespace: ${JSON.stringify(step.namespace)}, key: ${JSON.stringify(step.text)}, retention: ${JSON.stringify(step.retention)} }`
    }
  }
  if (step.kind === "suite") {
    return {
      doc: comment(`Eval suite: ${step.checks.map(check => check.name).join(", ")}. ${step.scoring === "all" ? "Every required check must pass" : "The weighted score must pass"} at ${step.threshold}. A check that cannot run never passes.`),
      payload: `{\n    state: FlowState, instruction: Schema.String, threshold: Schema.Number, scoring: Schema.Literals(["all", "weighted"]),\n` +
        `    checks: Schema.Array(Schema.Struct({ kind: Schema.String, name: Schema.String, value: Schema.String,\n` +
        `      weight: Schema.Number, required: Schema.Boolean, drop: Schema.optionalKey(Schema.Number) }))\n  }`,
      success: "Schema.Struct({ passed: Schema.Boolean, score: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))), evidence: Schema.NonEmptyString })",
      extra: `, threshold: ${Number(step.threshold)}, scoring: ${JSON.stringify(step.scoring)}, checks: ${JSON.stringify(step.checks.map(check =>
        ({ ...check, weight: Number(check.weight), ...(check.drop === undefined ? {} : { drop: Number(check.drop) }) })))}`
    }
  }
}

export function controlEmitter({ meta, uniqueFlow, cap, bind, map, literal, labels, emitSequence, saveStateExpr, saveOutput, actionWithText, hoist }) {
  const declined = `"Approval declined."`
  const node = expr => `Node.succeed(${expr})`

  // Each hoisted path is a child flow. Its round number keeps attempts apart.
  function child(step, i, name) {
    const { id, tag } = uniqueFlow(step.name + " " + name, step.name + "-" + name)
    hoist([
      `/** ${comment(step.name)} · ${name}. Interpret it with the actions it calls, next to the flow that enters it. */`,
      `export const ${id} = Flow.make(${JSON.stringify(tag)}, {`,
      `  payload: FlowRound,`,
      `  success: FlowState,`,
      `  error: Schema.String,`,
      `  body: Node.capture({ version: "studio/2", path: ${JSON.stringify(tag)} }, round => `,
      `    ${emitSequence(step.lists[i], "Node.succeed(round.state)", "    ")})`,
      `})`,
      ``
    ])
    return (state, pass) => `${id}.child({ state: ${state}, pass: ${pass} })`
  }
  const sleep = seconds => `Node.catch(Sleep.action.call({ millis: ${seconds * 1000} }), { onFailure: () => Node.fail("The timer could not start.") })`
  const after = (wait, next) => `${wait}.pipe(Node.andThen(${next}))`
  // A person's refusal ends the run. Nothing may retry or recover from it.
  const unlessDeclined = (id, n, otherwise) => `Node.branch(${node("error")}, {\n` +
    `        if: ${cap(id + "Declined" + n, "reason", `reason === ${declined}`)},\n` +
    `        then: reason => Node.fail(reason),\n        else: reason => ${otherwise}\n      })`

  const emit = {
    memory(step, id) {
      return bind(`${id}.call(${controlAction(step).call})`, id + "Done", "result", saveStateExpr(step))
    },
    suite(step, id) {
      return bind(actionWithText(step, "instruction", step.text.trim(), controlAction(step).extra), id + "Done", "result", saveStateExpr(step))
    },
    race(step, id) {
      return `Node.any({\n${step.lists.map((sub, i) =>
        `      ${JSON.stringify("path" + (i + 1))}: ${emitSequence(sub, node("state"), "      ")}`).join(",\n")}\n    })`
    },
    quorum(step, id) {
      const names = labels(step)
      const keys = names.map((name, i) => names.indexOf(name) === i ? name : `${name} (${i + 1})`)
      const paths = step.lists.map((sub, i) => `      ${JSON.stringify("path" + i)}: ${emitSequence(sub, node("state"), "      ")}`)
      const results = map(`Node.quorum(${Number(step.need)}, {\n${paths.join(",\n")}\n    })`, id + "Results", "settled",
        `Object.fromEntries(Object.entries(settled).map(([key, out]) => [${JSON.stringify(keys)}[Number(key.slice(4))]!, out!.value]))`)
      return bind(results, id + "Join", "results", bind(`${id}.call({ state, results })`, id + "Done", "result", saveStateExpr(step)))
    },
    timeout(step, id) {
      const work = map(emitSequence(step.lists[0], node("state"), "      "), id + "InTime", "out", "({ late: false, state: out })")
      const clock = after(`TimeLimit.call({ millis: ${Number(step.seconds) * 1000} })`, node("{ late: true, state }"))
      return `Node.branch(Node.race({\n      work: ${work},\n      clock: ${clock}\n    }), {\n` +
        `      if: ${cap(id + "Expired", "first", "first.late")},\n` +
        `      then: first => ${emitSequence(step.lists[1], node("first.state"), "        ")},\n` +
        `      else: first => ${node("first.state")}\n    })`
    },
    catch(step, id) {
      const input = map(node("{ state, reason }"), id + "Error", "failed",
        `({ value: "Error: " + failed.reason + "\\n\\nInput:\\n" + failed.state.value, values: failed.state.values })`)
      return `Node.catch(${emitSequence(step.lists[0], node("state"), "      ")}, {\n      onFailure: error => ` +
        unlessDeclined(id, "", emitSequence(step.lists[1], input, "        ")) + `\n    })`
    },
    retry(step, id) {
      const attempt = child(step, 0, "Attempt"), limit = Number(step.limit)
      const from = n => {
        if (n === limit) return attempt("state", n)
        const seconds = Number(step.delay) * (step.backoff === "fixed" ? 1 : 2 ** (n - 1))
        const next = seconds ? after(sleep(seconds), from(n + 1)) : from(n + 1)
        return `Node.catch(${attempt("state", n)}, {\n      onFailure: error => ${unlessDeclined(id, n, next)}\n    })`
      }
      return from(1)
    },
    map(step, id) {
      const item = child(step, 0, "Item"), limit = Number(step.limit), width = Math.min(limit, Number(step.concurrency))
      const value = literal(step, step.text.trim())
      const source = step.text.includes("{{") ? `${value}.replace(/{{([a-zA-Z0-9_-]+)}}/g, (_, key: string) => current.values[key]!)` : value
      const list = map(node("state"), id + "Items", "current: typeof FlowState.Type", `({ items: readItems(${source}), values: current.values })`)
      const worker = first => {
        let held = map(node("list"), id + "Open" + first, "list", "({ list, results: {} as Record<string, string> })")
        for (let i = first; i < limit; i += width) {
          const state = map(node("held"), id + "Item" + i, "held", `({ value: held.list.items[${i}]!, values: held.list.values })`)
          const kept = map(node("{ held, out }"), id + "Keep" + i, "at", `({ list: at.held.list, results: { ...at.held.results, "${i}": at.out.value } })`)
          held = `Node.branch(${held}, {\n        if: ${cap(id + "Has" + i, "held", `held.list.items.length > ${i}`)},\n` +
            `        then: held => ${bind(state, id + "Run" + i, "item", bind(item("item", i + 1), id + "Out" + i, "out", kept))},\n` +
            `        else: held => ${node("held")}\n      })`
        }
        return held
      }
      const workers = Array.from({ length: width }, (_, i) => `      worker${i}: ${worker(i)}`)
      const collected = map(`Node.all({\n${workers.join(",\n")}\n    })`, id + "Collect", "workers",
        `{ const results: Record<string, string> = Object.assign({}, ...Object.values(workers).map(worker => worker.results)); const { items, values } = workers.worker0.list; return { value: JSON.stringify(items.map((_, i) => results[i]), null, 2), values } }`)
      return bind(list, id + "List", "list", `Node.branch(${node("list")}, {\n` +
        `      if: ${cap(id + "Fits", "list", `list.items.length > 0 && list.items.length <= ${limit}`)},\n` +
        `      then: list => ${collected},\n      else: () => Node.fail("Supply 1 to ${limit} items.")\n    })`)
    },
    debate(step, id) {
      const speakers = step.lists.map((_, i) => child(step, i, "Turn " + (i + 1)))
      let turn = node("state")
      for (let round = 1; round <= Number(step.limit); round++) {
        for (const [i, speak] of speakers.entries()) {
          const said = map(node("{ state, said }"), `${id}Said${round}x${i}`, "at",
            `({ value: at.state.value + ${JSON.stringify(`\n\n${labels(step)[i]} · Round ${round}\n`)} + at.said.value, values: at.state.values })`)
          turn = bind(turn, `${id}Turn${round}x${i}`, "state", bind(speak("state", round), `${id}Spoke${round}x${i}`, "said", said))
        }
      }
      return bind(turn, id + "Referee", "state", bind(`${id}.call({ state })`, id + "Done", "result", saveStateExpr(step)))
    },
    optimizer(step, id) {
      const propose = child(step, 0, "Proposal"), score = child(step, 1, "Score"), limit = Number(step.limit)
      const round = n => {
        const kept = map(node("{ at, candidate, judged }"), id + "Kept" + n, "turn",
          `{ const { score } = readVerdict(turn.judged.value); return { best: score > turn.at.best.score ? { value: turn.candidate.value, score } : turn.at.best, stop: score >= ${Number(step.threshold)}, state: { value: "Previous candidate:\\n" + turn.candidate.value + "\\n\\nFeedback:\\n" + turn.judged.value, values: turn.at.state.values } } }`)
        const scored = bind(propose("at.state", n), id + "Candidate" + n, "candidate", bind(score("candidate", n), id + "Judged" + n, "judged", kept))
        return n === limit ? scored : `Node.branch(${scored}, {\n      if: ${cap(id + "Reached" + n, "at", "at.stop")},\n` +
          `      then: at => ${node("at")},\n      else: at => ${round(n + 1)}\n    })`
      }
      const open = map(node("state"), id + "Open", "state", `({ state, best: { value: "", score: -1 }, stop: false })`)
      return map(bind(open, id + "Rounds", "at", round(1)), id + "Best", "at", "({ value: at.best.value, values: at.state.values })")
    }
  }
  const saves = ["memory", "suite", "quorum", "debate"]
  return (step, input) => {
    const { id } = meta(step)
    const body = emit[step.kind](step, id)
    return bind(input, id, "state", `\n    ${saves.includes(step.kind) ? body : saveOutput(body, step)}`)
  }
}
