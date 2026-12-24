// Bidirectional SKILL.md importer: losslessly round-trips Patterns-exported
// skills and converts arbitrary Agent Skills Markdown into editable blocks.
import { block, days, defaultDescription, events, hasPaths, isFork, readDraft, skillName } from "./flow.mjs"
import { parseControl, readModelHint, takesModel } from "./controls.mjs"

function unquoteYaml(raw) {
  const s = raw.trim()
  if (!s) return ""
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("''", "'")
  return s
}

function parseFrontmatter(markdown) {
  const normalized = String(markdown).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)
  if (!match) return { fields: {}, body: normalized }
  const fields = {}
  const lines = match[1].split("\n")
  let currentListKey = null
  for (const line of lines) {
    if (currentListKey && /^\s+-\s+(.+)$/.test(line)) {
      fields[currentListKey].push(unquoteYaml(line.replace(/^\s+-\s+/, "")))
      continue
    }
    currentListKey = null
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/)
    if (!kv) continue
    const [, key, rest] = kv
    const trimmed = rest.trim()
    if (!trimmed) {
      fields[key] = []
      currentListKey = key
    } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed)
        fields[key] = Array.isArray(parsed) ? parsed.map(String) : unquoteYaml(trimmed)
      } catch {
        fields[key] = trimmed.slice(1, -1).split(",").map(unquoteYaml).filter(Boolean)
      }
    } else if (trimmed === "true" || trimmed === "false") {
      fields[key] = trimmed === "true"
    } else {
      fields[key] = unquoteYaml(trimmed)
    }
  }
  return { fields, body: normalized.slice(match[0].length) }
}

function parseTrigger(heading, startLine, namedInputLine) {
  const name = (heading || "Start").trim().slice(0, 80)
  let trigger
  const pr = startLine.match(/^Start on GitHub pull_request\.(\w+) targeting (\S+)\./)
  const push = startLine.match(/^Start on a GitHub push to (\S+)\./)
  const sched = startLine.match(/^Start on schedule \((.+?) · (\d{2}:\d{2}) UTC\)\.\s*([\s\S]*)$/)
  const manual = startLine.match(/^Start when requested\. Expected input — ([\s\S]+)$/)
  if (pr && Object.hasOwn(events, pr[1])) {
    trigger = block("pull", name, { event: pr[1], text: pr[2].replace(/\.$/, "") })
  } else if (push) {
    trigger = block("push", name, { text: push[1].replace(/\.$/, "") })
  } else if (sched) {
    const dayKey = Object.keys(days).find(k => days[k].toLowerCase() === sched[1].trim().toLowerCase()) ?? "1-5"
    trigger = block("schedule", name, { days: dayKey, time: sched[2], text: sched[3].trim() || "Run scheduled workflow." })
  } else if (manual) {
    trigger = block("manual", name, { text: manual[1].trim() })
  } else {
    trigger = block("manual", name, { text: startLine.replace(/^Start\s+/i, "").trim() || "The user's request and any supporting material." })
  }
  if (namedInputLine) {
    const inputs = []
    for (const match of namedInputLine.matchAll(/`([a-z0-9-]{1,40})`\s*\(([^)\r\n]{1,80})\)/g)) {
      if (match[1] !== "input" && !inputs.some(i => i.key === match[1])) {
        inputs.push({ key: match[1], label: match[2].trim() })
      }
      if (inputs.length >= 8) break
    }
    if (inputs.length) trigger.inputs = inputs
  }
  return trigger
}

function extractFormat(text) {
  const rules = [
    [/\s*Return valid JSON with keys: ([^.\n]+)\.$/, "json"],
    [/\s*Return valid JSON\.$/, "json"],
    [/\s*Return one verdict \(([^)\n]+)\) with brief evidence\.$/, "verdict"],
    [/\s*Return a clear pass, fail, or blocked verdict with brief evidence\.$/, "verdict"],
    [/\s*Return a checklist covering: ([^.\n]+)\.$/, "checklist"],
    [/\s*Return a concise bulleted checklist\.$/, "checklist"]
  ]
  for (const [pattern, format] of rules) {
    const m = text.match(pattern)
    if (m) {
      const stripped = text.slice(0, m.index).trim()
      const fields = m[1] ? m[1].replaceAll(" | ", ", ").trim() : ""
      return { text: stripped || text, format, ...(fields ? { fields } : {}) }
    }
  }
  return { text }
}

