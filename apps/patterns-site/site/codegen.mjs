import { canFail, conditionExpr, controlAction, controlEmitter, controlHelpers, controlImports, hasAction, needsRounds, protectedSteps, requirements, reservedNames, typedCondition } from "./codegen-controls.mjs"
import { isControl } from "./controls.mjs"
import { planImports } from "./dependencies.mjs"
import { liveDefinition } from "./live.mjs"
import { sources as liveSources } from "./live-sources.mjs"
// Compiles a validated Patterns flow into idiomatic Smithers TypeScript,
// an "Add to project" prompt, copy-paste per-agent install commands, and a
// ready-to-unzip skill archive.
import { binding, isFork, formatHint, lanes, executableProblem as problem, skillName, walk } from "./flow.mjs"

export const installTargets = {
  claude: { label: "Claude Code", dir: name => `.claude/skills/${name}` },
  codex: { label: "Codex", dir: name => `.agents/skills/${name}` },
  antigravity: { label: "Antigravity", dir: name => `.agent/skills/${name}` },
  smithers: { label: "Smithers", dir: name => `skills/${name}` }
}

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'"
}

export function installCommand(exported, target = "claude") {
  const spec = installTargets[target] ?? installTargets.claude
  const dir = spec.dir(exported.name)
  const file = `${dir}/SKILL.md`
  let eof = "SMITHERS_SKILL_EOF"
  let n = 1
  while (exported.markdown.includes(eof)) eof = `SMITHERS_SKILL_EOF_${++n}`
  const body = exported.markdown.endsWith("\n") ? exported.markdown : exported.markdown + "\n"
  return `mkdir -p ${shellQuote(dir)} && cat <<'${eof}' > ${shellQuote(file)}\n${body}${eof}\n`
}

export { installPrompt, flowManifest } from "./install-prompt.mjs"

// Pure zero-dependency uncompressed (STORE) ZIP builder with IEEE CRC-32.
const crcTable = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  crcTable[i] = c >>> 0
}

function crc32(bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function buildZip(files) {
  const encoder = new TextEncoder()
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const { path, content } of files) {
    const nameBytes = encoder.encode(path)
    const dataBytes = content instanceof Uint8Array ? content : encoder.encode(content)
    const crc = crc32(dataBytes)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true) // UTF-8 flag
    lv.setUint16(8, 0, true)      // STORE
    lv.setUint32(14, crc, true)
    lv.setUint32(18, dataBytes.length, true)
    lv.setUint32(22, dataBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    localParts.push(local, dataBytes)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, dataBytes.length, true)
    cv.setUint32(24, dataBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)

    offset += local.length + dataBytes.length
  }

  const centralSize = centralParts.reduce((n, p) => n + p.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const total = offset + centralSize + end.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of [...localParts, ...centralParts, end]) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

export function skillBundleZip(exported, typescript = "") {
  const files = [{ path: `${exported.name}/SKILL.md`, content: exported.markdown }]
  if (exported.trigger.on !== "manual") {
    files.push({ path: `${exported.name}/${exported.name}.trigger.json`, content: JSON.stringify(exported.trigger, null, 2) + "\n" })
  }
  if (typescript) {
    files.push({ path: `${exported.name}/flow.ts`, content: typescript })
  }
  return buildZip(files)
}

function pascalCase(value, fallback = "Step") {
  const parts = String(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean)
  const joined = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join("")
  if (!joined) return fallback
  return /^\d/.test(joined) ? fallback + joined : joined
}

function camelCase(value, fallback = "value") {
  const p = pascalCase(value, fallback)
  return p.charAt(0).toLowerCase() + p.slice(1)
}

function schemaForStep(step) {
  if (step.kind === "eval") return "Schema.Struct({ score: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))), evidence: Schema.NonEmptyString })"
  const items = [...new Set((step.fields ?? "").split(",").map(s => s.trim()).filter(Boolean))]
  if (step.format === "json" && items.length) {
    const fields = items.map(k => `[${JSON.stringify(k)}]: Schema.String`).join(", ")
    return `Schema.Struct({ ${fields} })`
  }
  if (step.format === "verdict" && items.length) {
    return `Schema.Struct({ verdict: Schema.Literals([${items.map(v => JSON.stringify(v)).join(", ")}]), evidence: Schema.String })`
  }
  return "Schema.String"
}

