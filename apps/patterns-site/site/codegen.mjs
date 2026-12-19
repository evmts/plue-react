import { liveDefinition } from "./live.mjs"
import { sources as liveSources } from "./live-sources.mjs"
// Compiles a validated Patterns flow into idiomatic Smithers TypeScript,
// copy-paste per-agent install commands, and a ready-to-unzip skill archive.
import { binding, formatHint, lanes, problem, skillName, walk } from "./flow.mjs"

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
  const items = (step.fields ?? "").split(",").map(s => s.trim()).filter(Boolean)
  if (step.format === "json" && items.length) {
    const fields = items.map(k => `${JSON.stringify(k)}: Schema.String`).join(", ")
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
  const error = problem(flow)
  if (error) throw new Error(error)

  const definition = liveDefinition(flow)
  if (definition) return liveSources[definition.id]
  const slug = skillName(flow.name)
  const flowIdent = pascalCase(flow.name, "Workflow")
  const triggerRow = binding(flow)
  const namedInputs = flow.trigger.inputs ?? []

  // Allocate unique action identifiers for every step in traversal order
  const usedIds = new Set([flowIdent, "FlowState", "trigger"])
  const stepMeta = new Map()
  const uniqueId = (base, fallback) => {
    let name = pascalCase(base, fallback), n = 2
    while (usedIds.has(name)) name = pascalCase(base, fallback) + n++
    usedIds.add(name)
    return name
  }

  for (const step of walk(flow.steps)) {
    const id = uniqueId(step.name, "Step")
    const actionTag = `${slug}/${skillName(step.name)}`
    stepMeta.set(step, { id, actionTag })
  }

  const lines = [
    `/**`,
    ` * ${flow.name.trim().replaceAll("*/", "* /")} — exported from Smithers Flows.`,
    ` * Durable plan using @smthrs/flow, @smthrs/plan, and @smthrs/triggers.`,
    ` */`,
    `import { Action, Flow } from "@smthrs/flow"`,
    `import { Node } from "@smthrs/plan"`,
    `import { On, Trigger } from "@smthrs/triggers"`,
    `import * as Schema from "effect/Schema"`,
    ``,
    `const FlowState = Schema.Struct({`,
    `  value: Schema.String,`,
    `  values: Schema.Record(Schema.String, Schema.String)`,
    `})`,
    `type FlowState = typeof FlowState.Type`,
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
      lines.push(`  success: Schema.Struct({ choice: Schema.Number, state: FlowState })`)
      lines.push(`})`)
      lines.push(``)
    } else if (step.kind === "repeat") {
      lines.push(`/** Stop condition (up to ${step.limit} passes): ${promptDoc} */`)
      lines.push(`export const ${meta.id}Check = Action.make(${JSON.stringify(meta.actionTag + "-check")}, {`)
      lines.push(`  payload: { state: FlowState, pass: Schema.Number },`)
      lines.push(`  success: Schema.Struct({ stop: Schema.Boolean, state: FlowState })`)
      lines.push(`})`)
      lines.push(``)
    } else if (step.kind === "parallel") {
      lines.push(`/** Join (${lanes(step).join(", ").replaceAll("*/", "* /")}): ${promptDoc} */`)
      lines.push(`export const ${meta.id}Join = Action.make(${JSON.stringify(meta.actionTag + "-join")}, {`)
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

  function saveStateExpr(stateVar, resultVar, step) {
    const serialized = (step.format === "json" || step.format === "verdict") && (step.fields ?? "").trim()
      ? `JSON.stringify(${resultVar})`
      : resultVar
    if (step.key) {
      return `Node.succeed<FlowState>({ value: ${serialized}, values: { ...${stateVar}.values, ${JSON.stringify(step.key)}: ${serialized} } })`
    }
    return `Node.succeed<FlowState>({ value: ${serialized}, values: ${stateVar}.values })`
  }

  function emitSequence(list, inputExpr, indent) {
    let expr = inputExpr
    for (const step of list) {
      const meta = stepMeta.get(step)
      if (step.kind === "parallel") {
        const laneEntries = step.lists.map((sub, i) => {
          const laneKey = camelCase(lanes(step)[i], `path${i + 1}`)
          const laneExpr = emitSequence(sub, `Node.succeed(state)`, indent + "    ")
          return `${indent}    ${JSON.stringify(laneKey)}: ${laneExpr}`
        })
        const allExpr = `Node.all({\n${laneEntries.join(",\n")}\n${indent}  })`
        const joinCall = `${meta.id}Join.call({ state, results: Object.fromEntries(Object.entries(settled).map(([k, v]) => [k, v.value])) })`
        const joinStep = bind(joinCall, meta.id + "Done", "joined", saveStateExpr("state", "joined", step))
        const afterAll = bind(allExpr, meta.id + "Join", "settled", `\n${indent}    ${joinStep}`)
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
        const afterBranch = step.key
          ? bind(choiceExpr, meta.id + "Save", "out", `Node.succeed({ value: out.value, values: { ...out.values, ${JSON.stringify(step.key)}: out.value } })`)
          : choiceExpr
        const routed = bind(decideCall, meta.id + "Route", "route", `\n${indent}    ${afterBranch}`)
        expr = bind(expr, meta.id, "state", `\n${indent}  ${routed}`)
      } else if (step.kind === "repeat") {
        const limit = Number(step.limit)
        function emitRound(pass, srcExpr, pad) {
          const bodyExpr = emitSequence(step.lists[0], srcExpr, pad + "  ")
          const checkCall = `${meta.id}Check.call({ state: afterPass, pass: ${pass} })`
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
        expr = step.key
          ? bind(loopExpr, meta.id + "Save", "out", `Node.succeed({ value: out.value, values: { ...out.values, ${JSON.stringify(step.key)}: out.value } })`)
          : loopExpr
      } else if (step.kind === "approve") {
        const call = `${meta.id}.call({ state, request: ${JSON.stringify(step.text.trim())} })`
        const gateBody = `{\n${indent}    if (!decision.approved) throw new Error("Approval declined.")\n${indent}    return ${saveStateExpr("state", "typeof decision.note === \"string\" ? decision.note : state.value", step)}\n${indent}  }`
        const gated = bind(call, meta.id + "Gate", "decision", gateBody)
        expr = bind(expr, meta.id, "state", `\n${indent}  ${gated}`)
      } else {
        const hint = formatHint(step)
        const instruction = [step.text.trim(), hint].filter(Boolean).join(" ")
        const call = `${meta.id}.call({ state, instruction: ${JSON.stringify(instruction)} })`
        const done = bind(call, meta.id + "Done", "result", saveStateExpr("state", "result", step))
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
  lines.push(`  body: (payload) => {`)
  lines.push(`    const initial = Node.succeed<FlowState>({ value: payload.input, values: ${initValues} })`)
  lines.push(`    const finalState = ${emitSequence(flow.steps, "initial", "    ")}`)
  lines.push(`    return ${bind("finalState", "finish", "state", "Node.succeed(state.value)")}`)
  lines.push(`  }`)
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