function parsePatternsList(lines, startIndex, baseIndent) {
  const steps = []
  let i = startIndex
  const itemRe = new RegExp(`^ {${baseIndent}}(\\d+)\\. \\*\\*(.+?)\\*\\*(?: — save the result as \`([a-z0-9-]{1,80})\`\\.)?$`)

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const m = line.match(itemRe)
    if (!m) break
    const [, num, rawName, key] = m
    const padLen = baseIndent + num.length + 2
    const padPrefix = " ".repeat(padLen)
    i++

    // Read body lines belonging to this step before nested lists/lanes
    const bodyLines = []
    while (i < lines.length) {
      const next = lines[i]
      if (!next.trim()) {
        // Peek ahead: if followed by "Wait for ..." or body continuation at padLen
        bodyLines.push("")
        i++
        continue
      }
      if (!next.startsWith(padPrefix)) break
      const rest = next.slice(padLen)
      if (/^- \*\*(.+?)\*\*$/.test(rest) || /^\d+\. \*\*(.+?)\*\*/.test(rest)) break
      if (/^Wait for (?:both|all) paths\./.test(rest)) break
      bodyLines.push(rest)
      i++
    }
    while (bodyLines.length && !bodyLines.at(-1)) bodyLines.pop()
    // Earlier exports carry no model line, so their text is read unchanged.
    const { body: bodyText, fields: runWith } = readModelHint(bodyLines.join("\n").trim().replace(/\n(?=Run it [^\n]*$)/, " "))
    const control = parseControl(bodyText)

    let step
    const agentM = bodyText.match(/^Act as ([^.\n]+)\.\s*([\s\S]*)$/)
    const toolM = bodyText.match(/^Use the authorized ([^.\n]+) tool\.\s*([\s\S]*)$/)
    const approveM = bodyText.match(/^Ask a person for approval\.\s*([\s\S]*?)(?:\s*Stop here unless they explicitly approve\.)?$/)
    const outputM = bodyText.match(/^Produce this output\.\s*([\s\S]*)$/)
    const branchM = bodyText.match(/^Evaluate this condition and follow only the matching path\.\s*([\s\S]*)$/)
    const evalM = bodyText.match(/^Score the previous result from 0 to 100\. Return PASS at (100|[1-9]?\d) or above, otherwise FAIL, with the score and evidence\. Rubric: ([\s\S]*)$/)
    const fork = control && isFork(control.kind) ? control.kind : bodyText.startsWith("Fan out the same input") ? "fanout" :
      bodyText.startsWith("Gather evidence from each source") ? "gather" :
      bodyText.startsWith("Run all paths independently on the same input") ? "parallel" : null
    const repeatM = bodyText.match(/^Run the following steps up to (\d+) times\. Stop early when this is true — ([\s\S]*)$/)

    if (branchM) {
      const labels = [], lists = []
      while (i < lines.length) {
        if (!lines[i].trim()) { i++; continue }
        const laneM = lines[i].startsWith(padPrefix) && lines[i].slice(padLen).match(/^- \*\*(.+?)\*\*$/)
        if (!laneM) break
        labels.push(laneM[1].trim().slice(0, 48))
        i++
        const child = parsePatternsList(lines, i, padLen + 2)
        lists.push(child.steps.length ? child.steps : [block("agent")])
        i = child.next
      }
      step = block("branch", rawName.trim().slice(0, 80), {
        text: branchM[1].trim() || "Choose a path.",
        labels: labels.length >= 2 ? labels.slice(0, 6) : ["Yes", "No"],
        lists: lists.length >= 2 ? lists.slice(0, 6) : [[block("agent")], [block("output")]]
      })
    } else if (fork) {
      const labels = [], lists = []
      while (i < lines.length) {
        if (!lines[i].trim()) { i++; continue }
        const laneM = lines[i].startsWith(padPrefix) && lines[i].slice(padLen).match(/^- \*\*(.+?)\*\*$/)
        if (!laneM) break
        labels.push(laneM[1].trim().slice(0, 48))
        i++
        const child = parsePatternsList(lines, i, padLen + 2)
        lists.push(child.steps.length ? child.steps : [block("agent")])
        i = child.next
      }
      // Consume optional "Wait for both/all paths. ..."
      const joinLines = []
      while (i < lines.length && !lines[i].trim()) i++
      if (i < lines.length && lines[i].startsWith(padPrefix) && /^Wait for (?:both|all) paths\./.test(lines[i].slice(padLen))) {
        joinLines.push(lines[i].slice(padLen).replace(/^Wait for (?:both|all) paths\.\s*/, ""))
        i++
        while (i < lines.length && lines[i].startsWith(padPrefix) && !/^\d+\. \*\*/.test(lines[i].slice(padLen))) {
          joinLines.push(lines[i].slice(padLen))
          i++
        }
      }
      const joinInfo = extractFormat(joinLines.join("\n").trim() || "Combine the results and note disagreements.")
      step = block(fork, rawName.trim().slice(0, 80), {
        ...control?.fields,
        ...joinInfo,
        labels: labels.length >= 2 ? labels.slice(0, 6) : ["A", "B"],
        lists: lists.length >= 2 ? lists.slice(0, 6) : [[block("agent")], [block("agent")]]
      })
    } else if (control) {
      const labels = [], lists = []
      while (i < lines.length) {
        if (!lines[i].trim()) { i++; continue }
        const laneM = lines[i].startsWith(padPrefix) && lines[i].slice(padLen).match(/^- \*\*(.+?)\*\*$/)
        if (!laneM) break
        labels.push(laneM[1].trim().slice(0, 48))
        const child = parsePatternsList(lines, i + 1, padLen + 2)
        lists.push(child.steps.length ? child.steps : [block("agent")])
        i = child.next
      }
      const sample = block(control.kind)
      // A hand-edited skill may lose a path. Keep the block's own shape.
      const complete = hasPaths(control.kind) ? lists.length >= 2 && lists.length <= 6 : lists.length === sample.lists.length
      step = block(control.kind, rawName.trim().slice(0, 80), { ...control.fields,
        ...(complete ? { lists, ...(hasPaths(control.kind) ? { labels } : {}) } : { lists: sample.lists.map((_, n) => lists[n] ?? [block("agent")]) }) })
    } else if (repeatM) {
      const child = parsePatternsList(lines, i, padLen)
      i = child.next
      const limitNum = Math.min(20, Math.max(1, Number(repeatM[1]) || 3))
      step = block("repeat", rawName.trim().slice(0, 80), {
        text: repeatM[2].trim() || "All checks pass.",
        limit: String(limitNum),
        lists: [child.steps.length ? child.steps : [block("agent")]]
      })
    } else if (evalM) {
      step = block("eval", rawName.trim().slice(0, 80), { threshold: evalM[1], text: evalM[2] })
    } else if (agentM) {
      step = block("agent", rawName.trim().slice(0, 80), { role: agentM[1].trim().slice(0, 80), ...extractFormat(agentM[2].trim() || rawName) })
    } else if (toolM) {
      step = block("tool", rawName.trim().slice(0, 80), { role: toolM[1].trim().slice(0, 80), ...extractFormat(toolM[2].trim() || rawName) })
    } else if (approveM) {
      step = block("approve", rawName.trim().slice(0, 80), { text: approveM[1].trim() || "Ask whether to proceed." })
    } else if (outputM) {
      step = block("output", rawName.trim().slice(0, 80), extractFormat(outputM[1].trim() || rawName))
    } else {
      step = block("agent", rawName.trim().slice(0, 80), { text: bodyText || rawName.trim() })
    }

    if (takesModel(step.kind)) Object.assign(step, runWith)
    if (key) step.key = key
    steps.push(step)
  }
  return { steps, next: i }
}