function triggerExpr(row) {
  switch (row.on) {
    case "github.pull_request":
      return `On.pullRequest({ branches: ${JSON.stringify(row.branches)}, actions: ${JSON.stringify(row.actions)} })`
    case "github.push":
      return `On.push({ branches: ${JSON.stringify(row.branches)} })`
    case "cron":
      return `On.cron(${JSON.stringify(row.cron)}, { timezone: ${JSON.stringify(row.timezone ?? "UTC")} })`
    default:
      return "On.manual()"
  }
}

export function exportTypeScript(flow) {
  return generate(flow, (_, text) => JSON.stringify(text)).source
}

// Use the actual generator as a template. A raw NUL cannot occur in a JSON
// literal. Restrict markers to the code after user-provided doc comments.
// Repeat bodies are declared before the flow that calls them, so each marker
// carries its field index and the fields are returned in source order.
export function instructionTemplate(flow) {
  const seen = []
  const { source, body } = generate(flow, (step, text) => `\0${seen.push({ step, text }) - 1}\0`)
  const pieces = source.slice(body).split("\0")
  pieces[0] = source.slice(0, body) + pieces[0]
  return {
    fields: pieces.filter((_, i) => i % 2).map(index => seen[index]),
    parts: pieces.filter((_, i) => i % 2 === 0)
  }
}

