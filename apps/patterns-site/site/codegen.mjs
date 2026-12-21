import { planImports } from "./dependencies.mjs"
import { liveDefinition } from "./live.mjs"
import { sources as liveSources } from "./live-sources.mjs"
// Compiles a validated Patterns flow into idiomatic Smithers TypeScript,
// an "Add to project" prompt, copy-paste per-agent install commands, and a
// ready-to-unzip skill archive.
import { binding, formatHint, lanes, executableProblem as problem, skillName, walk } from "./flow.mjs"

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
  return generate(flow, (_, text) => JSON.stringify(text))
}

// Use the actual generator as a template. A raw NUL cannot occur in a JSON
// literal. Restrict markers to the body, after user-provided doc comments.
export function instructionTemplate(flow) {
  const fields = []
  const template = generate(flow, (step, text) => {
    fields.push({ step, text })
    return "\0"
  })
  const body = template.lastIndexOf("\n    const finalState = ")
  const parts = template.slice(body).split("\0")
  parts[0] = template.slice(0, body) + parts[0]
  return { fields, parts }
}

function generate(flow, literal) {
  const error = problem(flow)
  if (error) throw new Error(error)

  const definition = liveDefinition(flow)
  if (definition) return liveSources[definition.id]
  const slug = skillName(flow.skill?.slug ?? flow.name)
  const triggerRow = binding(flow)
  const namedInputs = flow.trigger.inputs ?? []

  // Allocate unique action identifiers for every step in traversal order
  const usedIds = new Set(["Action", "Flow", "Node", "On", "Trigger", "Schema", "FlowState", "JSON", "Object", "String", "Error"])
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
    const suffix = step.kind === "repeat" ? "Check" : step.kind === "parallel" ? "Join" : ""
    const id = uniqueId(step.name + (suffix ? " " + suffix : ""), "Step")
    const base = `${slug}/${skillName(step.name)}${suffix ? "-" + suffix.toLowerCase() : ""}`
    let actionTag = base, n = 2
    while (usedTags.has(actionTag)) actionTag = base + "-" + n++
    usedTags.add(actionTag)
    stepMeta.set(step, { id, actionTag })
  }

  const lines = [
    `/**`,
    ` * ${flow.name.trim().replaceAll("*/", "* /")} — exported from Smithers Flows.`,
    ` * Durable plan using @smthrs/flow, @smthrs/plan, and @smthrs/triggers.`,
    ` * Provide each exported action with .toLayer before running. Register the trigger separately.`,
    ` */`,
    ...planImports,
    ``,
    `const FlowState = Schema.Struct({`,
    `  value: Schema.String,`,
    `  values: Schema.Record(Schema.String, Schema.String)`,
    `})`,
    ``
  ]

  // Emit Action.make declarations
  for (const [step, meta] of stepMeta.entries()) {
    const hint = formatHint(step)
    const promptDoc = [step.text.trim(), hint].filter(Boolean).join(" ").replaceAll("*/", "* /")
    if (step.kind === "branch") {
      lines.push(`/** Condition: ${promptDoc} */`)
      lines.push(`export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`)
      lines.push(`  payload: { state: FlowState, options: Schema.Array(Schema.String) },`)
      lines.push(`  success: Schema.Struct({ choice: Schema.Literals([${step.lists.map((_, i) => i).join(", ")}]), state: FlowState })`)
      lines.push(`})`)
      lines.push(``)
    } else if (step.kind === "repeat") {
      lines.push(`/** Stop condition (up to ${step.limit} passes): ${promptDoc} */`)
      lines.push(`export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`)
      lines.push(`  payload: { state: FlowState, pass: Schema.Number },`)
      lines.push(`  success: Schema.Struct({ stop: Schema.Boolean, state: FlowState })`)
      lines.push(`})`)
      lines.push(``)
    } else if (step.kind === "parallel") {
      lines.push(`/** Join (${lanes(step).join(", ").replaceAll("*/", "* /")}): ${promptDoc} */`)
      lines.push(`export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`)
      lines.push(`  payload: { state: FlowState, results: Schema.Record(Schema.String, Schema.String) },`)
      lines.push(`  success: ${schemaForStep(step)}`)
      lines.push(`})`)
      lines.push(``)
    } else if (step.kind === "approve") {
      lines.push(`/** Human approval gate: ${promptDoc} */`)
      lines.push(`export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`)
      lines.push(`  payload: { state: FlowState, request: Schema.String },`)
      lines.push(`  success: Schema.Struct({ approved: Schema.Boolean, note: Schema.optionalKey(Schema.String) })`)
      lines.push(`})`)
      lines.push(``)
    } else {
      const roleNote = step.role ? ` (${step.role.trim().replaceAll("*/", "* /")})` : ""
      lines.push(`/** ${step.kind}${roleNote}: ${promptDoc} */`)
      lines.push(`export const ${meta.id} = Action.make(${JSON.stringify(meta.actionTag)}, {`)
      lines.push(`  payload: { state: FlowState, instruction: Schema.String },`)
      lines.push(`  success: ${schemaForStep(step)}`)
      lines.push(`})`)
      lines.push(``)
    }
  }

  let capturePos = 0
  const cap = (label, param, bodyExpr) =>
    `Node.capture({ step: ${JSON.stringify(label)}, position: ${++capturePos} }, (${param}) => ${bodyExpr})`
  const bind = (sourceExpr, label, param, bodyExpr) =>
    `Node.bindPlanned(${sourceExpr}, ${cap(label, param, bodyExpr)})`

  // A planned value can travel in a payload, but spreading or stringifying
  // it here would inspect a placeholder. Node.map receives the real data.
  const map = (source, label, param, body) =>
    `Node.map(${source}, ${cap(label, param, body)})`

  function actionWithText(step, field, text) {
    const meta = stepMeta.get(step)
    const value = literal(step, text)
    if (!text.includes("{{")) return `${meta.id}.call({ state, ${field}: ${value} })`
    const resolved = map("Node.succeed(state)", meta.id + "Resolve", "current: typeof FlowState.Type",
      `${value}.replace(/{{([a-zA-Z0-9_-]+)}}/g, (_, key: string) => current.values[key])`)
    return bind(resolved, meta.id + "Input", field, `${meta.id}.call({ state, ${field} })`)
  }

  function saveStateExpr(step) {
    const value = schemaForStep(step) === "Schema.String" ? "result" : "JSON.stringify(result)"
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
      if (step.kind === "parallel") {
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
        const decideCall = `${meta.id}.call({ state, options: ${JSON.stringify(labels)} })`
        const choiceExpr = emitChoice(0, indent + "    ")
        const afterBranch = saveOutput(choiceExpr, step)
        const routed = bind(decideCall, meta.id + "Route", "route", `\n${indent}    ${afterBranch}`)
        expr = bind(expr, meta.id, "state", `\n${indent}  ${routed}`)
      } else if (step.kind === "repeat") {
        const limit = Number(step.limit)
        function emitRound(pass, srcExpr, pad) {
          const bodyExpr = emitSequence(step.lists[0], srcExpr, pad + "  ")
          const checkCall = `${meta.id}.call({ state: afterPass, pass: ${pass} })`
          if (pass >= limit) {
            const finalCheck = bind(checkCall, meta.id + "End" + pass, "checked", `Node.succeed(checked.state)`)
            return bind(bodyExpr, meta.id + "P" + pass, "afterPass", `\n${pad}  ${finalCheck}`)
          }
          const branchExpr = `Node.branch(Node.succeed(checked), {\n` +
            `${pad}    if: ${cap(meta.id + "Stop" + pass, "c", "c.stop")},\n` +
            `${pad}    then: () => Node.succeed(checked.state),\n` +
            `${pad}    else: () => ${emitRound(pass + 1, `Node.succeed(checked.state)`, pad + "      ")}\n` +
            `${pad}  })`
          const gated = bind(checkCall, meta.id + "Gate" + pass, "checked", `\n${pad}    ${branchExpr}`)
          return bind(bodyExpr, meta.id + "P" + pass, "afterPass", `\n${pad}  ${gated}`)
        }
        const loopExpr = emitRound(1, expr, indent)
        expr = saveOutput(loopExpr, step)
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
        const call = actionWithText(step, "instruction", instruction)
        const done = bind(call, meta.id + "Done", "result", saveStateExpr(step))
        expr = bind(expr, meta.id, "state", `\n${indent}  ${done}`)
      }
    }
    return expr
  }

  const payloadFields = [
    `    input: Schema.String`,
    ...namedInputs.map(item => `    ${JSON.stringify(item.key)}: Schema.String`)
  ]
  const initValues = namedInputs.length
    ? `{ input: payload.input, ${namedInputs.map(item => `${JSON.stringify(item.key)}: payload[${JSON.stringify(item.key)}]`).join(", ")} }`
    : `{ input: payload.input }`

  lines.push(`export const ${flowIdent} = Flow.make(${JSON.stringify(slug)}, {`)
  lines.push(`  payload: {`)
  lines.push(payloadFields.join(",\n"))
  lines.push(`  },`)
  lines.push(`  success: Schema.String,`)
  if ([...stepMeta.keys()].some(step => step.kind === "approve")) lines.push(`  error: Schema.String,`)
  lines.push(`  body: Node.capture({ version: "studio/2", actions: ${JSON.stringify([...usedTags])} }, payload => {`)
  lines.push(`    const initial = Node.succeed({ value: payload.input, values: ${initValues} })`)
  lines.push(`    const finalState = ${emitSequence(flow.steps, "initial", "    ")}`)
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

  return lines.join("\n")
}