function classifyGeneric(title, body) {
  const text = (body || title).trim()
  const name = title.trim().replace(/^#+\s*/, "").replaceAll("**", "").slice(0, 80) || "Step"
  if (/\b(approval|approve|sign[- ]?off|ask a person|confirm with the user)\b/i.test(name + " " + text)) {
    return block("approve", name, { text })
  }
  if (/\b(output|summary|report|deliverable|final response|return)\b/i.test(name)) {
    return block("output", name, { text })
  }
  if (/^(?:run|execute|fetch|search|read|query|call|use)\b/i.test(text)) {
    return block("tool", name, { role: "Authorized tool", text })
  }
  return block("agent", name, { text })
}

function parseGenericMarkdown(body, fields) {
  const lines = body.split("\n")
  let title = ""
  const sections = []
  let current = null
  for (const line of lines) {
    const h1 = line.match(/^#\s+(.+)$/)
    if (h1 && !title) { title = h1[1].trim(); continue }
    const h2 = line.match(/^#{2,3}\s+(.+)$/)
    if (h2) {
      if (current) sections.push(current)
      current = { heading: h2[1].trim(), lines: [] }
      continue
    }
    if (!current) current = { heading: "Instructions", lines: [] }
    current.lines.push(line)
  }
  if (current) sections.push(current)

  const steps = []
  for (const sec of sections) {
    const text = sec.lines.join("\n").trim()
    if (!text) continue
    // If a single section contains a numbered list of steps, split them into blocks
    const numbered = text.split(/\n(?=\d+\.\s+)/).filter(s => /^\d+\.\s+/.test(s))
    if (sections.length <= 2 && numbered.length >= 2) {
      for (const item of numbered) {
        const cleaned = item.replace(/^\d+\.\s+/, "").trim()
        const bold = cleaned.match(/^\*\*(.+?)\*\*[:.\s—-]*([\s\S]*)$/)
        const stepTitle = bold ? bold[1] : cleaned.split(/[.\n:]/)[0].slice(0, 48)
        const stepBody = bold ? (bold[2].trim() || bold[1]) : cleaned
        steps.push(classifyGeneric(stepTitle, stepBody))
      }
    } else {
      steps.push(classifyGeneric(sec.heading, text))
    }
  }
  if (!steps.length) {
    const fallback = body.trim() || String(fields.description || "Follow the skill instructions.")
    steps.push(block("agent", "Follow skill instructions", { text: fallback.slice(0, 6000) }))
  }
  const flowName = (title || String(fields.name || "Imported skill")).replace(/[\r\n]+/g, " ").trim().slice(0, 80) || "Imported skill"
  const triggerText = String(fields.description || "The user's request and supporting context.").trim().slice(0, 6000)
  return { name: flowName, trigger: block("manual", "Start", { text: triggerText }), steps: steps.slice(0, 40) }
}

export function importSkill(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) {
    throw new Error("Paste or upload a non-empty SKILL.md file.")
  }
  const { fields, body } = parseFrontmatter(markdown)
  const lines = body.split("\n")

  // Build optional skill metadata from frontmatter
  const skill = {}
  if (typeof fields["allowed-tools"] === "string" && fields["allowed-tools"].trim()) {
    skill.allowedTools = fields["allowed-tools"].trim().slice(0, 500)
  }
  if (Array.isArray(fields.capabilities) && fields.capabilities.length) {
    const caps = fields.capabilities.map(c => String(c).trim()).filter(Boolean).slice(0, 32)
    if (caps.length) skill.capabilities = caps
  } else if (typeof fields.capabilities === "string" && fields.capabilities.trim()) {
    const caps = fields.capabilities.trim().split(/\s+/).filter(Boolean).slice(0, 32)
    if (caps.length) skill.capabilities = caps
  }
  if (typeof fields.model === "string" && fields.model.trim()) {
    skill.model = fields.model.trim().slice(0, 120)
  }
  if (fields["disable-model-invocation"] === true) {
    skill.disableModelInvocation = true
  }

  // Try lossless Patterns format first
  const h1Index = lines.findIndex(l => /^#\s+/.test(l))
  const h2Index = lines.findIndex((l, idx) => idx > h1Index && /^##\s+/.test(l))
  const firstStepIndex = lines.findIndex(l => /^1\. \*\*(.+?)\*\*/.test(l))

  let draft
  if (h1Index !== -1 && h2Index !== -1 && firstStepIndex > h2Index) {
    const flowName = lines[h1Index].replace(/^#\s+/, "").trim().slice(0, 80)
    const triggerHeading = lines[h2Index].replace(/^##\s+/, "").trim()
    const preamble = lines.slice(h2Index + 1, firstStepIndex)
    const startLine = preamble.find(l => /^Start\s/.test(l)) ?? ""
    const namedInputLine = preamble.find(l => /^Named inputs:\s/.test(l)) ?? ""
    const parsed = parsePatternsList(lines, firstStepIndex, 0)
    if (parsed.steps.length) {
      draft = {
        name: flowName || String(fields.name || "Imported flow").slice(0, 80),
        trigger: parseTrigger(triggerHeading, startLine, namedInputLine),
        steps: parsed.steps
      }
    }
  }

  if (!draft) draft = parseGenericMarkdown(body, fields)
  // Keep imported activation metadata independent of the Markdown heading.
  // Do not pin defaults generated by this editor, including installed programs.
  if (typeof fields.name === "string" && skillName(fields.name) === fields.name &&
      fields.name !== skillName(draft.name)) skill.slug = fields.name
  const description = fields.description
  if (typeof description === "string" && description.trim() && description.length <= 1024 &&
      !/^[>|][+-]?$|[\r\n]/.test(description) && description !== defaultDescription(draft)) {
    skill.description = description
  }
  if (Object.keys(skill).length) draft.skill = skill
  return readDraft(JSON.stringify(draft))
}