function generate(flow, literal) {
  const error = problem(flow)
  if (error) throw new Error(error)

  const definition = liveDefinition(flow)
  if (definition) {
    const source = liveSources[definition.id]
    return { source, body: source.length }
  }
  const slug = skillName(flow.skill?.slug ?? flow.name)
  const triggerRow = binding(flow)
  const namedInputs = flow.trigger.inputs ?? []
  const repeats = [...walk(flow.steps)].filter(step => step.kind === "repeat")

  // Allocate unique action identifiers for every step in traversal order
  const usedIds = new Set(["Action", "Flow", "Node", "On", "Trigger", "Schema", "FlowState", "JSON", "Object", "String", "Error"])
  const rounds = needsRounds(flow.steps), guarded = protectedSteps(flow.steps)
  if (rounds) usedIds.add("FlowRound")
  for (const name of reservedNames(flow.steps)) usedIds.add(name)
  const usedTags = new Set()
  const stepMeta = new Map()
  const uniqueId = (base, fallback) => {
    let name = pascalCase(base, fallback), n = 2
    while (usedIds.has(name)) name = pascalCase(base, fallback) + n++
    usedIds.add(name)
    return name
  }

  const flowIdent = uniqueId(flow.name, "Workflow")
  for (const step of walk(flow.steps)) {
    const suffix = step.kind === "repeat" ? "Check" : isFork(step.kind) ? "Join" : ""
    const id = uniqueId(step.name + (suffix ? " " + suffix : ""), "Step")
    const base = `${slug}/${skillName(step.name)}${suffix ? "-" + suffix.toLowerCase() : ""}`
    let actionTag = base, n = 2
    while (usedTags.has(actionTag)) actionTag = base + "-" + n++
    usedTags.add(actionTag)
    stepMeta.set(step, { id, actionTag })
  }

  // Each repeat is one bounded flow. Names are allocated after every action
  // so adding a repeat never renames an action, and flow names stay distinct
  // from the main flow and from every action tag.
  const flowTags = new Set([slug, ...usedTags])
  const loopMeta = new Map()
  function uniqueFlow(name, suffix) {
    const id = uniqueId(name, "Step")
    const base = `${slug}/${suffix}`
    let tag = base, n = 2
    while (flowTags.has(tag)) tag = base + "-" + n++
    flowTags.add(tag)
    return { id, tag }
  }
  for (const step of repeats) loopMeta.set(step, uniqueFlow(step.name + " Loop", skillName(step.name) + "-loop"))

  const lines = [
    `/**`,
    ` * ${flow.name.trim().replaceAll("*/", "* /")} — exported from Smithers Flows.`,
    ` * Durable plan using @smthrs/flow, @smthrs/plan, and @smthrs/triggers.`,
    ` * Provide each exported action with .toLayer before running. Register the trigger separately.`,
    ` */`,
    ...controlImports(planImports, flow.steps),
    ``,
    `const FlowState = Schema.Struct({`,
    `  value: Schema.String,`,
    `  values: Schema.Record(Schema.String, Schema.String)`,
    `})`,
    ...(rounds ? [`const FlowRound = Schema.Struct({ state: FlowState, pass: Schema.Number })`] : []),
    ``,
    ...controlHelpers(flow.steps, slug)
  ]

  // Emit Action.make declarations
  for (const [step, meta] of stepMeta.entries()) {
    const hint = formatHint(step)
    const promptDoc = [step.text.trim(), step.kind === "eval" ? `Score 0–100 with evidence. Pass at ${step.threshold}.` : hint].filter(Boolean).join(" ").replaceAll("*/", "* /")
    const declare = (doc, payload, success) => lines.push(
      `/** ${doc} */`,
      `export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`,
      `  payload: ${payload},`,
      `  success: ${success}${guarded.has(step) ? ",\n  error: Schema.String" : ""}`,
      `})`,
      ``
    )
    if (!hasAction(step)) continue
    if (step.kind === "branch") {
      declare(`Condition: ${promptDoc}`, `{ state: FlowState, options: Schema.Array(Schema.String) }`,
        `Schema.Struct({ choice: Schema.Literals([${step.lists.map((_, i) => i).join(", ")}]), state: FlowState })`)
    } else if (step.kind === "repeat") {
      declare(`Stop condition (up to ${step.limit} passes): ${promptDoc}`, `{ state: FlowState, pass: Schema.Number }`,
        `Schema.Struct({ stop: Schema.Boolean, state: FlowState })`)
    } else if (step.kind === "debate") {
      declare(`Referee (${lanes(step).join(", ").replaceAll("*/", "* /")}): ${promptDoc}`, `{ state: FlowState }`, schemaForStep(step))
    } else if (isFork(step.kind)) {
      declare(`Join (${lanes(step).join(", ").replaceAll("*/", "* /")}): ${promptDoc}`,
        `{ state: FlowState, results: Schema.Record(Schema.String, Schema.String) }`, schemaForStep(step))
    } else if (step.kind === "approve") {
      declare(`Human approval gate: ${promptDoc}`, `{ state: FlowState, request: Schema.String }`,
        `Schema.Struct({ approved: Schema.Boolean, note: Schema.optionalKey(Schema.String) })`)
    } else if (isControl(step.kind)) {
      const { doc, payload, success } = controlAction(step)
      declare(doc, payload, success)
    } else {
      const roleNote = step.role ? ` (${step.role.trim().replaceAll("*/", "* /")})` : ""
      declare(`${step.kind}${roleNote}: ${promptDoc}`,
        `{ state: FlowState, instruction: Schema.String${step.model ? ", model: Schema.String" : ""}${step.effort ? ", effort: Schema.String" : ""} }`, schemaForStep(step))
    }
  }

  // Only generated code follows; user text appears below as literals alone.
  const body = lines.join("\n").length

  let capturePos = 0
  const cap = (label, param, bodyExpr) =>
    `Node.capture({ step: ${JSON.stringify(label)}, position: ${++capturePos} }, (${param}) => ${bodyExpr})`
  const bind = (sourceExpr, label, param, bodyExpr) =>
    `Node.bindPlanned(${sourceExpr}, ${cap(label, param, bodyExpr)})`

  // A planned value can travel in a payload, but spreading or stringifying
  // it here would inspect a placeholder. Node.map receives the real data.
  const map = (source, label, param, body) =>
    `Node.map(${source}, ${cap(label, param, body)})`

  function actionWithText(step, field, text, extra = "") {
    const meta = stepMeta.get(step)
    const value = literal(step, text)
    if (!text.includes("{{")) return `${meta.id}.call({ state, ${field}: ${value}${extra} })`
    const resolved = map("Node.succeed(state)", meta.id + "Resolve", "current: typeof FlowState.Type",
      `${value}.replace(/{{([a-zA-Z0-9_-]+)}}/g, (_, key: string) => current.values[key])`)
    return bind(resolved, meta.id + "Input", field, `${meta.id}.call({ state, ${field}${extra} })`)
  }

  function saveStateExpr(step) {
    const value = step.kind === "eval"
      ? `(result.score >= ${Number(step.threshold)} ? "PASS" : "FAIL") + " · " + result.score + "/100\\n" + result.evidence`
      : step.kind === "suite" ? `(result.passed ? "PASS" : "FAIL") + " · " + result.score + "/100\\n" + result.evidence`
      : schemaForStep(step) === "Schema.String" ? "result" : "JSON.stringify(result)"
    const values = step.key ? `{ ...state.values, ${JSON.stringify(step.key)}: value }` : "state.values"
    return map("Node.succeed({ state, result })", stepMeta.get(step).id + "Save", "{ state, result }",
      `{ const value = ${value}; return { value, values: ${values} } }`)
  }

  function saveOutput(source, step) {
    return step.key ? map(source, stepMeta.get(step).id + "Save", "out",
      `({ value: out.value, values: { ...out.values, ${JSON.stringify(step.key)}: out.value } })`) : source
  }

  function emitSequence(list, inputExpr, indent) {
    let expr = inputExpr
    for (const step of list) {
      const meta = stepMeta.get(step)
      if (isControl(step.kind)) {
        expr = emitControl(step, expr)
      } else if (isFork(step.kind)) {
        const keys = new Set()
        const laneEntries = step.lists.map((sub, i) => {
          const base = camelCase(lanes(step)[i], `path${i + 1}`)
          let laneKey = base, n = 2
          while (keys.has(laneKey)) laneKey = base + n++
          keys.add(laneKey)
          const laneExpr = emitSequence(sub, `Node.succeed(state)`, indent + "    ")
          return `${indent}    ${JSON.stringify(laneKey)}: ${laneExpr}`
        })
        const allExpr = `Node.all({\n${laneEntries.join(",\n")}\n${indent}  })`
        const results = map(allExpr, meta.id + "Results", "settled",
          "Object.fromEntries(Object.entries(settled).map(([k, v]) => [k, v.value]))")
        const joinCall = `${meta.id}.call({ state, results })`
        const joinStep = bind(joinCall, meta.id + "Done", "result", saveStateExpr(step))
        const afterAll = bind(results, meta.id + "Join", "results", `\n${indent}    ${joinStep}`)
        expr = bind(expr, meta.id, "state", `\n${indent}  ${afterAll}`)
      } else if (step.kind === "branch") {
        const labels = lanes(step)
        function emitChoice(idx, pad) {
          const armExpr = emitSequence(step.lists[idx], `Node.succeed(route.state)`, pad + "  ")
          if (idx === step.lists.length - 1) return armExpr
          return `Node.branch(Node.succeed(route), {\n` +
            `${pad}  if: ${cap(meta.id + "Arm" + idx, "r", `r.choice === ${idx}`)},\n` +
            `${pad}  then: () => ${armExpr},\n` +
            `${pad}  else: () => ${emitChoice(idx + 1, pad + "  ")}\n` +
            `${pad}})`
        }
        const condition = typedCondition(step)
        const decideCall = condition
          ? map("Node.succeed(state)", meta.id + "Decide", "current: typeof FlowState.Type", `({ choice: ${conditionExpr(condition, "current.values")} ? 0 : 1, state: current })`)
          : `${meta.id}.call({ state, options: ${JSON.stringify(labels)} })`
        const choiceExpr = emitChoice(0, indent + "    ")
        const afterBranch = saveOutput(choiceExpr, step)
        const routed = bind(decideCall, meta.id + "Route", "route", `\n${indent}    ${afterBranch}`)
        expr = bind(expr, meta.id, "state", `\n${indent}  ${routed}`)
      } else if (step.kind === "repeat") {
        const entered = bind(expr, meta.id, "state", `${loopMeta.get(step).id}.child({ state, pass: 1 })`)
        expr = saveOutput(entered, step)
        emitLoop(step)
      } else if (step.kind === "approve") {
        const call = actionWithText(step, "request", step.text.trim())
        const approved = saveOutput("Node.succeed(state)", step)
        const gated = `Node.branch(${call}, {\n` +
          `${indent}    if: ${cap(meta.id + "Gate", "decision", "decision.approved")},\n` +
          `${indent}    then: () => ${approved},\n` +
          `${indent}    else: () => Node.fail("Approval declined.")\n${indent}  })`
        expr = bind(expr, meta.id, "state", `\n${indent}  ${gated}`)
      } else {
        const hint = formatHint(step)
        const instruction = [step.text.trim(), hint].filter(Boolean).join(" ")
        const call = actionWithText(step, "instruction", instruction,
          (step.model ? `, model: ${JSON.stringify(step.model)}` : "") + (step.effort ? `, effort: ${JSON.stringify(step.effort)}` : ""))
        const done = bind(call, meta.id + "Done", "result", saveStateExpr(step))
        expr = bind(expr, meta.id, "state", `\n${indent}  ${done}`)
      }
    }
    return expr
  }

  // Branch arms are planned before they run, so a repeat written as nested
  // arms plans every pass of every enclosing repeat. One pass per round of a
  // child flow keeps the source and each planned graph the size of the
  // outline: the round runs the body once, asks the stop condition, then
  // settles or hands the state to the next round. maxRounds is the limit.
  const loopLines = []
  function emitLoop(step) {
    const meta = stepMeta.get(step), loop = loopMeta.get(step), limit = Number(step.limit)
    const condition = typedCondition(step)
    const needs = [...(condition ? [] : [`Action.Requirement<${JSON.stringify(meta.actionTag)}>`]),
      ...requirements(step.lists[0], used => stepMeta.get(used).actionTag, slug)]
    const fails = guarded.has(step) || canFail(step.lists[0], guarded)
    const tag = JSON.stringify(loop.tag)
    const entry = `Node.capture({ version: "studio/2", loop: ${tag}, limit: ${limit} }, round => {`
    const passed = emitSequence(step.lists[0], "Node.succeed(round.state)", "    ")
    // The pass counter is planned data here; Node.map computes with the real one.
    const next = map("Node.succeed({ state: checked.state, stop: checked.stop, pass: round.pass })",
      meta.id + "Next", "at", `({ state: at.state, pass: at.pass + 1, stop: at.stop || at.pass >= ${limit} })`)
    const gate = `Node.branch(${next}, {\n` +
      `        if: ${cap(meta.id + "Stop", "next", "next.stop")},\n` +
      `        then: next => Flow.done(next.state),\n` +
      `        else: next => ${loop.id}.to({ state: next.state, pass: next.pass })\n` +
      `      })`
    const check = condition
      ? map("Node.succeed(afterPass)", meta.id + "Decide", "current: typeof FlowState.Type", `({ stop: ${conditionExpr(condition, "current.values")}, state: current })`)
      : `${meta.id}.call({ state: afterPass, pass: round.pass })`
    const checked = bind(check, meta.id + "Gate", "checked",
      `\n      ${gate}`)
    loopLines.push(
      `/** One pass per round, at most ${limit}. Interpret it with the actions it calls, next to the flow that enters it. */`,
      `type ${loop.id} = Flow.Flow<${tag}, typeof FlowRound, typeof FlowState, typeof Schema.${fails ? "String" : "Never"},`,
      `  ${needs.join(" | ") || "never"}>`,
      `export const ${loop.id}: ${loop.id} = Flow.make(${tag}, {`,
      `  payload: FlowRound,`,
      `  success: FlowState,`,
      ...(fails ? [`  error: Schema.String,`] : []),
      `  maxRounds: ${limit},`,
      `  body: ${entry}`,
      `    const passed = ${passed}`,
      `    return ${bind("passed", meta.id + "Pass", "afterPass", `\n    ${checked}`)}`,
      `  })`,
      `})`,
      ``
    )
  }

  const emitControl = controlEmitter({ meta: step => stepMeta.get(step), cap, bind, map, literal, labels: lanes, emitSequence,
    saveStateExpr, saveOutput, actionWithText, hoist: declaration => loopLines.push(...declaration),
    uniqueFlow: (name, suffix) => uniqueFlow(name, skillName(suffix)) })

  const payloadFields = [
    `    input: Schema.String`,
    ...namedInputs.map(item => `    ${JSON.stringify(item.key)}: Schema.String`)
  ]
  const initValues = namedInputs.length
    ? `{ input: payload.input, ${namedInputs.map(item => `${JSON.stringify(item.key)}: payload[${JSON.stringify(item.key)}]`).join(", ")} }`
    : `{ input: payload.input }`

  // Emitting the outline first declares every repeat before the flow that enters it.
  const finalState = emitSequence(flow.steps, "initial", "    ")
  lines.push(...loopLines)
  lines.push(`export const ${flowIdent} = Flow.make(${JSON.stringify(slug)}, {`)
  lines.push(`  payload: {`)
  lines.push(payloadFields.join(",\n"))
  lines.push(`  },`)
  lines.push(`  success: Schema.String,`)
  if (canFail(flow.steps, guarded)) lines.push(`  error: Schema.String,`)
  lines.push(`  body: Node.capture({ version: "studio/2", actions: ${JSON.stringify([...usedTags])} }, payload => {`)
  lines.push(`    const initial = Node.succeed({ value: payload.input, values: ${initValues} })`)
  lines.push(`    const finalState = ${finalState}`)
  lines.push(`    return ${bind("finalState", "finish", "state", "Node.succeed(state.value)")}`)
  lines.push(`  })`)
  lines.push(`})`)
  lines.push(``)
  lines.push(`export const trigger = Trigger.bind({`)
  lines.push(`  flow: ${flowIdent},`)
  lines.push(`  title: ${JSON.stringify(flow.name.trim())},`)
  lines.push(`  on: ${triggerExpr(triggerRow)}`)
  lines.push(`})`)
  lines.push(``)
  lines.push(`export default ${flowIdent}`)
  lines.push(``)

  return { source: lines.join("\n"), body }
}
